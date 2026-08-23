// Testes do GU-504 — paralelizacao do spatializer por galaxia (worker_threads).
//
// Estrategia (ver evidencia em GU-504/):
//  1. Planejamento puro (shards contiguos, times por water-filling, pool cpus-1).
//  2. Buffers compartilhados: arvore com capacidade fixa builda o MESMO
//     resultado; estouro LANCA (regra 6); z === z0 (aliasing do serial).
//  3. Equivalencia de range: passo em duas fases (traverse+move) em shards
//     bit identico ao range completo (o coracao da identidade paralela).
//  4. Conductor com pool FAKE (createWorkerCore — a MESMA funcao das threads):
//     bit a bit vs simulateGalaxyForces para k=1/3/5 (aceite #6).
//  5. THREADS REAIS: ParallelWorkerPool com 3 workers — bit a bit vs serial.
//  6. Falha de worker aborta o run (nunca lixo parcial em silencio).
//  7. Fluxo completo com PG fake: contagens iguais ao serial + posicoes bit a
//     bit identicas; CLI --serial/--workers.
//  8. Integracao real (skipIf sem postgres): posicoes identicas ao serial.

import { describe, expect, it, beforeAll, afterAll } from 'vitest';
import { cpus } from 'node:os';
import type { Pool, PoolClient } from 'pg';

import {
  allocateSharedGalaxy,
  defaultWorkerCount,
  planGalaxyShards,
  planGalaxyTeams,
  simulateGalaxyParallel,
  spatializeStarsParallel,
  ParallelWorkerPool,
  type GalaxyWorker,
  type GalaxyWorkerPool,
} from './parallel.js';
import { createWorkerCore, type WorkerRequest, type WorkerResponse } from './parallel-core.js';
import {
  buildBarnesHutTree,
  computeRepulsion,
  computeRepulsionFromTree,
  maxSharedNodes,
  type BarnesHutTreeBuffers,
} from './barnes-hut.js';
import {
  computeConstellationCentroids,
  createPerlin2D,
  initialStarPositions,
  mulberry32,
  simulateGalaxyForces,
  spatializeStars,
  stepGalaxyMove,
  stepGalaxyTraverse,
  type ConstellationPull,
  type GalaxyPoint,
} from './forces.js';
import { resolveForceConfig, type ForceConfig } from './config.js';
import { runSpatializeStars } from '../cli.js';

// ---------------------------------------------------------------------------
// Dados sinteticos deterministicos (seed fixa — aceite #6)
// ---------------------------------------------------------------------------

interface SyntheticGalaxy {
  n: number;
  devIds: Uint32Array;
  commits: Float32Array;
  secondaryGalaxy: Int32Array;
  secondaryFrac: Float32Array;
  constellations: ConstellationPull[];
  galaxy: { id: string; x: number; y: number; z: number; radius: number };
  galaxyPoints: GalaxyPoint[];
}

function syntheticGalaxy(seed: number, n: number, galaxyId = 'JavaScript'): SyntheticGalaxy {
  const rand = mulberry32(seed);
  const devIds = new Uint32Array(n);
  const commits = new Float32Array(n);
  const secondaryGalaxy = new Int32Array(n);
  const secondaryFrac = new Float32Array(n);
  for (let i = 0; i < n; i += 1) {
    devIds[i] = 1_000_000 + i;
    commits[i] = Math.floor(rand() * 50000);
    if (rand() < 0.4) {
      secondaryGalaxy[i] = 1;
      secondaryFrac[i] = 0.2 + 0.6 * rand();
    } else {
      secondaryGalaxy[i] = -1;
    }
  }
  const constellations: ConstellationPull[] = [];
  const constelSize = Math.min(n, 40);
  const members = new Uint32Array(constelSize);
  for (let i = 0; i < constelSize; i += 1) {
    members[i] = Math.floor(rand() * n);
  }
  members.sort();
  constellations.push({ strength: 100 + 900 * rand(), members });
  const galaxyPoints: GalaxyPoint[] = [
    { x: 0, y: 0 },
    { x: 900, y: 0 },
  ];
  return {
    n,
    devIds,
    commits,
    secondaryGalaxy,
    secondaryFrac,
    constellations,
    galaxy: { id: galaxyId, x: 0, y: 0, z: 0, radius: 400 },
    galaxyPoints,
  };
}

// ---------------------------------------------------------------------------
// Pool fake: roda createWorkerCore IN-PROCESS (a MESMA funcao das threads)
// ---------------------------------------------------------------------------

class FakePoolWorker implements GalaxyWorker {
  private readyCount = 0;
  private readyWaiters: Array<() => void> = [];
  private shardCount = 0;
  private shardWaiters: Array<() => void> = [];

  constructor(
    private readonly handle: (request: WorkerRequest) => WorkerResponse | null,
    private readonly onFail: (error: Error) => void,
  ) {}

