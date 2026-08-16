// Espacializacao paralela por galaxia com worker_threads — GU-504 (L5-04).
//
//   GH Archive -> ... -> devs/galaxies (GU-501/402) -> GU-503 serial
//   GU-504: o MESMO passo de forcas do GU-503, com a travesia do Barnes-Hut
//   e o movimento executados por workers em memoria COMPARTILHADA.
//
// ARQUITETURA — "conductor":
//   - O main thread (conductor) carrega a galaxia (loadGalaxyStars, a MESMA
//     funcao do serial), aloca os buffers em SharedArrayBuffer (aceite #2),
//     faz a colocacao inicial e as massas, e a cada iteracao CONSTRUI a
//     quadtree (build e o UNICO escritor dos arrays da arvore; a travesia e
//     somente leitura — leitura concorrente segura por construcao) e envia
//     'iterate' para os k workers do time da galaxia.
//   - Cada worker executa as MESMAS fases do passo serial (fonte unica:
//     stepGalaxyTraverse no 'iterate', stepGalaxyMove no 'move') sobre o SEU
//     shard e responde 'shardDone' a cada ronda. Sem Atomics.wait, sem locks:
//     o sincronismo e por mensagem (estrelas de shards diferentes nunca se
//     escrevem; cada estrela e processada por exatamente um worker). As duas
//     rondas por iteracao (primeiro TODAS as travesias, depois TODOS os
//     movimentos) preservam a semantica serial: a travesia de qualquer shard
//     ve as posicoes do inicio da iteracao.
//   - A convergencia e decidida pelo conductor com meanDisplacementFromForces
//     sobre o buffer COMPLETO, em ordem serial — bit a bit o valor do serial.
//   - Galaxias rodam CONCORRENTES, cada uma no seu time (aceite #1); a
//     subdivisao (aceite #4) e proporcional ao custo de travesia (n*log2 n,
//     water-filling: o proximo worker sempre vai para a galaxia com a maior
//     carga atual — minimiza a parede). Pool = cpus - 1 (aceite #3).
//   - Determinismo: o agendamento nao afeta bytes — a identidade com o serial
//     e testada bit a bit (aceite #6) para k=1/3/5 e com threads reais.
//
// MEMORIA: buffers compartilhados por galaxia (xy/z/masses/forces/commits/
// secondary ~ n*40B) + arvore com capacidade FIXA (maxSharedNodes; estourar
// LANCA — regra 6, nunca silencioso). Galaxias concorrentes somam ~1.5GB pico
// na distribuicao real (32GB folgados); a carga do Postgres e sequencial
// (uma conexao, keyset com backpressure).
//
// FALHA: qualquer erro de worker (thread ou passo) aborta o run inteiro
// (acquire/wait assertam a saude do pool); workers sao terminados no finally.

import { Worker } from 'node:worker_threads';
import { cpus } from 'node:os';
import type { PoolClient } from 'pg';

import {
  buildBarnesHutTree,
  maxSharedNodes,
  type BarnesHutTreeBuffers,
} from './barnes-hut.js';
import {
  INSERT_RUN_DONE_SQL,
  INSERT_RUN_RUNNING_SQL,
  SPATIALIZE_STARS_PAGE_SIZE,
  SPATIALIZE_STARS_STAGE,
  SPATIALIZE_STARS_TARGET,
  SPATIALIZE_STARS_UPDATE_CHUNK,
  STARS_GALAXIES_SQL,
  STARS_NULL_GALAXY_SQL,
  STARS_TOTAL_DEVS_SQL,
  UPDATE_STAR_POSITIONS_SQL,
  computeConstellationCentroids,
  initialStarPositions,
  iterationStep,
  loadGalaxyStars,
  meanDisplacementFromForces,
  starMass,
  toFiniteNumber,
  type GalaxyPoint,
  type GalaxyRecord,
  type LoadedGalaxy,
  type SpatializeStarsResult,
} from './forces.js';
import { DEFAULT_FORCE_CONFIG, type ForceConfig } from './config.js';
import { toSafeNonNegativeInteger } from '../classify/galaxy.js';
import type { WorkerRequest, WorkerResponse, WorkerSharedBuffers } from './parallel-core.js';

