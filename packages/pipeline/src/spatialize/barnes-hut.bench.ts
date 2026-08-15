// Benchmark do quadtree Barnes-Hut — GU-502 (L5-02), aceite #3.
//
// Roda com `pnpm --filter @gu/pipeline bench src/spatialize/barnes-hut.bench.ts`
// (vitest bench). Criterio: 1M estrelas em menos de 60s por iteracao.
//
// Cenario: distribuicao pseudo-aleatoria deterministica (mulberry32, seed fixa)
// em [0, 1e5]^2 com massas em lei de potencia (1 + rng^2 * 1000) — mais
// realista que uniforme puro: poucas estrelas pesadas, cauda leve.
//
// Hardware desta medicao (2026-08-14): reportado no console pelo arquivo via
// node:os — o numero no summary.md vale para esta maquina (Windows 11,
// host com Docker no D:, suite cheia crashando por memoria do host em outras
// tasks — ver evidencias GU-406).

import { bench, describe } from 'vitest';
import os from 'node:os';
import { computeRepulsion } from './barnes-hut.js';

/** PRNG deterministico (mulberry32) — o cenario e reproduzivel entre builds. */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const N = 1_000_000;

function generateUniverse(n: number): { positions: Float32Array; masses: Float32Array } {
  const rng = mulberry32(0x47554e32);
  const positions = new Float32Array(n * 2);
  const masses = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    positions[2 * i] = rng() * 100_000;
    positions[2 * i + 1] = rng() * 100_000;
    const r = rng();
    masses[i] = 1 + r * r * 1000;
  }
  return { positions, masses };
}

console.log(
  `[barnes-hut.bench] ${N} estrelas | ${os.platform()} ${os.release()} | ` +
    `${os.cpus()[0]?.model ?? 'cpu desconhecida'} x${os.cpus().length} | ` +
    `${(os.totalmem() / 1024 ** 3).toFixed(1)} GiB RAM`,
);

describe(`barnes-hut ${N} estrelas`, () => {
  const { positions, masses } = generateUniverse(N);

  bench('repulsao 1M estrelas, theta=0.5 (default)', () => {
    computeRepulsion(positions, masses);
  });
});