  send(message: unknown): void {
    const response = this.handle(message as WorkerRequest);
    if (response === null) {
      return;
    }
    if (response.type === 'ready') {
      const waiter = this.readyWaiters.shift();
      if (waiter !== undefined) {
        waiter();
      } else {
        this.readyCount += 1;
      }
    } else if (response.type === 'shardDone') {
      const waiter = this.shardWaiters.shift();
      if (waiter !== undefined) {
        waiter();
      } else {
        this.shardCount += 1;
      }
    } else {
      this.onFail(new Error(response.message));
    }
  }

  /** Resolve esperas pendentes (mesma semantica do ThreadWorkerHandle.fail). */
  fail(): void {
    for (const waiter of this.readyWaiters.splice(0)) {
      waiter();
    }
    for (const waiter of this.shardWaiters.splice(0)) {
      waiter();
    }
  }

  waitReady(): Promise<void> {
    if (this.readyCount > 0) {
      this.readyCount -= 1;
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      this.readyWaiters.push(resolve);
    });
  }

  waitShardDone(): Promise<void> {
    if (this.shardCount > 0) {
      this.shardCount -= 1;
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      this.shardWaiters.push(resolve);
    });
  }
}

class FakePool implements GalaxyWorkerPool {
  readonly size: number;
  private failure: Error | null = null;
  private workers: FakePoolWorker[] = [];
  private idle: FakePoolWorker[] = [];
  private waiters: Array<() => void> = [];

  constructor(size: number, config: ForceConfig) {
    this.size = size;
    for (let i = 0; i < size; i += 1) {
      const worker = new FakePoolWorker(createWorkerCore(config), (error) => this.fail(error));
      this.workers.push(worker);
      this.idle.push(worker);
    }
  }

  failWith(error: Error): void {
    this.fail(error);
  }

  private fail(error: Error): void {
    if (this.failure === null) {
      this.failure = error;
    }
    for (const worker of this.workers) {
      worker.fail();
    }
    for (const waiter of this.waiters.splice(0)) {
      waiter();
    }
  }

  assertHealthy(): void {
    if (this.failure !== null) {
      throw this.failure;
    }
  }

  private async acquire(): Promise<FakePoolWorker> {
    const worker = this.idle.pop();
    if (worker !== undefined) {
      return worker;
    }
    await new Promise<void>((resolve) => {
      this.waiters.push(resolve);
    });
    this.assertHealthy();
    return this.acquire();
  }

  async acquireTeam(k: number): Promise<GalaxyWorker[]> {
    this.assertHealthy();
    const team: GalaxyWorker[] = [];
    for (let i = 0; i < k; i += 1) {
      team.push(await this.acquire());
    }
    return team;
  }

  async waitReady(team: GalaxyWorker[], k: number): Promise<void> {
    await Promise.all(team.slice(0, k).map((worker) => (worker as FakePoolWorker).waitReady()));
    this.assertHealthy();
  }

  async waitShardsDone(team: GalaxyWorker[], _taskId: number, k: number): Promise<void> {
    await Promise.all(team.slice(0, k).map((worker) => (worker as FakePoolWorker).waitShardDone()));
    this.assertHealthy();
  }

  async releaseTeam(team: GalaxyWorker[], k: number): Promise<void> {
    for (let i = 0; i < k; i += 1) {
      this.idle.push(team[i] as FakePoolWorker);
    }
    for (const waiter of this.waiters.splice(0)) {
      waiter();
    }
  }
}

// ---------------------------------------------------------------------------
// 1. Planejamento puro
// ---------------------------------------------------------------------------

describe('planGalaxyShards (aceite #4 — subdivisao)', () => {
  it('uniao dos shards = [0, n), contiguos, tamanhos diferem em <= 1', () => {
    for (const [n, workers] of [
      [10_000, 15],
      [1_000_000, 15],
      [7_000_000, 15],
      [400_001, 15],
      [1, 15],
    ] as const) {
      const shards = planGalaxyShards(n, workers);
      expect(shards[0]!.start).toBe(0);
      expect(shards[shards.length - 1]!.end).toBe(n);
      for (let s = 1; s < shards.length; s += 1) {
        expect(shards[s]!.start).toBe(shards[s - 1]!.end);
      }
      const sizes = shards.map((s) => s.end - s.start);
      expect(Math.max(...sizes) - Math.min(...sizes)).toBeLessThanOrEqual(1);
    }
  });

  it('k = min(workers, ceil(n/alvo), n)', () => {
    expect(planGalaxyShards(7_000_000, 15)).toHaveLength(15); // JavaScript: subdividida.
    expect(planGalaxyShards(5_000_000, 15)).toHaveLength(13); // Python: ceil(5M/400k).
    expect(planGalaxyShards(400_000, 15)).toHaveLength(1); // <= alvo: 1 worker.
    expect(planGalaxyShards(10_000, 15)).toHaveLength(1);
    expect(planGalaxyShards(1, 15)).toHaveLength(1);
    expect(planGalaxyShards(100, 2)).toHaveLength(1); // k <= n.
    expect(planGalaxyShards(0, 15)).toEqual([]);
    expect(() => planGalaxyShards(100, 0)).toThrow(RangeError);
    expect(() => planGalaxyShards(100, -1)).toThrow(RangeError);
  });
});

