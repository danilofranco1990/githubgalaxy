// Testes do quadtree Barnes-Hut — GU-502 (L5-02).
//
// Cobre os 5 aceites: quadtree com theta configuravel (#1), nunca par-a-par
// em producao (#2 — o par-a-par vive SO aqui, como referencia), corretude
// theta=0 vs par-a-par em 1000 estrelas (#4), Float32Array sem objeto por
// estrela (#5) e a sanidade estrutural do algoritmo (buckets, piso de
// distancia, determinismo, degenerados).

import { describe, expect, it } from 'vitest';
import {
  BARNES_HUT_DEFAULT_BUCKET_SIZE,
  BARNES_HUT_MAX_DEPTH,
  computeRepulsion,
  defaultMinDist,
} from './barnes-hut.js';

// ---------------------------------------------------------------------------
// Referencia par-a-par — UNICAMENTE para teste (aceite #2/#4). O modulo de
// producao nunca executa este codigo: ele mora no arquivo de teste.
// ---------------------------------------------------------------------------

/** PRNG deterministico (mulberry32) — testes reproduziveis, sem seed global. */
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

function pairwise(
  positions: Float32Array,
  masses: Float32Array,
  options: { theta?: number; k?: number; minDist?: number } = {},
): Float32Array {
  const n = masses.length;
  // Referencia acumula em Float64 (numero JS) e so arredonda para Float32 na
  // saida — a MESMA disciplina da producao. Acumular dentro de um
  // Float32Array (como no primeiro rascunho) injeta erro de arredondamento
  // por soma e o teste compara as duas implementacoes com padroes de erro
  // diferentes: valores ~1e-4 que sao diferenca de somas ~1e3 canceladas
  // mediam 0.4% de "erro" so por causa do float32 da referencia. Medido.
  const acc = new Float64Array(n * 2);
  const k = options.k ?? 1;
  const minDist = options.minDist ?? defaultMinDist(positions);
  const minDist2 = minDist * minDist;
  for (let i = 0; i < n; i++) {
    for (let j = i + 1; j < n; j++) {
      const dx = positions[2 * i]! - positions[2 * j]!;
      const dy = positions[2 * i + 1]! - positions[2 * j + 1]!;
      let d2 = dx * dx + dy * dy;
      if (d2 < minDist2) d2 = minDist2;
      const d = Math.sqrt(d2);
      const f = (k * masses[i]! * masses[j]!) / d2;
      const fx = (f * dx) / d;
      const fy = (f * dy) / d;
      acc[2 * i] = acc[2 * i]! + fx;
      acc[2 * i + 1] = acc[2 * i + 1]! + fy;
      acc[2 * j] = acc[2 * j]! - fx;
      acc[2 * j + 1] = acc[2 * j + 1]! - fy;
    }
  }
  return Float32Array.from(acc);
}

function randomUniverse(
  n: number,
  seed: number,
  extent = 1000,
): { positions: Float32Array; masses: Float32Array } {
  const rng = mulberry32(seed);
  const positions = new Float32Array(n * 2);
  const masses = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    positions[2 * i] = rng() * extent;
    positions[2 * i + 1] = rng() * extent;
    masses[i] = 1 + Math.floor(rng() * 100);
  }
  return { positions, masses };
}

/**
 * Erro relativo com piso ABSOLUTO proporcional a maior magnitude do array
 * esperado: componentes ~0 que sao residual de somas canceladas (~1e-11 em
 * valores ~1e4) nao podem inflar o erro relativo com piso de 1e-12 fixo
 * (medido: residual de 2e-12 vs 0 mediava erro relativo ~2.0). Piso =
 * 1e-6 * maxAbs: sob o piso, vale o erro absoluto; acima, o relativo.
 */
function maxRelError(actual: Float32Array, expected: Float32Array): number {
  let maxAbs = 0;
  for (let i = 0; i < expected.length; i++) {
    const a = Math.abs(expected[i]!);
    if (a > maxAbs) maxAbs = a;
  }
  const floor = 1e-6 * Math.max(maxAbs, 1e-12);
  let worst = 0;
  for (let i = 0; i < actual.length; i++) {
    const scale = Math.max(Math.abs(actual[i]!), Math.abs(expected[i]!), floor);
    const err = Math.abs(actual[i]! - expected[i]!) / scale;
    if (err > worst) worst = err;
  }
  return worst;
}

