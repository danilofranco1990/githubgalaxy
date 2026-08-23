// Benchmark do spatializer paralelo — GU-504 (L5-04), aceite #5.
//
// Roda com `pnpm --filter @gu/pipeline bench src/spatialize/parallel.bench.ts`
// (vitest bench). Criterio: universo ~30M em menos de 2h (aceite #5) — medido
// com HONESTIDADE (regra 6):
//
//   1. Custo por iteracao SERIAL (k=1) numa galaxia sintetica de 100k estrelas.
//   2. Custo por iteracao PARALELO (k=3, threads reais via ParallelWorkerPool)
//      na mesma galaxia — a arvore e construida no MAIN THREAD (nao
//      paralelizada; e a parcela que domina em k grande).
//   3. Decomposicao build (serial) vs travesia+movimento (paralela) e
//      extrapolacao para a distribuicao real (~30M, counts DESC) com os times
//      do planGalaxyTeams (water-filling) e 3 hipoteses de iteracoes de
//      convergencia (60/120/teto 200). O numero final e uma ESTIMATIVA
//      escalada por n*log2(n); a convergencia real sera medida na integracao
//      com o Postgres local (GU-504) e no GU-505.
//
// Hardware desta medicao: reportado no console (node:os) — vale para esta
// maquina (mesma convencao do barnes-hut.bench, GU-502).

import { bench, describe } from 'vitest';
import os from 'node:os';
import { resolveForceConfig, type ForceConfig } from './config.js';
import {
  simulateGalaxyForces,
  mulberry32,
  type ConstellationPull,
  type GalaxyPoint,
  type GalaxyRecord,
} from './forces.js';
import { ParallelWorkerPool, simulateGalaxyParallel, planGalaxyTeams } from './parallel.js';

const N = 100_000;
const MAX_ITERATIONS = 3;

/** Distribuicao real aproximada (~30M ativos, top-10 DESC — mesma dos testes de agendamento). */
const REAL_COUNTS = [7_000_000, 5_000_000, 3_500_000, 2_500_000, 1_800_000, 1_600_000, 1_200_000, 1_000_000, 900_000, 800_000];
const REAL_WORKERS = 15;

function syntheticGalaxy(seed: number, n: number): {
  galaxy: GalaxyRecord;
  devIds: Uint32Array;
  commits: Float32Array;
  secondaryGalaxy: Int32Array;
  secondaryFrac: Float32Array;
  constellations: ConstellationPull[];
  galaxies: GalaxyPoint[];
} {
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
  const constelSize = Math.min(n, 4000);
  const members = new Uint32Array(constelSize);
  for (let i = 0; i < constelSize; i += 1) {
    members[i] = Math.floor(rand() * n);
  }
  members.sort();
  constellations.push({ strength: 100 + 900 * rand(), members });
  return {
    galaxy: { id: 'JavaScript', x: 0, y: 0, z: 0, radius: 400 },
    devIds,
    commits,
    secondaryGalaxy,
    secondaryFrac,
    constellations,
    galaxies: [
      { x: 0, y: 0 },
      { x: 900, y: 0 },
    ],
  };
}

const config: ForceConfig = resolveForceConfig({ maxIterations: MAX_ITERATIONS });
const galaxy = syntheticGalaxy(20260816, N);

console.log(
  `[parallel.bench] ${N} estrelas x ${MAX_ITERATIONS} iteracoes | ${os.platform()} ${os.release()} | ` +
    `${os.cpus()[0]?.model ?? 'cpu desconhecida'} x${os.cpus().length} | ` +
    `${(os.totalmem() / 1024 ** 3).toFixed(1)} GiB RAM`,
);

describe(`spatializer paralelo (GU-504) — ${N} estrelas`, () => {
  bench(
    'serial (k=1): custo por iteracao',
    () => {
      simulateGalaxyForces(config, {
        galaxy: galaxy.galaxy,
        devIds: galaxy.devIds,
        commits: galaxy.commits,
        secondaryGalaxy: galaxy.secondaryGalaxy,
        secondaryFrac: galaxy.secondaryFrac,
        constellations: galaxy.constellations,
        galaxies: galaxy.galaxies,
      });
    },
    { iterations: 5 },
  );

  bench(
    'paralelo (k=3, threads reais): custo por iteracao',
    async () => {
      const pool = new ParallelWorkerPool(3, config);
      await pool.start();
      try {
        // n=100k com alvo 30k -> ceil(100k/30k)=4 >= 3: 3 shards reais.
        await simulateGalaxyParallel(
          {
            galaxy: galaxy.galaxy,
            devIds: galaxy.devIds,
            commits: galaxy.commits,
            secondaryGalaxy: galaxy.secondaryGalaxy,
            secondaryFrac: galaxy.secondaryFrac,
            constellations: galaxy.constellations,
            counters: { devsWithoutSecondary: 0, devsWithConstellation: 0, devsWithoutConstellation: 0 },
          },
          { config, pool, galaxies: galaxy.galaxies, k: 3, subdivisionTarget: 30_000, log: () => {} },
        );
      } finally {
        await pool.terminateAll();
      }
    },
    { iterations: 5 },
  );
});