describe('planGalaxyTeams (aceites #1 e #4 — galaxia por galaxia, subdivididas)', () => {
  it('total <= pool, min 1 por galaxia, monotono nas contagens', () => {
    const counts = [7_000_000, 5_000_000, 3_500_000, 2_500_000, 1_800_000, 1_600_000, 1_200_000, 1_000_000, 900_000, 800_000];
    const teams = planGalaxyTeams(counts, 15);
    expect(teams).toHaveLength(counts.length);
    const sum = teams.reduce((a, b) => a + b, 0);
    expect(sum).toBeLessThanOrEqual(15);
    for (const k of teams) {
      expect(k).toBeGreaterThanOrEqual(1);
    }
    // JavaScript (7M) e Python (5M) subdivididas (aceite #4) e na frente.
    expect(teams[0]).toBeGreaterThanOrEqual(3);
    expect(teams[1]).toBeGreaterThanOrEqual(2);
    expect(teams[0]).toBeGreaterThanOrEqual(teams[1]!);
  });

  it('mais galaxias que workers: a maior fica com w - n + 1, as demais 1', () => {
    const teams = planGalaxyTeams([9, 8, 7, 6, 5, 4], 4);
    expect(teams).toEqual([4 - 6 + 1, 1, 1, 1, 1, 1]);
  });

  it('validacao: contagens negativas ou nao-inteiras lancam', () => {
    expect(() => planGalaxyTeams([5, -1], 4)).toThrow(RangeError);
    expect(planGalaxyTeams([], 4)).toEqual([]);
  });
});

describe('defaultWorkerCount (aceite #3)', () => {
  it('= max(1, cpus - 1)', () => {
    expect(defaultWorkerCount()).toBe(Math.max(1, cpus().length - 1));
    expect(defaultWorkerCount()).toBeGreaterThanOrEqual(1);
  });
});

// ---------------------------------------------------------------------------
// 2. Buffers compartilhados (aceite #2)
// ---------------------------------------------------------------------------

describe('allocateSharedGalaxy', () => {
  it('todos os buffers vivem em SharedArrayBuffer; z === z0 (aliasing do serial)', () => {
    const config = resolveForceConfig();
    const shared = allocateSharedGalaxy(10_000, config, 2);
    expect(shared.xy.buffer).toBeInstanceOf(SharedArrayBuffer);
    expect(shared.z.buffer).toBeInstanceOf(SharedArrayBuffer);
    expect(shared.masses.buffer).toBeInstanceOf(SharedArrayBuffer);
    expect(shared.forces.buffer).toBeInstanceOf(SharedArrayBuffer);
    expect(shared.commits.buffer).toBeInstanceOf(SharedArrayBuffer);
    expect(shared.secondaryGalaxy.buffer).toBeInstanceOf(SharedArrayBuffer);
    expect(shared.secondaryFrac.buffer).toBeInstanceOf(SharedArrayBuffer);
    expect(shared.tree.nodeMass.buffer).toBeInstanceOf(SharedArrayBuffer);
    expect(shared.tree.child.buffer).toBeInstanceOf(SharedArrayBuffer);
    expect(shared.tree.order.buffer).toBeInstanceOf(SharedArrayBuffer);
    expect(shared.z).toBe(shared.z0);
    expect(shared.treeNodeCap).toBe(maxSharedNodes(10_000, config.bhBucketSize));
    expect(shared.xy.length).toBe(10_000 * 2);
    expect(shared.forces.length).toBe(10_000 * 2);
    expect(shared.centroids.length).toBe(2 * 2);
  });

  it('arvore com buffers compartilhados: mesmo build que os plain, bit a bit', () => {
    const config = resolveForceConfig();
    const rand = mulberry32(1234);
    const n = 2_000;
    const xy = new Float32Array(n * 2);
    const masses = new Float32Array(n);
    for (let i = 0; i < n; i += 1) {
      xy[2 * i] = (rand() - 0.5) * 400;
      xy[2 * i + 1] = (rand() - 0.5) * 400;
      masses[i] = 1 + rand() * 50;
    }
    const shared = allocateSharedGalaxy(n, config, 0);
    const plainTree = buildBarnesHutTree(xy, masses, { theta: config.bhTheta, k: config.k2, bucketSize: config.bhBucketSize });
    const sharedTree = buildBarnesHutTree(
      xy,
      masses,
      { theta: config.bhTheta, k: config.k2, bucketSize: config.bhBucketSize },
      shared.tree,
    );
    expect(sharedTree.nodeCount).toBe(plainTree.nodeCount);
    // Travesia por shard sobre a arvore compartilhada == repulsao serial.
    const forces = new Float32Array(n * 2);
    const mid = Math.floor(n / 2);
    computeRepulsionFromTree(sharedTree, { start: 0, end: mid }, forces);
    computeRepulsionFromTree(sharedTree, { start: mid, end: n }, forces);
    expect(Array.from(forces)).toEqual(Array.from(computeRepulsion(xy, masses, { theta: config.bhTheta, k: config.k2, bucketSize: config.bhBucketSize })));
  });

  it('estouro da capacidade compartilhada LANCA (regra 6 — nunca silencioso)', () => {
    const config = resolveForceConfig();
    const rand = mulberry32(7);
    const n = 500;
    const xy = new Float32Array(n * 2);
    const masses = new Float32Array(n);
    for (let i = 0; i < n; i += 1) {
      xy[2 * i] = (rand() - 0.5) * 400;
      xy[2 * i + 1] = (rand() - 0.5) * 400;
      masses[i] = 1 + rand() * 50;
    }
    // Capacidade pequena de PROPOSITO (16 nos): 500 estrelas exigem ~100+.
    const cap = 16;
    const tiny: BarnesHutTreeBuffers = {
      nodeMass: new Float64Array(cap),
      nodeSx: new Float64Array(cap),
      nodeSy: new Float64Array(cap),
      nodeCountArr: new Int32Array(cap),
      nodeStart: new Int32Array(cap),
      nodeDepth: new Uint8Array(cap),
      nodeChildBase: new Int32Array(cap),
      child: new Int32Array(cap * 4),
      order: new Int32Array(n),
    };
    expect(() =>
      buildBarnesHutTree(xy, masses, { theta: config.bhTheta, k: config.k2, bucketSize: config.bhBucketSize }, tiny),
    ).toThrow(/capacidade compartilhada/);
  });
});