describe('computeRepulsion — fronteira', () => {
  it('n=0 devolve Float32Array vazio (nunca NaN/Infinity)', () => {
    const forces = computeRepulsion(new Float32Array(0), new Float32Array(0));
    expect(forces).toBeInstanceOf(Float32Array);
    expect(forces.length).toBe(0);
  });

  it('n=1 devolve forca zero (sem par com quem interagir)', () => {
    const forces = computeRepulsion(new Float32Array([5, 5]), new Float32Array([10]));
    expect(forces).toEqual(new Float32Array([0, 0]));
  });

  it('lengths inconsistentes lancam', () => {
    expect(() => computeRepulsion(new Float32Array(3), new Float32Array(2))).toThrow();
    expect(() => computeRepulsion(new Float32Array(4), new Float32Array(3))).toThrow();
  });

  it('NaN/Infinity em posicao lancam (fronteira honesta, nunca lixo em silencio)', () => {
    expect(() =>
      computeRepulsion(new Float32Array([NaN, 0, 1, 1]), new Float32Array([1, 1])),
    ).toThrow(/nao-finita/);
    expect(() =>
      computeRepulsion(new Float32Array([Infinity, 0, 1, 1]), new Float32Array([1, 1])),
    ).toThrow(/nao-finita/);
  });

  it('massa negativa ou nao-finita lancam', () => {
    expect(() =>
      computeRepulsion(new Float32Array([0, 0, 1, 1]), new Float32Array([-1, 1])),
    ).toThrow(/massa invalida/);
    expect(() =>
      computeRepulsion(new Float32Array([0, 0, 1, 1]), new Float32Array([NaN, 1])),
    ).toThrow(/massa invalida/);
  });

  it('entrada e saida sao Float32Array (aceite #5)', () => {
    const { positions, masses } = randomUniverse(50, 1);
    const forces = computeRepulsion(positions, masses);
    expect(forces).toBeInstanceOf(Float32Array);
    expect(forces.length).toBe(50 * 2);
  });
});

describe('computeRepulsion — corretude theta=0 vs par-a-par (aceite #4)', () => {
  it('1000 estrelas: theta=0 bate com a referencia dentro de 1e-4', () => {
    const { positions, masses } = randomUniverse(1000, 42);
    const actual = computeRepulsion(positions, masses, { theta: 0 });
    const expected = pairwise(positions, masses);
    const error = maxRelError(actual, expected);
    expect(error).toBeLessThan(1e-4);
  });

  it('theta=0 nunca aproxima: 3 clusters densos seguem exatos', () => {
    const rng = mulberry32(7);
    const positions = new Float32Array(300 * 2);
    const masses = new Float32Array(300);
    for (let c = 0; c < 3; c++) {
      const cx = 5000 + c * 500;
      const cy = 2500 + c * 400;
      for (let i = 0; i < 100; i++) {
        const idx = c * 100 + i;
        positions[2 * idx] = cx + rng() * 3;
        positions[2 * idx + 1] = cy + rng() * 3;
        masses[idx] = 10 + rng() * 90;
      }
    }
    const actual = computeRepulsion(positions, masses, { theta: 0 });
    const expected = pairwise(positions, masses);
    expect(maxRelError(actual, expected)).toBeLessThan(1e-4);
  });

  it('bucketSize 1 e 64 produzem o MESMO resultado com theta=0', () => {
    const { positions, masses } = randomUniverse(200, 99);
    const a = computeRepulsion(positions, masses, { theta: 0, bucketSize: 1 });
    const b = computeRepulsion(positions, masses, { theta: 0, bucketSize: 64 });
    expect(maxRelError(a, b)).toBeLessThan(1e-6);
  });
});