/** URL do registro tsx (file://) injetado via execArgv nos workers. */
const REGISTER_WORKER_URL = new URL('./register-worker.mjs', import.meta.url).href;
/** Entrypoint do worker (arquivo .ts — carregado pelo registro acima). */
const WORKER_ENTRY_URL = new URL('./parallel-worker.ts', import.meta.url);

/** Alvo de subdivisao: galaxia com n <= alvo fica em 1 worker (aceite #4). */
export const SUBDIVISION_TARGET_STARS = 400_000;

/** Pool dimensionado por os.cpus().length - 1 (aceite #3) — ao menos 1. */
export function defaultWorkerCount(): number {
  return Math.max(1, (cpus().length ?? 1) - 1);
}

/** Shards contiguos cobrindo [0, n) (estrela so pertence a um shard). */
export interface GalaxyShard {
  start: number;
  end: number;
}

/**
 * Divide uma galaxia de n estrelas em shards contiguos (aceite #4): k =
 * min(workers, ceil(n / target), n) — tamanhos diferem em no maximo 1 (base
 * + remainder). Pura e exportada para o teste. `target` e o alvo de
 * subdivisao (default SUBDIVISION_TARGET_STARS; testes usam alvo menor para
 * exercitar o despacho multi-shard em escala pequena).
 */
export function planGalaxyShards(n: number, workers: number, target: number = SUBDIVISION_TARGET_STARS): GalaxyShard[] {
  if (!Number.isInteger(workers) || workers < 1) {
    throw new RangeError(`workers deve ser inteiro >= 1, recebido: ${workers}`);
  }
  if (!Number.isSafeInteger(n) || n < 0) {
    throw new RangeError(`n deve ser inteiro >= 0, recebido: ${n}`);
  }
  if (!Number.isSafeInteger(target) || target < 1) {
    throw new RangeError(`target deve ser inteiro >= 1, recebido: ${target}`);
  }
  if (n === 0) {
    return [];
  }
  const k = Math.min(workers, Math.max(1, Math.ceil(n / target)), n);
  const shards: GalaxyShard[] = [];
  const base = Math.floor(n / k);
  const extra = n % k;
  for (let s = 0; s < k; s += 1) {
    const start = s * base + Math.min(s, extra);
    const end = (s + 1) * base + Math.min(s + 1, extra);
    shards.push({ start, end });
  }
  return shards;
}

/**
 * Times por galaxia (quantos workers cada uma recebe), counts DESC, total
 * <= workers. Water-filling pelo custo de travesia w_g = n_g * log2(n_g + 1):
 * a cada passo o worker extra vai para a galaxia com a MAIOR carga atual
 * (w_g / k_g) — minimiza a parede (galaxias grandes como JavaScript/Python
 * sao subdivididas, aceite #4; com mais galaxias que workers a maior fica
 * com w - n + 1). Pura e exportada para o teste.
 */
export function planGalaxyTeams(counts: readonly number[], workers: number): number[] {
  const n = counts.length;
  const w = Math.max(1, Math.floor(workers));
  if (n === 0) {
    return [];
  }
  for (const c of counts) {
    if (!Number.isSafeInteger(c) || c < 0) {
      throw new RangeError(`contagem invalida: ${c}`);
    }
  }
  if (n >= w) {
    return counts.map((_, i) => (i === 0 ? w - n + 1 : 1));
  }
  const weights = counts.map((c) => Math.max(c, 1) * Math.log2(Math.max(c, 2)));
  const teams = counts.map(() => 1);
  let remaining = w - n;
  while (remaining > 0) {
    let best = 0;
    let bestLoad = -Infinity;
    for (let g = 0; g < n; g += 1) {
      const load = weights[g]! / teams[g]!;
      if (load > bestLoad) {
        bestLoad = load;
        best = g;
      }
    }
    teams[best] = (teams[best] ?? 1) + 1;
    remaining -= 1;
  }
  return teams;
}