// ---------------------------------------------------------------------------
// 3. Equivalencia de range do passo (sem threads)
// ---------------------------------------------------------------------------

describe('passo em duas fases — equivalencia de range (identidade paralela)', () => {
  function runRange(config: ForceConfig, galaxy: SyntheticGalaxy, k: number, iterations: number) {
    const { n, commits, secondaryGalaxy, secondaryFrac, constellations, galaxyPoints } = galaxy;
    const xy = new Float32Array(n * 2);
    const z = new Float32Array(n);
    const z0 = z;
    initialStarPositions(config, galaxy.galaxy, galaxy.devIds, galaxy.commits, { xy, z0 });
    const masses = new Float32Array(n);
    for (let i = 0; i < n; i += 1) {
      masses[i] = 1 + Math.sqrt(commits[i]!);
    }
    const forces = new Float32Array(n * 2);
    const centroids = new Float32Array(constellations.length * 2);
    const noise2 = createPerlin2D(config.seed);
    const perlinScale = Math.max(galaxy.galaxy.radius * config.perlinScaleFrac, 1e-6);
    const shards = planGalaxyShards(n, k, 500);
    for (let t = 1; t <= iterations; t += 1) {
      const tree = buildBarnesHutTree(xy, masses, { theta: config.bhTheta, k: config.k2, bucketSize: config.bhBucketSize });
      computeConstellationCentroids(xy, constellations, centroids);
      // Protocolo do paralelo: RONDA 1 = todas as travesias (leem so),
      // RONDA 2 = todos os movimentos (escrevem so o proprio slot).
      for (const shard of shards) {
        stepGalaxyTraverse(
          config,
          galaxy.galaxy,
          galaxyPoints,
          commits,
          secondaryGalaxy,
          secondaryFrac,
          constellations,
          tree,
          { xy, z, z0: z, masses, forces, range: shard, constellationCentroids: centroids, noise2, perlinScale },
        );
      }
      for (const shard of shards) {
        stepGalaxyMove(config, t, galaxy.galaxy, xy, z, z0, forces, shard, noise2, perlinScale);
      }
    }
    return { xy: Array.from(xy), z: Array.from(z) };
  }

  it('k shards sequenciais == range completo, bit a bit (2 iteracoes)', () => {
    const config = resolveForceConfig({ maxIterations: 100 });
    const galaxy = syntheticGalaxy(42, 1_000);
    const full = runRange(config, galaxy, 1, 2);
    const split = runRange(config, galaxy, 5, 2);
    expect(split.xy).toEqual(full.xy);
    expect(split.z).toEqual(full.z);
  });
});

// ---------------------------------------------------------------------------
// 4. Conductor com pool fake (aceite #6 — identidade bit a bit)
// ---------------------------------------------------------------------------