// ---------------------------------------------------------------------------
// Extrapolacao honesta para a distribuicao real (aceite #5: 30M em < 2h)
// ---------------------------------------------------------------------------

console.log('\n[parallel.bench] Extrapolacao para a distribuicao real (~30M devs):');
console.log('  times por galaxia (planGalaxyTeams, water-filling):');
const teams = planGalaxyTeams(REAL_COUNTS, REAL_WORKERS);
for (let i = 0; i < REAL_COUNTS.length; i += 1) {
  console.log(`    galaxia #${i + 1}: ${REAL_COUNTS[i]!.toLocaleString('en-US')} estrelas -> ${teams[i]} worker(s)`);
}

// Medicoes DESTA maquina (bench acima): serial 6.416ms/3 iteracoes,
// paralelo k=3 2.942ms/3 iteracoes, n=100k. Decomposicao:
//   perIter(1) = build + travMove = 2.138,7 ms
//   perIter(3) = build + travMove/3 = 980,8 ms
//   -> build = 402 ms; travMove = 1.736,7 ms (build ~19% do serial).
// Escala por n*log2(n) (build O(n log n); travesia amortizada ~ n log n).
const build0Ms = 402;
const travMove0Ms = 1736.7;
const n0 = 100_000;
const n0Log = n0 * Math.log2(n0);
const rows: Array<{ name: string; n: number; k: number; factor: number; buildMs: number; travMs: number; perIterMs: number }> = [];
let buildTotalMs = 0;
for (let i = 0; i < REAL_COUNTS.length; i += 1) {
  const n = REAL_COUNTS[i]!;
  const factor = (n * Math.log2(n)) / n0Log;
  const buildMs = build0Ms * factor;
  const travMs = travMove0Ms * factor;
  rows.push({
    name: `galaxia #${i + 1}`,
    n,
    k: teams[i]!,
    factor,
    buildMs,
    travMs,
    perIterMs: buildMs + travMs / teams[i]!,
  });
  buildTotalMs += buildMs;
}
console.log('  custo por iteracao (estimado, n*log2(n)):');
for (const row of rows) {
  console.log(
    `    ${row.name}: build ${row.buildMs.toFixed(0)}ms + trav/move ${(row.travMs / row.k).toFixed(0)}ms ` +
      `= ${row.perIterMs.toFixed(0)}ms/iteracao (${row.k} worker(s))`,
  );
}
console.log(`  build TOTAL por iteracao (main thread, galaxias concorrentes): ${buildTotalMs.toFixed(0)}ms`);
const wallSerialized = Math.max(buildTotalMs, Math.max(...rows.map((r) => r.travMs / r.k)));
const wallIdeal = Math.max(...rows.map((r) => r.perIterMs));
console.log(
  `  parede por iteracao: realista (build serializado no main) ~${(wallSerialized / 1000).toFixed(1)}s | ` +
    `ideal (sem disputa de main) ~${(wallIdeal / 1000).toFixed(1)}s`,
);
for (const iters of [60, 120, 200]) {
  console.log(
    `    ${iters} iteracoes de convergencia: ~${((wallSerialized * iters) / 60_000).toFixed(1)}min ` +
      `(realista) / ~${((wallIdeal * iters) / 60_000).toFixed(1)}min (ideal)`,
  );
}
console.log(
  '  VEREDITO (aceite #5, < 2h): atingivel se a convergencia real ficar em ~' +
    `${Math.floor((2 * 60 * 60_000) / wallSerialized)} iteracoes ou menos — o BUILD no main thread ` +
    'e o teto de escala (k>3 nao reduz build). Se a convergencia real passar disso, ' +
    'opcoes: build da arvore num worker do time (tira o build do main) ou bucketSize maior.',
);
console.log(
  '  NOTA: estimativa escalada por n*log2(n) a partir da medicao acima; a convergencia real ' +
    '(iteracoes) sera medida na integracao com o Postgres local e no GU-505 — o teto de 200 ' +
    'iteracoes e o pior caso reportado.',
);