/** Views compartilhadas de UMA galaxia (todo array sobre SharedArrayBuffer). */
export interface SharedGalaxyBuffers {
  xy: Float32Array;
  z: Float32Array;
  z0: Float32Array;
  masses: Float32Array;
  forces: Float32Array;
  commits: Float32Array;
  secondaryGalaxy: Int32Array;
  secondaryFrac: Float32Array;
  tree: BarnesHutTreeBuffers;
  centroids: Float32Array;
  n: number;
  treeNodeCap: number;
}

function sharedF32(length: number): Float32Array {
  return new Float32Array(new SharedArrayBuffer(Math.max(1, length) * 4));
}
function sharedI32(length: number): Int32Array {
  return new Int32Array(new SharedArrayBuffer(Math.max(1, length) * 4));
}
function sharedU8(length: number): Uint8Array {
  return new Uint8Array(new SharedArrayBuffer(Math.max(1, length)));
}
function sharedF64(length: number): Float64Array {
  return new Float64Array(new SharedArrayBuffer(Math.max(1, length) * 8));
}

/**
 * Aloca os buffers compartilhados de uma galaxia (aceite #2). z e z0 sao o
 * MESMO array (o aliasing do serial — zRestoreK*(z0-z) e 0 por construcao —
 * e preservado bit a bit; um unico array compartilhado evita divergencias).
 * A arvore tem capacidade FIXA maxSharedNodes(n, bucketSize): o build LANCA
 * se estourar (regra 6). `centroids` tem pulls*2 slots (re-escrito a cada
 * iteracao pelo conductor).
 */
export function allocateSharedGalaxy(n: number, config: ForceConfig, pullCount: number): SharedGalaxyBuffers {
  if (!Number.isSafeInteger(n) || n < 1) {
    throw new RangeError(`n deve ser inteiro >= 1, recebido: ${n}`);
  }
  const z = sharedF32(n);
  const treeNodeCap = maxSharedNodes(n, config.bhBucketSize);
  return {
    xy: sharedF32(n * 2),
    z,
    z0: z,
    masses: sharedF32(n),
    forces: sharedF32(n * 2),
    commits: sharedF32(n),
    secondaryGalaxy: sharedI32(n),
    secondaryFrac: sharedF32(n),
    tree: {
      nodeMass: sharedF64(treeNodeCap),
      nodeSx: sharedF64(treeNodeCap),
      nodeSy: sharedF64(treeNodeCap),
      nodeCountArr: sharedI32(treeNodeCap),
      nodeStart: sharedI32(treeNodeCap),
      nodeDepth: sharedU8(treeNodeCap),
      nodeChildBase: sharedI32(treeNodeCap),
      child: sharedI32(treeNodeCap * 4),
      order: sharedI32(n),
    },
    centroids: sharedF32(Math.max(1, pullCount) * 2),
    n,
    treeNodeCap,
  };
}

// ---------------------------------------------------------------------------
// Pool de workers (threads reais) + contrato usado pelo conductor
// ---------------------------------------------------------------------------

/** Handle de um worker (thread real ou fake dos testes). */
export interface GalaxyWorker {
  send(message: unknown): void;
}

/** Contrato do pool visto pelo conductor (fake nos testes, threads em prod). */
export interface GalaxyWorkerPool {
  /** Capacidade (tamanho do pool) — para planejar os shards. */
  readonly size: number;
  acquireTeam(k: number): Promise<GalaxyWorker[]>;
  waitReady(team: GalaxyWorker[], k: number): Promise<void>;
  waitShardsDone(team: GalaxyWorker[], taskId: number, k: number): Promise<void>;
  releaseTeam(team: GalaxyWorker[], k: number): Promise<void>;
  assertHealthy(): void;
}