describe('simulateGalaxyParallel — identidade bit a bit vs serial (aceite #6)', () => {
  for (const k of [1, 3, 5]) {
    it(
      `k=${k}: xy/z/iteracoes/convergencia/deslocamento identicos ao serial`,
      async () => {
        const config = resolveForceConfig({ maxIterations: 200 });
        const galaxy = syntheticGalaxy(1234, 2_500);
        const serial = simulateGalaxyForces(config, {
          galaxy: galaxy.galaxy,
          devIds: galaxy.devIds,
          commits: galaxy.commits,
          secondaryGalaxy: galaxy.secondaryGalaxy,
          secondaryFrac: galaxy.secondaryFrac,
          constellations: galaxy.constellations,
          galaxies: galaxy.galaxyPoints,
        });

        const pool = new FakePool(15, config);
        const parallel = await simulateGalaxyParallel(
          {
            galaxy: galaxy.galaxy,
            devIds: galaxy.devIds,
            commits: galaxy.commits,
            secondaryGalaxy: galaxy.secondaryGalaxy,
            secondaryFrac: galaxy.secondaryFrac,
            constellations: galaxy.constellations,
            counters: { devsWithoutSecondary: 0, devsWithConstellation: 0, devsWithoutConstellation: 0 },
          },
          // Alvo pequeno de PROPOSITO: 2500 estrelas com alvo 500 exigem
          // ceil(2500/500)=5 shards — o despacho multi-shard real e exercitado.
          { config, pool, galaxies: galaxy.galaxyPoints, k, subdivisionTarget: 500, log: () => {} },
        );

        expect(parallel.iterations).toBe(serial.iterations);
        expect(parallel.converged).toBe(serial.converged);
        expect(parallel.finalMeanDisplacement).toBe(serial.finalMeanDisplacement);
        expect(Array.from(parallel.xy)).toEqual(Array.from(serial.xy));
        expect(Array.from(parallel.z)).toEqual(Array.from(serial.z));
        expect(parallel.workerCount).toBe(Math.min(k, 5, 2_500));
      },
      60_000,
    );
  }
});

// ---------------------------------------------------------------------------
// 5. Threads reais
// ---------------------------------------------------------------------------

describe('simulateGalaxyParallel — threads reais (ParallelWorkerPool)', () => {
  it('3 workers == serial, bit a bit (aceites #2 e #6)', async () => {
    const config = resolveForceConfig({ maxIterations: 120 });
    const galaxy = syntheticGalaxy(777, 3_000);
    const serial = simulateGalaxyForces(config, {
      galaxy: galaxy.galaxy,
      devIds: galaxy.devIds,
      commits: galaxy.commits,
      secondaryGalaxy: galaxy.secondaryGalaxy,
      secondaryFrac: galaxy.secondaryFrac,
      constellations: galaxy.constellations,
      galaxies: galaxy.galaxyPoints,
    });

    const pool = new ParallelWorkerPool(3, config);
    await pool.start();
    try {
      const parallel = await simulateGalaxyParallel(
        {
          galaxy: galaxy.galaxy,
          devIds: galaxy.devIds,
          commits: galaxy.commits,
          secondaryGalaxy: galaxy.secondaryGalaxy,
          secondaryFrac: galaxy.secondaryFrac,
          constellations: galaxy.constellations,
          counters: { devsWithoutSecondary: 0, devsWithConstellation: 0, devsWithoutConstellation: 0 },
        },
        // n=3000, alvo 500: ceil(3000/500)=6 >= 3 -> 3 shards reais.
        { config, pool, galaxies: galaxy.galaxyPoints, k: 3, subdivisionTarget: 500, log: () => {} },
      );
      expect(parallel.iterations).toBe(serial.iterations);
      expect(parallel.converged).toBe(serial.converged);
      expect(parallel.finalMeanDisplacement).toBe(serial.finalMeanDisplacement);
      expect(Array.from(parallel.xy)).toEqual(Array.from(serial.xy));
      expect(Array.from(parallel.z)).toEqual(Array.from(serial.z));
    } finally {
      await pool.terminateAll();
    }
  }, 60_000);
});

// ---------------------------------------------------------------------------
// 6. Falha de worker aborta o run
// ---------------------------------------------------------------------------

describe('falhas de worker', () => {
  it('erro em qualquer worker aborta a simulacao (nunca lixo parcial)', async () => {
    const config = resolveForceConfig({ maxIterations: 200 });
    const galaxy = syntheticGalaxy(5, 800);
    const pool = new FakePool(3, config);
    // Envenena um dos workers ANTES do run: a proxima mensagem falha.
    pool.failWith(new Error('worker explodiu (teste)'));
    await expect(
      simulateGalaxyParallel(
        {
          galaxy: galaxy.galaxy,
          devIds: galaxy.devIds,
          commits: galaxy.commits,
          secondaryGalaxy: galaxy.secondaryGalaxy,
          secondaryFrac: galaxy.secondaryFrac,
          constellations: galaxy.constellations,
          counters: { devsWithoutSecondary: 0, devsWithConstellation: 0, devsWithoutConstellation: 0 },
        },
        { config, pool, galaxies: galaxy.galaxyPoints, k: 3, log: () => {} },
      ),
    ).rejects.toThrow('worker explodiu');
  });
});