describe('computeRepulsion — fisica do modelo', () => {
  it('conservacao: dois corpos recebem forcas opostas de mesma magnitude', () => {
    const positions = new Float32Array([0, 0, 10, 0]);
    const masses = new Float32Array([3, 7]);
    const forces = computeRepulsion(positions, masses, { theta: 0 });
    expect(forces[0]!).toBeCloseTo(-forces[2]!, 4);
    expect(forces[1]!).toBeCloseTo(0, 4);
    expect(forces[3]!).toBeCloseTo(0, 4);
    expect(Math.abs(forces[0]!)).toBeCloseTo((3 * 7) / 100, 4);
  });

  it('massa maior do par -> forca maior (F ~ m_i * m_j)', () => {
    const base = new Float32Array([0, 0, 10, 0]);
    const fLight = computeRepulsion(base, new Float32Array([1, 1]), { theta: 0 });
    const fHeavy = computeRepulsion(base, new Float32Array([1, 10]), { theta: 0 });
    expect(Math.abs(fHeavy[0]!)).toBeCloseTo(10 * Math.abs(fLight[0]!), 4);
    expect(Math.abs(fHeavy[2]!)).toBeCloseTo(10 * Math.abs(fLight[2]!), 4);
  });

  it('k configuravel escala a forca linearmente (theta default nao interfere)', () => {
    const positions = new Float32Array([0, 0, 10, 0]);
    const masses = new Float32Array([2, 2]);
    const k1 = computeRepulsion(positions, masses, { k: 1 });
    const k3 = computeRepulsion(positions, masses, { k: 3 });
    expect(k3[0]!).toBeCloseTo(3 * k1[0]!, 4);
    expect(k3[2]!).toBeCloseTo(3 * k1[2]!, 4);
  });

  it('estrelas na MESMA posicao: forca finita zero (sem NaN/Infinity)', () => {
    const positions = new Float32Array([5, 5, 5, 5]);
    const masses = new Float32Array([1, 1]);
    const forces = computeRepulsion(positions, masses);
    for (const f of forces) {
      expect(Number.isFinite(f)).toBe(true);
    }
    expect(forces).toEqual(new Float32Array([0, 0, 0, 0]));
  });

  it('massa zero e inerte: nao empurra nem e empurrada', () => {
    const positions = new Float32Array([0, 0, 10, 0]);
    const masses = new Float32Array([0, 5]);
    const forces = computeRepulsion(positions, masses, { theta: 0 });
    expect(forces[0]).toBe(0);
    expect(forces[1]).toBe(0);
    expect(forces[2]).toBe(0);
    expect(forces[3]).toBe(0);
  });

  it('simetria da repulsao: |F_i| == |F_j| para um par isolado (theta=0)', () => {
    const positions = new Float32Array([0, 0, 7, 4]);
    const masses = new Float32Array([4, 9]);
    const forces = computeRepulsion(positions, masses, { theta: 0 });
    const mi = Math.hypot(forces[0]!, forces[1]!);
    const mj = Math.hypot(forces[2]!, forces[3]!);
    expect(mi).toBeCloseTo(mj, 4);
  });
});

describe('computeRepulsion — determinismo e estabilidade', () => {
  it('mesma entrada -> mesmas forcas bit a bit (duas execucoes)', () => {
    const { positions, masses } = randomUniverse(500, 1234);
    const a = computeRepulsion(positions, masses);
    const b = computeRepulsion(positions, masses);
    expect(a).toEqual(b);
  });

  it('ordem das estrelas no buffer NAO muda as forcas (theta=0, ordem do input e da arvore)', () => {
    const rng = mulberry32(5);
    const n = 100;
    const positions = new Float32Array(n * 2);
    const masses = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      positions[2 * i] = rng() * 100;
      positions[2 * i + 1] = rng() * 100;
      masses[i] = 1 + rng() * 10;
    }
    const a = computeRepulsion(positions, masses, { theta: 0 });
    const reversedPos = new Float32Array(n * 2);
    const reversedMasses = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      reversedPos[2 * i] = positions[2 * (n - 1 - i)]!;
      reversedPos[2 * i + 1] = positions[2 * (n - 1 - i) + 1]!;
      reversedMasses[i] = masses[n - 1 - i]!;
    }
    const b = computeRepulsion(reversedPos, reversedMasses, { theta: 0 });
    const expected = pairwise(positions, masses);
    expect(maxRelError(a, expected)).toBeLessThan(1e-4);
    // b vive no espaco do buffer REVERSO: b[i] e a forc,a da estrela original
    // n-1-i. Comparar b[i] com expected[i] misturaria estrelas diferentes.
    const expectedRev = new Float32Array(n * 2);
    for (let i = 0; i < n; i++) {
      expectedRev[2 * i] = expected[2 * (n - 1 - i)]!;
      expectedRev[2 * i + 1] = expected[2 * (n - 1 - i) + 1]!;
    }
    expect(maxRelError(b, expectedRev)).toBeLessThan(1e-4);
  });
});