class ThreadWorkerHandle implements GalaxyWorker {
  private readyResolve: (() => void) | null = null;
  private shardResolve: (() => void) | null = null;
  constructor(private readonly worker: Worker, private readonly onFail: (error: Error) => void) {
    worker.on('message', (message: WorkerResponse) => {
      switch (message.type) {
        case 'ready':
          this.readyResolve?.();
          this.readyResolve = null;
          break;
        case 'shardDone':
          this.shardResolve?.();
          this.shardResolve = null;
          break;
        case 'error':
          this.onFail(new Error(`worker reportou erro: ${message.message}`));
          break;
      }
    });
    worker.on('error', (error) => this.onFail(error instanceof Error ? error : new Error(String(error))));
    worker.on('messageerror', (error) => this.onFail(new Error(String(error))));
    worker.on('exit', (code) => {
      if (code !== 0) {
        this.onFail(new Error(`worker encerrou inesperadamente (codigo ${code})`));
      }
    });
  }

  send(message: unknown): void {
    this.worker.postMessage(message);
  }

  waitReady(): Promise<void> {
    return new Promise<void>((resolve) => {
      this.readyResolve = resolve;
    });
  }

  waitShardDone(): Promise<void> {
    return new Promise<void>((resolve) => {
      this.shardResolve = resolve;
    });
  }

  /** Resolve esperas pendentes (ready/shardDone) para o assert propagar. */
  fail(): void {
    this.readyResolve?.();
    this.readyResolve = null;
    this.shardResolve?.();
    this.shardResolve = null;
  }

  terminate(): Promise<void> {
    return this.worker.terminate().then(() => undefined);
  }
}

/**
 * Pool real: spawna `size` threads no start (config pela workerData) e
 * distribui times por galaxia. Qualquer falha trava o pool (failure) e as
 * esperas passam a assertar a saude — o run aborta sem mensagens orfas.
 */
export class ParallelWorkerPool implements GalaxyWorkerPool {
  private failure: Error | null = null;
  private handles: ThreadWorkerHandle[] = [];
  private idle: ThreadWorkerHandle[] = [];
  private waiters: Array<(worker: ThreadWorkerHandle) => void> = [];

  constructor(readonly size: number, private readonly config: ForceConfig) {}

  async start(): Promise<void> {
    for (let i = 0; i < this.size; i += 1) {
      const worker = new Worker(WORKER_ENTRY_URL, {
        workerData: { config: this.config },
        execArgv: ['--import', REGISTER_WORKER_URL],
      });
      const handle = new ThreadWorkerHandle(worker, (error) => this.fail(error));
      this.handles.push(handle);
      this.idle.push(handle);
    }
  }

  private fail(error: Error): void {
    if (this.failure === null) {
      this.failure = error;
    }
    for (const waiter of this.waiters.splice(0)) {
      waiter(this.idle.pop()!);
    }
    // Resolve as esperas pendentes (ready/shardDone): o awaiting continua e o
    // assertHealthy logo depois PROPAGA o erro — nunca espera em silencio.
    for (const handle of this.handles) {
      handle.fail();
    }
  }

  assertHealthy(): void {
    if (this.failure !== null) {
      throw this.failure;
    }
  }