// ---------------------------------------------------------------------------
// 7. Fluxo completo com PG fake
// ---------------------------------------------------------------------------

class FakePgClient {
  galaxies: Array<{ id: string; pos_x: number; pos_y: number; pos_z: number; radius: number }> = [];
  stars: Array<{ dev_id: number; galaxy_id: string | null; commits_total: number; languages_percentages: Record<string, number> | null }> = [];
  memberships: Array<{ dev_id: number; org_id: number; total_commits: number | null; member_count: number | null }> = [];
  totalDevs = 0;
  updated: Array<{ dev_id: number; pos_x: number; pos_y: number; pos_z: number }> = [];
  runStatus: string[] = [];
  released = 0;
  queries: string[] = [];

  release(): void {
    this.released += 1;
  }

  async query(sql: string, params?: unknown[]): Promise<{ rows: unknown[]; rowCount?: number | null }> {
    this.queries.push(sql);
    const trimmed = sql.trimStart();
    if (trimmed.startsWith('SELECT count(*) AS total FROM devs WHERE galaxy_id IS NULL')) {
      const n = this.stars.filter((s) => s.galaxy_id === null).length;
      return { rows: [{ total: String(n) }], rowCount: 1 };
    }
    if (trimmed.startsWith('SELECT count(*) AS total FROM devs')) {
      return { rows: [{ total: String(this.totalDevs) }], rowCount: 1 };
    }
    if (trimmed.startsWith('SELECT galaxy_id, count(*) AS total FROM devs')) {
      const counts = new Map<string, number>();
      for (const s of this.stars) {
        if (s.galaxy_id !== null) {
          counts.set(s.galaxy_id, (counts.get(s.galaxy_id) ?? 0) + 1);
        }
      }
      return { rows: [...counts.entries()].map(([galaxy_id, total]) => ({ galaxy_id, total: String(total) })), rowCount: counts.size };
    }
    if (trimmed.startsWith('SELECT id, pos_x, pos_y, pos_z, radius FROM galaxies')) {
      return { rows: this.galaxies, rowCount: this.galaxies.length };
    }
    if (trimmed.startsWith('SELECT dev_id, commits_total, languages_percentages')) {
      const galaxyId = params![0] as string;
      const cursor = Number(params![1]);
      const limit = Number(params![2]);
      const rows = this.stars
        .filter((s) => s.galaxy_id === galaxyId && s.dev_id > cursor)
        .sort((a, b) => a.dev_id - b.dev_id)
        .slice(0, limit)
        .map((s) => ({
          dev_id: String(s.dev_id),
          commits_total: String(s.commits_total),
          languages_percentages: s.languages_percentages,
        }));
      return { rows, rowCount: rows.length };
    }
    if (trimmed.startsWith('SELECT m.dev_id, m.org_id')) {
      const devIds = new Set((params![0] as number[]).map(Number));
      const rows = this.memberships
        .filter((m) => devIds.has(m.dev_id))
        .map((m) => ({
          dev_id: String(m.dev_id),
          org_id: String(m.org_id),
          total_commits: m.total_commits === null ? null : String(m.total_commits),
          member_count: m.member_count === null ? null : String(m.member_count),
        }));
      return { rows, rowCount: rows.length };
    }
    if (trimmed.startsWith('UPDATE devs')) {
      const devIds = params![0] as number[];
      const xs = params![1] as number[];
      const ys = params![2] as number[];
      const zs = params![3] as number[];
      for (let i = 0; i < devIds.length; i += 1) {
        this.updated.push({
          dev_id: Number(devIds[i]),
          pos_x: Number(xs[i]),
          pos_y: Number(ys[i]),
          pos_z: Number(zs[i]),
        });
      }
      return { rows: [], rowCount: devIds.length };
    }
    if (trimmed.startsWith('INSERT INTO pipeline_runs')) {
      this.runStatus.push(trimmed.includes("'done'") ? 'done' : 'running');
      return { rows: [], rowCount: 0 };
    }
    return { rows: [], rowCount: 0 };
  }
}