describe('computeRepulsion — aproximacao (theta > 0)', () => {
  it('theta default 0.5 aproxima dentro de tolerancia ampla em distribuicao suave', () => {
    const { positions, masses } = randomUniverse(2000, 3, 10_000);
    const exact = computeRepulsion(positions, masses, { theta: 0 });
    const approx = computeRepulsion(positions, masses);
    let denom = 0;
    let num = 0;
    for (let i = 0; i < exact.length; i++) {
      num += Math.abs(exact[i]! - approx[i]!);
      denom += Math.abs(exact[i]!);
    }
    const error = num / Math.max(denom, 1e-12);
    expect(Number.isFinite(error)).toBe(true);
    expect(error).toBeLessThan(0.5);
  });

  it('theta=0.9 e mais grosseiro que theta=0.3 no MESMO universo', () => {
    const { positions, masses } = randomUniverse(1500, 11, 5000);
    const exact = computeRepulsion(positions, masses, { theta: 0 });
    const coarse = computeRepulsion(positions, masses, { theta: 0.9 });
    const fine = computeRepulsion(positions, masses, { theta: 0.3 });
    const errorCoarse = maxRelError(coarse, exact);
    const errorFine = maxRelError(fine, exact);
    expect(errorFine).toBeLessThan(errorCoarse);
  });
});

describe('computeRepulsion — estrutural (aceites #1, #2, #5)', () => {
  it('aceita theta, k, minDist e bucketSize configuraveis sem quebrar', () => {
    const { positions, masses } = randomUniverse(300, 21);
    const forces = computeRepulsion(positions, masses, {
      theta: 0.2,
      k: 2.5,
      minDist: 0.01,
      bucketSize: 16,
    });
    expect(forces).toBeInstanceOf(Float32Array);
    for (const f of forces) expect(Number.isFinite(f)).toBe(true);
  });

  it('minDist explicitamente maior suaviza estrelas muito proximas', () => {
    const positions = new Float32Array([0, 0, 0.00001, 0]);
    const masses = new Float32Array([1, 1]);
    const tiny = computeRepulsion(positions, masses, { theta: 0 });
    const big = computeRepulsion(positions, masses, { theta: 0, minDist: 10 });
    expect(Math.abs(tiny[0]!)).toBeGreaterThan(Math.abs(big[0]!));
  });

  it('defaultMinDist escala com o lado da distribuicao (relativo, nao absoluto)', () => {
    const small = defaultMinDist(new Float32Array([0, 0, 100, 0]));
    const big = defaultMinDist(new Float32Array([0, 0, 100_000, 0]));
    expect(small).toBeCloseTo(big / 1000, 3);
  });

  it('universo de 10 mil estrelas com todos em cluster comprime em profundidade bounded', () => {
    const positions = new Float32Array(10_000 * 2);
    const masses = new Float32Array(10_000);
    for (let i = 0; i < 10_000; i++) {
      positions[2 * i] = 1000 + (i % 7) * 0.5;
      positions[2 * i + 1] = 1000 + (i % 5) * 0.5;
      masses[i] = 1;
    }
    const forces = computeRepulsion(positions, masses);
    for (const f of forces) expect(Number.isFinite(f)).toBe(true);
  });

  it('constantes de default estao documentadas (BARNES_HUT_DEFAULT_*)', () => {
    expect(BARNES_HUT_DEFAULT_BUCKET_SIZE).toBeGreaterThan(0);
    expect(BARNES_HUT_MAX_DEPTH).toBeGreaterThan(0);
  });
});