  private async acquire(): Promise<ThreadWorkerHandle> {
    const idle = this.idle.pop();
    if (idle !== undefined) {
      return idle;
    }
    await new Promise<void>((resolve) => {
      this.waiters.push(() => resolve());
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
    await Promise.all(team.slice(0, k).map((handle) => (handle as ThreadWorkerHandle).waitReady()));
    this.assertHealthy();
  }

  async waitShardsDone(team: GalaxyWorker[], _taskId: number, k: number): Promise<void> {
    await Promise.all(team.slice(0, k).map((handle) => (handle as ThreadWorkerHandle).waitShardDone()));
    this.assertHealthy();
  }

  async releaseTeam(team: GalaxyWorker[], k: number): Promise<void> {
    for (let i = 0; i < k; i += 1) {
      this.idle.push(team[i] as ThreadWorkerHandle);
    }
    for (const waiter of this.waiters.splice(0)) {
      const worker = this.idle.pop();
      if (worker !== undefined) {
        waiter(worker);
      }
    }
  }

  async terminateAll(): Promise<void> {
    await Promise.allSettled(this.handles.map((handle) => handle.terminate()));
    this.handles = [];
    this.idle = [];
  }
}

// ---------------------------------------------------------------------------
// Simulacao de UMA galaxia em paralelo (conductor)
// ---------------------------------------------------------------------------

export interface SimulateGalaxyParallelOptions {
  config: ForceConfig;
  pool: GalaxyWorkerPool;
  galaxies: GalaxyPoint[];
  /** Tamanho do time desta galaxia (planejado pelo agendador; <= pool.size). */
  k: number;
  /** Alvo de subdivisao (default SUBDIVISION_TARGET_STARS; testes usam menor). */
  subdivisionTarget?: number;
  log?: (message: string) => void;
}

export interface SimulatedGalaxyResult {
  /** Copias plain (fora do SAB) para a persistencia — o SAB e descartado. */
  xy: Float32Array;
  z: Float32Array;
  iterations: number;
  converged: boolean;
  finalMeanDisplacement: number;
  /** Workers do time (agendamento honesto no relatorio). */
  workerCount: number;
}

/**
 * Simula UMA galaxia com o time de k workers (aceites #1-#4): colocacao
 * inicial e massas no conductor; a cada iteracao a arvore e construida nos
 * buffers compartilhados, os centroides sao computados (fonte unica) e os k
 * shards executam o passo em paralelo. Bit a bit identico ao serial
 * (aceite #6): mesmos buffers de entrada, mesma sequencia de escritas, o
 * deslocamento medio final calculado em ORDEM SERIAL pelo conductor.
 */
export async function simulateGalaxyParallel(
  loaded: LoadedGalaxy,
  options: SimulateGalaxyParallelOptions,
): Promise<SimulatedGalaxyResult> {
  const config = options.config;
  const log = options.log ?? (() => {});
  const { galaxy } = loaded;
  const n = loaded.devIds.length;
  const maxIterations = config.maxIterations;

  const taskId = taskIdCounter++;
  // Time REAL do time: o numero de shards (planGalaxyShards e limitado pelo
  // alvo de subdivisao e por n — uma galaxia pequena pode caber em 1 shard
  // mesmo com time maior; o excedente nao e adquirido nem despachado).
  const shards = planGalaxyShards(
    n,
    Math.max(1, Math.floor(options.k)),
    options.subdivisionTarget ?? SUBDIVISION_TARGET_STARS,
  );
  const k = shards.length;
  const team = await options.pool.acquireTeam(k);

  const shared = allocateSharedGalaxy(n, config, loaded.constellations.length);
  shared.commits.set(loaded.commits);
  shared.secondaryGalaxy.set(loaded.secondaryGalaxy);
  shared.secondaryFrac.set(loaded.secondaryFrac);
  for (let i = 0; i < n; i += 1) {
    shared.masses[i] = starMass(loaded.commits[i]!);
  }
  initialStarPositions(config, galaxy, loaded.devIds, loaded.commits, { xy: shared.xy, z0: shared.z0 });
  const centroids = shared.centroids;
  log(`galaxia '${galaxy.id}': ${n} devs em ${k} worker(s)`);
  try {
    const workerBuffers: WorkerSharedBuffers = {
      xy: shared.xy,
      z: shared.z,
      z0: shared.z0,
      masses: shared.masses,
      forces: shared.forces,
      commits: shared.commits,
      secondaryGalaxy: shared.secondaryGalaxy,
      secondaryFrac: shared.secondaryFrac,
      tree: shared.tree,
    };
    for (let s = 0; s < k; s += 1) {
      team[s]!.send({
        type: 'task',
        taskId,
        shardIdx: s,
        shard: shards[s]!,
        galaxy,
        galaxies: options.galaxies,
        constellations: loaded.constellations,
        perlinScale: Math.max(galaxy.radius * config.perlinScaleFrac, 1e-6),
        n,
        buffers: workerBuffers,
      } satisfies WorkerRequest);
    }
    await options.pool.waitReady(team, k);

    let iterations = 0;
    let converged = false;
    let finalMeanDisplacement = 0;
    for (let t = 1; t <= maxIterations; t += 1) {
      iterations = t;
      // Centroides sobre o xy ATUAL (mesma formula/ordem do serial).
      computeConstellationCentroids(shared.xy, loaded.constellations, centroids);
      // Build (unico escritor) + dispatch; travesias leem so.
      const tree = buildBarnesHutTree(
        shared.xy,
        shared.masses,
        { theta: config.bhTheta, k: config.k2, bucketSize: config.bhBucketSize },
        shared.tree,
      );
      const treeMeta = {
        root: tree.root,
        rootSide: tree.rootSide,
        minDist2: tree.minDist2,
        theta: tree.theta,
        k: tree.k,
        nodeCount: tree.nodeCount,
      };
      // Ronda 1: TRAVESIA (forcas) — somente leitura de xy. Todos os shards
      // veem as posicoes do INICIO da iteracao (semantica serial).
      for (let s = 0; s < k; s += 1) {
        team[s]!.send({
          type: 'iterate',
          taskId,
          t,
          tree: treeMeta,
          centroids,
        } satisfies WorkerRequest);
      }
      await options.pool.waitShardsDone(team, taskId, k);
      // Ronda 2: MOVIMENTO — cada worker le so o proprio slot (sem race).
      for (let s = 0; s < k; s += 1) {
        team[s]!.send({ type: 'move', taskId, t } satisfies WorkerRequest);
      }
      await options.pool.waitShardsDone(team, taskId, k);

      // Convergencia EM ORDEM SERIAL sobre o buffer completo (bit-identico
      // ao valor que o serial calcularia no fim da iteracao).
      const step = iterationStep(config, t, galaxy.radius);
      finalMeanDisplacement = meanDisplacementFromForces(shared.forces, step, config.forceRef);
      if (finalMeanDisplacement < config.convergenceFrac * galaxy.radius) {
        converged = true;
        break;
      }
    }
    for (let s = 0; s < k; s += 1) {
      team[s]!.send({ type: 'release', taskId } satisfies WorkerRequest);
    }
    return {
      xy: shared.xy.slice(),
      z: shared.z.slice(),
      iterations,
      converged,
      finalMeanDisplacement,
      workerCount: k,
    };
  } finally {
    await options.pool.releaseTeam(team, k);
  }
}

let taskIdCounter = 1;

// ---------------------------------------------------------------------------
// Fluxo principal paralelo (mesma orquestracao/contagens do serial)
// ---------------------------------------------------------------------------

/** Contagem de devs por galaxia (agendamento DESC — paralelo; serial nao usa). */
export const PARALLEL_GALAXY_COUNTS_SQL =
  `SELECT galaxy_id, count(*) AS total FROM devs WHERE galaxy_id IS NOT NULL ` +
  `GROUP BY galaxy_id ORDER BY galaxy_id`;

export interface SpatializeStarsParallelOptions {
  pool: {
    connect(): Promise<PoolClient>;
  };
  config?: ForceConfig;
  pageSize?: number;
  /** Tamanho do pool de workers (default defaultWorkerCount() = cpus - 1). */
  workers?: number;
  log?: (message: string) => void;
}

/**
 * Posiciona TODAS as estrelas em paralelo (aceites #1-#5): a MESMA
 * orquestracao do serial (mesmos SQLs, mesmas contagens honestas, mesmo
 * INSERT em pipeline_runs, mesmos chunks de gravacao) com o simulador por
 * galaxia trocado pelo conductor. Galaxias rodam concorrentes (cada uma no
 * seu time); o resultado agregado tem exatamente o formato do serial —
 * formatStarsReport do serial serve.
 */
export async function spatializeStarsParallel(
  options: SpatializeStarsParallelOptions,
): Promise<SpatializeStarsResult> {
  const log = options.log ?? (() => {});
  const config = options.config ?? DEFAULT_FORCE_CONFIG;
  const pageSize = options.pageSize ?? SPATIALIZE_STARS_PAGE_SIZE;
  const workerCount = options.workers ?? defaultWorkerCount();
  if (!Number.isInteger(workerCount) || workerCount < 1) {
    throw new RangeError(`workers deve ser inteiro >= 1, recebido: ${workerCount}`);
  }
  if (!Number.isInteger(pageSize) || pageSize < 1) {
    throw new RangeError(`pageSize invalido: ${pageSize}`);
  }
  const startedAt = Date.now();
  const runStartedAt = new Date();

  const client = await options.pool.connect();
  const pool = new ParallelWorkerPool(workerCount, config);
  try {
    await client.query(INSERT_RUN_RUNNING_SQL, [
      SPATIALIZE_STARS_STAGE,
      SPATIALIZE_STARS_TARGET,
      runStartedAt,
    ]);

    // Galaxias posicionadas pelo GU-501 (mesma leitura do serial).
    const galaxiesResult = await client.query<{ id: string; pos_x: number | string; pos_y: number | string; pos_z: number | string; radius: number | string }>(STARS_GALAXIES_SQL);
    const galaxyPoints: GalaxyPoint[] = [];
    const galaxyIndexById = new Map<string, number>();
    const galaxyRecords: GalaxyRecord[] = [];
    for (const row of galaxiesResult.rows) {
      const point = { x: toFiniteNumber(row.pos_x, `pos_x da galaxia ${row.id}`), y: toFiniteNumber(row.pos_y, `pos_y da galaxia ${row.id}`) };
      const radius = toFiniteNumber(row.radius, `radius da galaxia ${row.id}`);
      if (radius < 0) {
        throw new TypeError(`radius negativo na galaxia ${row.id}: ${radius}`);
      }
      galaxyIndexById.set(row.id, galaxyPoints.length);
      galaxyPoints.push(point);
      galaxyRecords.push({ id: row.id, ...point, z: toFiniteNumber(row.pos_z, `pos_z da galaxia ${row.id}`), radius });
    }

    // Denominadores honestos (mesmas queries do serial).
    const totalResult = await client.query<{ total: string }>(STARS_TOTAL_DEVS_SQL);
    const totalDevs = toSafeNonNegativeInteger(totalResult.rows[0]?.total ?? '0', 'total de devs');
    const nullResult = await client.query<{ total: string }>(STARS_NULL_GALAXY_SQL);
    const devsWithoutGalaxy = toSafeNonNegativeInteger(nullResult.rows[0]?.total ?? '0', 'devs sem galaxy_id');

    // Agendamento: contagem por galaxia (1 query) + times por water-filling.
    const countsResult = await client.query<{ galaxy_id: string; total: string }>(PARALLEL_GALAXY_COUNTS_SQL);
    const countsByGalaxy = new Map<string, number>();
    for (const row of countsResult.rows) {
      countsByGalaxy.set(row.galaxy_id, toSafeNonNegativeInteger(row.total, `contagem da galaxia ${row.galaxy_id}`));
    }
    const ordered = [...galaxyRecords].sort(
      (a, b) => (countsByGalaxy.get(b.id) ?? 0) - (countsByGalaxy.get(a.id) ?? 0),
    );
    const teams = planGalaxyTeams(ordered.map((g) => countsByGalaxy.get(g.id) ?? 0), workerCount);
    log(
      `pool: ${workerCount} workers; times por galaxia: ` +
        ordered.map((g, i) => `${g.id}=${teams[i]!}`).join(', '),
    );

    await pool.start();
    log(`workers inicializados (${workerCount})`);

    let positioned = 0;
    let devsWithoutSecondary = 0;
    let devsWithConstellation = 0;
    let devsWithoutConstellation = 0;
    let nonConvergedGalaxies = 0;
    let emptyGalaxyCount = 0;
    let iterationsTotal = 0;
    let meanDisplacementFracSum = 0;

    const pending: Array<Promise<void>> = [];
    for (let i = 0; i < ordered.length; i += 1) {
      const galaxy = ordered[i]!;
      const k = teams[i]!;
      const loaded = await loadGalaxyStars(client, galaxy, galaxyIndexById, pageSize);
      devsWithoutSecondary += loaded.counters.devsWithoutSecondary;
      devsWithConstellation += loaded.counters.devsWithConstellation;
      devsWithoutConstellation += loaded.counters.devsWithoutConstellation;
      if (loaded.devIds.length === 0) {
        emptyGalaxyCount += 1;
        log(`galaxia '${galaxy.id}': 0 devs (vazia) — sem posicoes a gravar`);
        continue;
      }
      pending.push(
        (async () => {
          const result = await simulateGalaxyParallel(loaded, {
            config,
            pool,
            galaxies: galaxyPoints,
            k,
            log,
          });
          const n = loaded.devIds.length;
          if (!result.converged) {
            nonConvergedGalaxies += 1;
          }
          iterationsTotal += result.iterations;
          meanDisplacementFracSum += galaxy.radius > 0 ? result.finalMeanDisplacement / galaxy.radius : 0;

          // Gravacao em chunks (decisao 10 — mesmo contrato do serial).
          for (let offset = 0; offset < n; offset += SPATIALIZE_STARS_UPDATE_CHUNK) {
            const size = Math.min(SPATIALIZE_STARS_UPDATE_CHUNK, n - offset);
            const devChunk: number[] = [];
            const xChunk: number[] = [];
            const yChunk: number[] = [];
            const zChunk: number[] = [];
            for (let star = offset; star < offset + size; star += 1) {
              devChunk.push(loaded.devIds[star]!);
              xChunk.push(result.xy[2 * star]!);
              yChunk.push(result.xy[2 * star + 1]!);
              zChunk.push(result.z[star]!);
            }
            await client.query(UPDATE_STAR_POSITIONS_SQL, [devChunk, xChunk, yChunk, zChunk]);
          }
          positioned += n;
          log(
            `galaxia '${galaxy.id}': ${n} devs posicionados em ${result.iterations} iteracoes ` +
              `(${result.converged ? 'convergiu' : 'TETO de iteracoes'} — ` +
              `${result.workerCount} worker(s) — ` +
              `deslocamento medio final ${(result.finalMeanDisplacement / galaxy.radius * 100).toFixed(2)}% do raio)`,
          );
        })(),
      );
    }

    // Falha em QUALQUER galaxia aborta o run (nunca lixo parcial em silencio).
    for (const task of pending) {
      await task;
    }
    pool.assertHealthy();

    await client.query(INSERT_RUN_DONE_SQL, [
      SPATIALIZE_STARS_STAGE,
      SPATIALIZE_STARS_TARGET,
      positioned,
      runStartedAt,
    ]);

    const devsInUnknownGalaxies = Math.max(0, totalDevs - devsWithoutGalaxy - positioned);
    if (devsInUnknownGalaxies > 0) {
      log(
        `ALERTA: ${devsInUnknownGalaxies} devs com galaxy_id fora da tabela ` +
          `'galaxies' (divergencia com o GU-501) — NAO posicionados, contados no relatorio`,
      );
    }

    log(
      `run concluido: ${positioned} devs em ${galaxyRecords.length} galaxias, ` +
        `${nonConvergedGalaxies} galaxias no teto de iteracoes, ` +
        `${devsWithoutSecondary} sem linguagem secundaria, ` +
        `${devsWithoutConstellation} com membership cortada (${Date.now() - startedAt}ms)`,
    );

    return {
      galaxyCount: galaxyRecords.length,
      emptyGalaxyCount,
      positioned,
      devsWithoutGalaxy,
      devsInUnknownGalaxies,
      devsWithoutSecondary,
      devsWithConstellation,
      devsWithoutConstellation,
      nonConvergedGalaxies,
      iterationsTotal,
      finalMeanDisplacementFrac: galaxyRecords.length > 0 ? meanDisplacementFracSum / galaxyRecords.length : 0,
      elapsedMs: Date.now() - startedAt,
    };
  } finally {
    await pool.terminateAll();
    client.release();
  }
}