function happyFake(): FakePgClient {
  const pg = new FakePgClient();
  pg.galaxies = [
    { id: 'TypeScript', pos_x: 0, pos_y: 0, pos_z: 0, radius: 100 },
    { id: 'Go', pos_x: 300, pos_y: 0, pos_z: 0, radius: 50 },
  ];
  pg.stars = [
    { dev_id: 1, galaxy_id: 'TypeScript', commits_total: 50, languages_percentages: { TypeScript: 0.6, Go: 0.4 } },
    { dev_id: 2, galaxy_id: 'TypeScript', commits_total: 120, languages_percentages: { TypeScript: 1.0 } },
    { dev_id: 3, galaxy_id: 'TypeScript', commits_total: 30, languages_percentages: { TypeScript: 1.0 } },
    { dev_id: 4, galaxy_id: 'TypeScript', commits_total: 400, languages_percentages: null },
    { dev_id: 5, galaxy_id: 'TypeScript', commits_total: 10, languages_percentages: { TypeScript: 1.0 } },
    { dev_id: 6, galaxy_id: 'Go', commits_total: 200, languages_percentages: { Go: 1.0 } },
    { dev_id: 7, galaxy_id: 'Go', commits_total: 5, languages_percentages: null },
    { dev_id: 8, galaxy_id: null, commits_total: 999, languages_percentages: null },
  ];
  pg.totalDevs = 8;
  pg.memberships = [
    { dev_id: 1, org_id: 100, total_commits: 200, member_count: 2 },
    { dev_id: 2, org_id: 100, total_commits: 200, member_count: 2 },
    { dev_id: 3, org_id: 200, total_commits: null, member_count: null },
  ];
  return pg;
}

describe('spatializeStarsParallel — fluxo com fakes (threads reais)', () => {
  it('caminho feliz: mesmas contagens do serial e posicoes bit a bit identicas', async () => {
    const serialPg = happyFake();
    const serial = await spatializeStars({
      pool: { connect: async () => serialPg as unknown as PoolClient },
      pageSize: 2,
      log: () => {},
    });

    const parallelPg = happyFake();
    const parallel = await spatializeStarsParallel({
      pool: { connect: async () => parallelPg as unknown as PoolClient },
      pageSize: 2,
      workers: 2,
      log: () => {},
    });

    expect(parallel).toMatchObject({
      galaxyCount: serial.galaxyCount,
      emptyGalaxyCount: serial.emptyGalaxyCount,
      positioned: serial.positioned,
      devsWithoutGalaxy: serial.devsWithoutGalaxy,
      devsInUnknownGalaxies: serial.devsInUnknownGalaxies,
      devsWithoutSecondary: serial.devsWithoutSecondary,
      devsWithConstellation: serial.devsWithConstellation,
      devsWithoutConstellation: serial.devsWithoutConstellation,
      nonConvergedGalaxies: serial.nonConvergedGalaxies,
      iterationsTotal: serial.iterationsTotal,
      finalMeanDisplacementFrac: serial.finalMeanDisplacementFrac,
    });
    expect(parallel.elapsedMs).toBeGreaterThanOrEqual(0);
    expect(parallelPg.runStatus).toEqual(['running', 'done']);
    expect(parallelPg.released).toBe(1);
    // Galaxias rodam CONCORRENTES (cada uma no seu time) — a ordem de
    // gravacao e por conclusao; o CONTEUDO gravado e o mesmo do serial.
    const byDevId = (a: { dev_id: number }, b: { dev_id: number }) => a.dev_id - b.dev_id;
    expect([...parallelPg.updated].sort(byDevId)).toEqual([...serialPg.updated].sort(byDevId));
  }, 60_000);

  it('galaxia vazia e contada (divergencia leve) e devs sem galaxy_id nunca posicionados', async () => {
    const pg = happyFake();
    pg.galaxies.push({ id: 'Rust', pos_x: 600, pos_y: 0, pos_z: 0, radius: 40 });
    const result = await spatializeStarsParallel({
      pool: { connect: async () => pg as unknown as PoolClient },
      workers: 2,
      log: () => {},
    });
    expect(result.galaxyCount).toBe(3);
    expect(result.emptyGalaxyCount).toBe(1);
    expect(result.positioned).toBe(7);
    expect(pg.updated.some((u) => u.dev_id === 8)).toBe(false);
  }, 60_000);
});

describe('CLI spatialize-stars — modo paralelo', () => {
  it('default paralelo com --workers; imprime relatorio com as contagens do serial', async () => {
    const pg = happyFake();
    const logged: string[] = [];
    const outputs: string[] = [];
    let exitCode = 0;
    let ended = false;
    await runSpatializeStars(['--workers', '2'], {
      pool: {
        connect: async () => pg as unknown as PoolClient,
        end: async () => {
          ended = true;
        },
      } as unknown as Pool,
      log: (m) => logged.push(m),
      out: (m) => outputs.push(m),
      setExitCode: (code) => {
        exitCode = code;
      },
    });
    expect(logged.some((line) => line.includes('parallel, 2 worker(s)'))).toBe(true);
    expect(logged.some((line) => line.includes('times por galaxia'))).toBe(true);
    expect(outputs.join('\n')).toContain('spatialize-stars ok (2 galaxias, 7 devs');
    expect(exitCode).toBe(0);
    expect(ended).toBe(true);
    expect(pg.released).toBe(1);
  }, 60_000);
});

// ---------------------------------------------------------------------------
// 8. Integracao real no Postgres local
// ---------------------------------------------------------------------------

const postgresAvailable = process.env.GU_PG_DATABASE !== undefined;
const PG_TEST_DATABASE = 'universe_test_stars_504';
const TEST_TIMEOUT_MS = 90_000;

describe.skipIf(!postgresAvailable)('spatializeStarsParallel — integracao real no Postgres local', () => {
  let adminPg: Pool;
  let pool: Pool;

  beforeAll(async () => {
    const { Pool } = await import('pg');
    const { defaultMigrationsDir, pgConfigFromEnv, runMigrations } = await import('../db/migrate.js');
    adminPg = new Pool({ ...pgConfigFromEnv(), database: 'postgres', max: 1 });
    await adminPg.query(`DROP DATABASE IF EXISTS ${PG_TEST_DATABASE} WITH (FORCE)`);
    await adminPg.query(`CREATE DATABASE ${PG_TEST_DATABASE}`);
    pool = new Pool({ ...pgConfigFromEnv(), database: PG_TEST_DATABASE, max: 4 });
    await runMigrations(pool, defaultMigrationsDir(import.meta.url));
    await pool.query(
      `INSERT INTO galaxies (id, name, color, pos_x, pos_y, pos_z, radius, dev_count, total_commits)
       VALUES ('TypeScript', 'TypeScript', NULL, 0, 0, 0, 100, 10, 50000),
              ('Go', 'Go', NULL, 300, 0, 0, 50, 2, 1000)`,
    );
    await pool.query(
      `INSERT INTO devs (dev_id, login, galaxy_id, commits_total, languages_percentages)
       SELECT i, 'stars-504-' || i,
              CASE
                WHEN i <= 10 THEN 'TypeScript'
                WHEN i <= 12 THEN 'Go'
                WHEN i = 13 THEN NULL
                ELSE 'MissingLang'
              END,
              (i * 137) % 50000,
              CASE WHEN i = 1 THEN '{"TypeScript": 0.6, "Go": 0.4}'::jsonb ELSE NULL END
       FROM generate_series(1, 14) AS i`,
    );
    await pool.query(`INSERT INTO orgs (org_id, login) VALUES (100, 'org-a'), (200, 'org-b')`);
    await pool.query(`INSERT INTO org_members (org_id, dev_id) VALUES (100, 1), (100, 2), (200, 3)`);
    await pool.query(
      `INSERT INTO constellations (id, name, org_id, galaxy_id, member_count, total_commits, central_dev_id)
       VALUES ('con_100', 'org-a', 100, 'TypeScript', 2, 300, 1)`,
    );
  }, TEST_TIMEOUT_MS);

  afterAll(async () => {
    if (pool) await pool.end();
    await adminPg.query(`DROP DATABASE IF EXISTS ${PG_TEST_DATABASE} WITH (FORCE)`);
    await adminPg.end();
  }, TEST_TIMEOUT_MS);

  it('paralelo grava EXATAMENTE o que o serial grava (bit a bit no float4 do PG)', async () => {
    const serial = await spatializeStars({ pool, log: () => {} });
    const serialRows = await pool.query(
      `SELECT dev_id, pos_x, pos_y, pos_z FROM devs WHERE galaxy_id IS NOT NULL AND galaxy_id != 'MissingLang' ORDER BY dev_id`,
    );

    await pool.query(`DELETE FROM pipeline_runs WHERE stage = 'spatialize-stars'`);
    const parallel = await spatializeStarsParallel({ pool, workers: 3, log: () => {} });

    expect(parallel).toMatchObject({
      galaxyCount: serial.galaxyCount,
      emptyGalaxyCount: serial.emptyGalaxyCount,
      positioned: serial.positioned,
      devsWithoutGalaxy: serial.devsWithoutGalaxy,
      devsInUnknownGalaxies: serial.devsInUnknownGalaxies,
      devsWithoutSecondary: serial.devsWithoutSecondary,
      devsWithConstellation: serial.devsWithConstellation,
      devsWithoutConstellation: serial.devsWithoutConstellation,
      nonConvergedGalaxies: serial.nonConvergedGalaxies,
      iterationsTotal: serial.iterationsTotal,
    });
    const parallelRows = await pool.query(
      `SELECT dev_id, pos_x, pos_y, pos_z FROM devs WHERE galaxy_id IS NOT NULL AND galaxy_id != 'MissingLang' ORDER BY dev_id`,
    );
    expect(parallelRows.rows).toEqual(serialRows.rows);
    const runs = await pool.query(
      `SELECT count(*) FROM pipeline_runs WHERE stage = 'spatialize-stars'`,
    );
    expect(Number(runs.rows[0]?.count)).toBe(1);
  }, TEST_TIMEOUT_MS);
});