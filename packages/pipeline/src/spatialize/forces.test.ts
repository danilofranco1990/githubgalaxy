// Testes da simulacao de forcas das estrelas — GU-503 (L5-03).
//
// Parte 1 — unit (sem rede): config (aceite #3 — constantes ajustaveis sem
//   recompilar, validacao na fronteira), Perlin deterministico (aceite #4),
//   massa 1 + raio visual (classe V nunca inerte), clamp da deriva poliglota
//   (SDD: max 15% da distancia galactica), angulo dourado + ruido (aceite #2),
//   raio inicial por rank de commits (aceite #1), as 5 forcas isoladas
//   (aceite #1), convergencia com teto (aceite #5), determinismo bit a bit
//   (aceite #4), estabilidade entre builds (aceite #6), z sutil (aceite #7).
// Parte 2 — SQL: forma das constantes (keyset streaming, unnest) e prova de
//   que NENHUM limiar de forca vaza para o SQL — regra inviolavel #2.
// Parte 3 — fluxo com fakes: keyset paginado (backpressure), contagens
//   honestas (regra 6), membership cortada e mismatch (decisao 5), galaxia
//   vazia e galaxia desconhecida, idempotencia, pipeline_runs e relatorio.
// Parte 4 — CLI com deps injetaveis: parse dos flags (precedencia
//   CLI > env > defaults, aceite #3) e o caminho inteiro.
// Parte 5 — integracao real PG (skipIf probe, banco universe_test_stars):
//   migrations aplicam, estrelas posicionadas batem com o simulador puro e o
//   re-run e idempotente (aceites #4 e #6).

import type { Pool, PoolClient } from 'pg';
import { describe, expect, it, beforeAll, afterAll } from 'vitest';
import { parseSpatializeStarsArgs, runSpatializeStars } from '../cli.js';
import {
  DEFAULT_FORCE_CONFIG,
  FORCE_DEFAULT_SEED,
  forceConfigFromEnv,
  resolveForceConfig,
  validateForceConfig,
  type ForceConfig,
  type ForceConfigPatch,
} from './config.js';
import {
  GOLDEN_ANGLE_DEG,
  GOLDEN_ANGLE_RAD,
  INSERT_RUN_DONE_SQL,
  INSERT_RUN_RUNNING_SQL,
  SPATIALIZE_STARS_PAGE_SIZE,
  SPATIALIZE_STARS_UPDATE_CHUNK,
  STARS_GALAXIES_SQL,
  STARS_MEMBERSHIPS_SQL,
  STARS_NULL_GALAXY_SQL,
  STARS_PAGE_SQL,
  STARS_TOTAL_DEVS_SQL,
  UPDATE_STAR_POSITIONS_SQL,
  clampDrift,
  createPerlin2D,
  devNoisePoint,
  formatStarsReport,
  initialStarPositions,
  mulberry32,
  simulateGalaxyForces,
  spatializeStars,
  starMass,
  type ConstellationPull,
  type GalaxyForcesInput,
} from './forces.js';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const GALAXY = { x: 0, y: 0, z: 0, radius: 100 };
/** Duas galaxias: a primaria na origem, uma secundaria em (1000, 0). */
const GALAXY_POINTS = [
  { x: 0, y: 0 },
  { x: 1000, y: 0 },
];

/** Config quieta: todas as forcas desligadas, UMA iteracao (isola cada forca). */
function quietConfig(over: ForceConfigPatch = {}): ForceConfig {
  return resolveForceConfig({
    k1: 0,
    k2: 0,
    k3: 0,
    k4: 0,
    k5: 0,
    maxIterations: 1,
    ...over,
  });
}

/** Input minimo de uma galaxia com n estrelas de commits deterministicos. */
function galaxyInput(
  count: number,
  over: Partial<GalaxyForcesInput> = {},
  commits: (i: number) => number = (i) => 1 + ((i * 7919) % 50000),
): GalaxyForcesInput {
  const devIds = new Uint32Array(count);
  const commitValues = new Float32Array(count);
  for (let i = 0; i < count; i += 1) {
    devIds[i] = 1000 + i;
    commitValues[i] = commits(i);
  }
  return {
    galaxy: GALAXY,
    devIds,
    commits: commitValues,
    secondaryGalaxy: new Int32Array(count).fill(-1),
    secondaryFrac: new Float32Array(count),
    constellations: [],
    galaxies: GALAXY_POINTS,
    ...over,
  };
}

/** Distancia euclidiana 2D entre dois pontos interleaved. */
function dist2(xy: Float32Array, a: number, b: number): number {
  const dx = xy[2 * a]! - xy[2 * b]!;
  const dy = xy[2 * a + 1]! - xy[2 * b + 1]!;
  return Math.hypot(dx, dy);
}

/** Diferenca angular circular (menor arco) entre a e b em radianos. */
function circularDiff(a: number, b: number): number {
  const d = Math.abs(a - b) % (2 * Math.PI);
  return Math.min(d, 2 * Math.PI - d);
}

/** Assere igualdade bit a bit (aceite #4) — Object.is pega -0 vs 0. */
function expectBitwise<T extends Float32Array>(actual: T, expected: T): void {
  expect(actual.length).toBe(expected.length);
  for (let i = 0; i < actual.length; i += 1) {
    expect(Object.is(actual[i], expected[i]), `elemento ${i}`).toBe(true);
  }
}

// ---------------------------------------------------------------------------
// Parte 1 — config (aceite #3): constantes ajustaveis sem recompilar
// ---------------------------------------------------------------------------

describe('ForceConfig — defaults, env e validacao (aceite #3, regra #2)', () => {
  it('defaults estaveis da calibracao (contrato do backfill)', () => {
    expect(DEFAULT_FORCE_CONFIG.k1).toBe(1.0);
    expect(DEFAULT_FORCE_CONFIG.k2).toBe(0.04);
    expect(DEFAULT_FORCE_CONFIG.k3).toBe(0.02);
    expect(DEFAULT_FORCE_CONFIG.k4).toBe(3.0);
    expect(DEFAULT_FORCE_CONFIG.k5).toBe(0.1);
    // SDD Secao 5: "deriva poliglota — sutil, max. 15% da distancia galactica".
    expect(DEFAULT_FORCE_CONFIG.driftMaxFrac).toBe(0.15);
    expect(DEFAULT_FORCE_CONFIG.seed).toBe(FORCE_DEFAULT_SEED);
    expect(DEFAULT_FORCE_CONFIG.maxIterations).toBe(150);
    expect(DEFAULT_FORCE_CONFIG.convergenceFrac).toBe(0.01);
    expect(DEFAULT_FORCE_CONFIG.bhTheta).toBe(0.5);
    expect(DEFAULT_FORCE_CONFIG.bhBucketSize).toBe(64);
  });

  it('resolveForceConfig: patch parcial sobre defaults, sem alterar o resto', () => {
    const config = resolveForceConfig({ k1: 2.5 });
    expect(config.k1).toBe(2.5);
    expect(config.k2).toBe(DEFAULT_FORCE_CONFIG.k2);
    expect(config.maxIterations).toBe(DEFAULT_FORCE_CONFIG.maxIterations);
  });

  it('resolveForceConfig: patch invalido LANÇA (calibracao corrompida nunca entra em silencio)', () => {
    expect(() => resolveForceConfig({ k1: -1 })).toThrow(RangeError);
    expect(() => resolveForceConfig({ k1: Number.NaN })).toThrow(RangeError);
    expect(() => resolveForceConfig({ k2: Number.POSITIVE_INFINITY })).toThrow(RangeError);
    expect(() => resolveForceConfig({ maxIterations: 0 })).toThrow(RangeError);
    expect(() => resolveForceConfig({ maxIterations: 1.5 })).toThrow(RangeError);
    expect(() => resolveForceConfig({ convergenceFrac: 0 })).toThrow(RangeError);
    expect(() => resolveForceConfig({ convergenceFrac: 0.6 })).toThrow(RangeError);
    expect(() => resolveForceConfig({ stepFrac: 0 })).toThrow(RangeError);
    expect(() => resolveForceConfig({ forceRef: 0 })).toThrow(RangeError);
    expect(() => resolveForceConfig({ minCooling: 0 })).toThrow(RangeError);
    expect(() => resolveForceConfig({ bhTheta: -0.1 })).toThrow(RangeError);
    expect(() => resolveForceConfig({ bhBucketSize: 0 })).toThrow(RangeError);
    expect(() => resolveForceConfig({ initialRadiusCommitFrac: 1.1 })).toThrow(RangeError);
    expect(() => resolveForceConfig({ driftMaxFrac: -0.1 })).toThrow(RangeError);
    expect(() => resolveForceConfig({ seed: -1 })).toThrow(RangeError);
    expect(() => resolveForceConfig({ seed: 0x1_0000_0000 })).toThrow(RangeError);
  });

  it('validateForceConfig aceita o default completo e rejeita qualquer campo fora da faixa', () => {
    expect(() => validateForceConfig(DEFAULT_FORCE_CONFIG)).not.toThrow();
    const bad: ForceConfigPatch = { zInitFrac: -0.01 };
    expect(() => resolveForceConfig(bad)).toThrow(RangeError);
    const badZ: ForceConfigPatch = { zRestoreK: 2 };
    expect(() => resolveForceConfig(badZ)).toThrow(RangeError);
  });

  it('forceConfigFromEnv: env ausente = defaults; env valido aplica; env invalido LANÇA', () => {
    expect(forceConfigFromEnv({})).toEqual(DEFAULT_FORCE_CONFIG);
    expect(forceConfigFromEnv({ GU_FORCE_K1: '2.5' }).k1).toBe(2.5);
    expect(forceConfigFromEnv({ GU_FORCE_MAX_ITERATIONS: '42' }).maxIterations).toBe(42);
    expect(() => forceConfigFromEnv({ GU_FORCE_K1: 'abc' })).toThrow(RangeError);
    expect(() => forceConfigFromEnv({ GU_FORCE_SEED: '-1' })).toThrow(RangeError);
    expect(() => forceConfigFromEnv({ GU_FORCE_K2: 'NaN' })).toThrow(RangeError);
  });
});

// ---------------------------------------------------------------------------
// Parte 1 — PRNG e Perlin deterministicos (aceite #4)
// ---------------------------------------------------------------------------

describe('mulberry32 / createPerlin2D / devNoisePoint — determinismo (aceite #4)', () => {
  it('mulberry32: deterministico e em [0, 1)', () => {
    const a = mulberry32(42);
    const b = mulberry32(42);
    for (let i = 0; i < 100; i += 1) {
      const va = a();
      const vb = b();
      expect(va).toBe(vb);
      expect(va).toBeGreaterThanOrEqual(0);
      expect(va).toBeLessThan(1);
    }
  });

  it('createPerlin2D: mesma seed -> mesmo campo bit a bit; range em [-1, 1]; sem NaN', () => {
    const noiseA = createPerlin2D(7);
    const noiseB = createPerlin2D(7);
    const noiseC = createPerlin2D(8);
    for (let x = -4; x <= 4; x += 1) {
      for (let y = -4; y <= 4; y += 1) {
        const va = noiseA(x * 0.37, y * 0.91);
        expect(Object.is(va, noiseB(x * 0.37, y * 0.91))).toBe(true);
        expect(Number.isFinite(va)).toBe(true);
        expect(va).toBeGreaterThanOrEqual(-1);
        expect(va).toBeLessThanOrEqual(1);
      }
    }
    // Seeds diferentes produzem campos diferentes em pelo menos um ponto.
    let differs = false;
    for (let i = 0; i < 50 && !differs; i += 1) {
      const p = i * 1.618;
      differs = noiseA(p, p / 3) !== noiseC(p, p / 3);
    }
    expect(differs).toBe(true);
  });

  it('devNoisePoint: deterministico, dependente do salt, dentro do dominio', () => {
    const p1 = devNoisePoint(12345, 'a');
    const p2 = devNoisePoint(12345, 'a');
    expect(p1).toEqual(p2);
    expect(p1[0]).toBeGreaterThanOrEqual(0);
    expect(p1[0]).toBeLessThan(16);
    expect(p1[1]).toBeGreaterThanOrEqual(0);
    expect(p1[1]).toBeLessThan(16);
    // Salt diferente -> ponto decorrelacionado (nunca o mesmo campo).
    const pz = devNoisePoint(12345, 'z');
    expect(pz).not.toEqual(p1);
    // Dev diferente -> ponto diferente.
    const other = devNoisePoint(54321, 'a');
    expect(other).not.toEqual(p1);
  });
});

// ---------------------------------------------------------------------------
// Parte 1 — massa e colocacao inicial (aceites #1 e #2)
// ---------------------------------------------------------------------------

describe('starMass — classe V nunca inerte (decisao 4)', () => {
  it('massa = 1 + raio visual (sqrt de commits, fonte unica do schema)', () => {
    expect(starMass(0)).toBe(1); // 0 commits: raio 0, mais 1 — NUNCA inerte.
    expect(starMass(100)).toBe(1 + 10);
    expect(starMass(10000)).toBe(1 + 100);
  });

  it('massa cresce com commits (repulsao maior entre estrelas maiores)', () => {
    expect(starMass(200)).toBeGreaterThan(starMass(100));
    expect(starMass(1)).toBeGreaterThan(starMass(0));
  });
});

describe('clampDrift — deriva poliglota nunca passa de 15% da distancia galactica (SDD Secao 5)', () => {
  it('forca abaixo do limite passa intacta', () => {
    expect(clampDrift(0.5, 10, 0.15)).toBe(0.5);
  });

  it('forca acima do limite clampa a frac * distancia', () => {
    expect(clampDrift(100, 10, 0.15)).toBe(1.5);
    expect(clampDrift(3, 100, 0.15)).toBe(3); // 3 <= 15 — sem clamp.
    expect(clampDrift(3, 10, 0.15)).toBe(1.5); // 3 > 1.5 — clamp.
  });

  it('distancia zero -> forca zero (estrela coincidente com a galaxia secundaria)', () => {
    expect(clampDrift(3, 0, 0.15)).toBe(0);
  });
});

describe('initialStarPositions — angulo dourado (aceite #2) e raio por commits (aceite #1)', () => {
  it('n=0 -> arrays vazios (degenerado)', () => {
    const placed = initialStarPositions(
      DEFAULT_FORCE_CONFIG,
      GALAXY,
      new Uint32Array(0),
      new Float32Array(0),
    );
    expect(placed.xy.length).toBe(0);
    expect(placed.z0.length).toBe(0);
  });

  it('n=1 -> raio inicial = R (rankFrac 0), z dentro de +-zInitFrac*R; deterministico', () => {
    const config = quietConfig({ angularNoiseFrac: 0 });
    const devIds = new Uint32Array([42]);
    const commits = new Float32Array([0]);
    const first = initialStarPositions(config, GALAXY, devIds, commits);
    const second = initialStarPositions(config, GALAXY, devIds, commits);
    expectBitwise(first.xy, second.xy);
    expectBitwise(first.z0, second.z0);
    const r0 = Math.hypot(first.xy[0]!, first.xy[1]!);
    expect(r0).toBeCloseTo(GALAXY.radius, 6);
    expect(Math.abs(first.z0[0]!)).toBeLessThanOrEqual(config.zInitFrac * GALAXY.radius);
  });

  it('angulo dourado puro: angulo = indice * 137.5 graus, indice = rank dev_id ASC (nao ordem do array)', () => {
    const config = quietConfig({ angularNoiseFrac: 0 });
    // dev_ids fora de ordem: [3, 1, 2]. O rank por dev_id ASC da goldenIndex
    // = [1, 2, 0]: posicao 0 (dev 3) -> indice 1; posicao 1 (dev 1) -> 2;
    // posicao 2 (dev 2) -> 0. O angulo segue o RANK, nao a ordem do array.
    const devIds = new Uint32Array([3, 1, 2]);
    const commits = new Float32Array([10, 10, 10]);
    const placed = initialStarPositions(config, GALAXY, devIds, commits);
    const angleOf = (i: number): number => {
      const a = Math.atan2(placed.xy[2 * i + 1]!, placed.xy[2 * i]!);
      return a < 0 ? a + 2 * Math.PI : a;
    };
    expect(circularDiff(angleOf(0), 1 * GOLDEN_ANGLE_RAD)).toBeLessThan(1e-6);
    expect(circularDiff(angleOf(1), 2 * GOLDEN_ANGLE_RAD)).toBeLessThan(1e-6);
    expect(circularDiff(angleOf(2), 0 * GOLDEN_ANGLE_RAD)).toBeLessThan(1e-6);
    expect(GOLDEN_ANGLE_DEG).toBe(137.5); // SDD Secao 5 literal.
  });

  it('ruido angular limitado: |angulo - idx*137.5| <= angularNoiseFrac*2pi (aceite #2)', () => {
    const config = quietConfig(); // angularNoiseFrac default 0.05.
    const n = 20;
    const placed = initialStarPositions(config, GALAXY, galaxyInput(n).devIds, galaxyInput(n).commits);
    const limit = config.angularNoiseFrac * 2 * Math.PI + 1e-9;
    for (let i = 0; i < n; i += 1) {
      const angle = Math.atan2(placed.xy[2 * i + 1]!, placed.xy[2 * i]!);
      expect(circularDiff(angle, i * GOLDEN_ANGLE_RAD)).toBeLessThanOrEqual(limit);
    }
  });

  it('aceite #1 (correcao desta execucao): MAIS commits -> raio inicial MENOR (nucleo)', () => {
    const config = quietConfig({ angularNoiseFrac: 0 });
    const devIds = new Uint32Array([1, 2, 3, 4, 5]);
    const commits = new Float32Array([10, 20, 30, 40, 50]);
    const placed = initialStarPositions(config, GALAXY, devIds, commits);
    const r0 = (i: number): number => Math.hypot(placed.xy[2 * i]!, placed.xy[2 * i + 1]!);
    // rank ASC: dev 1 (10 commits) rank 0 -> r0 = R; dev 5 (50) rank 4 -> 0.3R.
    // Float32Array: precisao ~7 digitos — folga de 1e-4.
    expect(r0(0)).toBeCloseTo(GALAXY.radius, 4);
    expect(r0(4)).toBeCloseTo(GALAXY.radius * (1 - 0.7), 4);
    // Monotona: quanto mais commits, menor o raio inicial (regressao do sort DESC).
    for (let i = 1; i < 5; i += 1) {
      expect(r0(i)).toBeLessThan(r0(i - 1));
    }
    // Nenhuma estrela com 0 commits fica no nucleo (raio minimo honesto).
    expect(r0(0)).toBeGreaterThan(0.99 * GALAXY.radius);
  });

  it('z inicial em disco fino: |z - galaxy.z| <= zInitFrac*R (aceite #7)', () => {
    const placed = initialStarPositions(DEFAULT_FORCE_CONFIG, GALAXY, galaxyInput(50).devIds, galaxyInput(50).commits);
    for (let i = 0; i < 50; i += 1) {
      expect(Math.abs(placed.z0[i]! - GALAXY.z)).toBeLessThanOrEqual(
        DEFAULT_FORCE_CONFIG.zInitFrac * GALAXY.radius + 1e-6,
      );
    }
  });
});

// ---------------------------------------------------------------------------
// Parte 1 — simulacao: as 5 forcas, convergencia, determinismo, estabilidade, z
// ---------------------------------------------------------------------------

describe('simulateGalaxyForces — fronteiras e degenerados', () => {
  it('galaxia vazia: arrays vazios, 0 iteracoes, converged=true (nunca erro)', () => {
    const result = simulateGalaxyForces(DEFAULT_FORCE_CONFIG, galaxyInput(0));
    expect(result.xy.length).toBe(0);
    expect(result.z.length).toBe(0);
    expect(result.iterations).toBe(0);
    expect(result.converged).toBe(true);
    expect(result.finalMeanDisplacement).toBe(0);
  });

  it('aceite #4: determinismo bit a bit — mesma config + mesma entrada, mesmas posicoes', () => {
    const input = galaxyInput(100);
    const first = simulateGalaxyForces(DEFAULT_FORCE_CONFIG, input);
    const second = simulateGalaxyForces(DEFAULT_FORCE_CONFIG, input);
    expectBitwise(first.xy, second.xy);
    expectBitwise(first.z, second.z);
    expect(first.iterations).toBe(second.iterations);
    expect(Object.is(first.finalMeanDisplacement, second.finalMeanDisplacement)).toBe(true);
  });

  it('aceite #4: seed diferente muda o resultado (ruido decorrelaciona os builds)', () => {
    const input = galaxyInput(50);
    const a = simulateGalaxyForces(resolveForceConfig({ seed: 1 }), input);
    const b = simulateGalaxyForces(resolveForceConfig({ seed: 2 }), input);
    let differs = false;
    for (let i = 0; i < a.xy.length && !differs; i += 1) {
      differs = a.xy[i] !== b.xy[i];
    }
    expect(differs).toBe(true);
  });

  it('aceite #5: converge antes do teto quando o deslocamento medio cai abaixo do limiar', () => {
    const result = simulateGalaxyForces(
      resolveForceConfig({ convergenceFrac: 0.02, maxIterations: 100 }),
      galaxyInput(50),
    );
    expect(result.converged).toBe(true);
    expect(result.iterations).toBeLessThan(100);
    expect(result.finalMeanDisplacement).toBeLessThan(0.02 * GALAXY.radius);
  });

  it('aceite #5: teto de iteracoes estourado e REPORTADO (converged=false), nunca silencioso', () => {
    const result = simulateGalaxyForces(
      resolveForceConfig({ maxIterations: 2, convergenceFrac: 1e-12 }),
      galaxyInput(20),
    );
    expect(result.iterations).toBe(2);
    expect(result.converged).toBe(false);
  });

  it('maxIterations=1 executa exatamente 1 iteracao', () => {
    const result = simulateGalaxyForces(quietConfig(), galaxyInput(5));
    expect(result.iterations).toBe(1);
  });

  it('finitude: 500 estrelas nunca produzem NaN/Infinity e ficam bounded (sigmoide)', () => {
    const result = simulateGalaxyForces(
      resolveForceConfig({ maxIterations: 3 }),
      galaxyInput(500),
    );
    for (let i = 0; i < result.xy.length; i += 1) {
      expect(Number.isFinite(result.xy[i]!)).toBe(true);
    }
    for (let i = 0; i < result.z.length; i += 1) {
      expect(Number.isFinite(result.z[i]!)).toBe(true);
    }
    // Deslocamento maximo por iteracao <= stepFrac*R = 6; 3 iteracoes -> bounded.
    for (let i = 0; i < 500; i += 1) {
      const r = Math.hypot(result.xy[2 * i]!, result.xy[2 * i + 1]!);
      expect(r).toBeLessThan(GALAXY.radius * (1 + 3 * DEFAULT_FORCE_CONFIG.stepFrac + 1e-6));
    }
  });
});

describe('simulateGalaxyForces — atracao ao nucleo k1*sqrt(commits) (aceite #1)', () => {
  it('estrela solitaria com commits>0 e puxada para o centro; commits=0 nao se move', () => {
    const base = { galaxy: GALAXY, devIds: new Uint32Array([42]), secondaryGalaxy: new Int32Array([-1]), secondaryFrac: new Float32Array([0]), constellations: [], galaxies: GALAXY_POINTS };
    const quiet = { ...base, constellations: [], galaxies: GALAXY_POINTS };

    const withCommits = simulateGalaxyForces(quietConfig({ k1: 1 }), { ...quiet, commits: new Float32Array([100]) });
    const without = simulateGalaxyForces(quietConfig({ k1: 1 }), { ...quiet, commits: new Float32Array([0]) });
    const noForce = simulateGalaxyForces(quietConfig({ k1: 0 }), { ...quiet, commits: new Float32Array([100]) });

    const rWith = Math.hypot(withCommits.xy[0]!, withCommits.xy[1]!);
    const rWithout = Math.hypot(without.xy[0]!, without.xy[1]!);
    const rNoForce = Math.hypot(noForce.xy[0]!, noForce.xy[1]!);

    expect(rWith).toBeLessThan(GALAXY.radius); // puxada para o centro.
    expect(rWithout).toBeCloseTo(GALAXY.radius, 5); // commits 0 -> forca 0 (so ruido angular).
    expect(rNoForce).toBeCloseTo(GALAXY.radius, 5); // k1=0 -> forca 0.
  });

  it('magnitude cresce com sqrt(commits): 4x commits -> deslocamento maior (monotono)', () => {
    const d = (commits: number): number => {
      const r = simulateGalaxyForces(quietConfig({ k1: 1 }), {
        galaxy: GALAXY,
        devIds: new Uint32Array([42]),
        commits: new Float32Array([commits]),
        secondaryGalaxy: new Int32Array([-1]),
        secondaryFrac: new Float32Array([0]),
        constellations: [],
        galaxies: GALAXY_POINTS,
      });
      return GALAXY.radius - Math.hypot(r.xy[0]!, r.xy[1]!);
    };
    expect(d(400)).toBeGreaterThan(d(100));
    expect(d(100)).toBeGreaterThan(0);
  });
});

describe('simulateGalaxyForces — repulsao mutua via Barnes-Hut (aceite #1, GU-502)', () => {
  it('k2>0 afasta estrelas proximas; k2=0 nao move nada (todas as outras forcas zero)', () => {
    const input = galaxyInput(2, { constellations: [], galaxies: GALAXY_POINTS });
    // k2=0: nenhuma forca planar -> xy permanece o da colocacao inicial.
    const without = simulateGalaxyForces(quietConfig({ k2: 0 }), input);
    const initialDist = dist2(without.xy, 0, 1);
    const withRepulsion = simulateGalaxyForces(quietConfig({ k2: 1 }), input);
    expect(dist2(withRepulsion.xy, 0, 1)).toBeGreaterThan(initialDist); // k2=1: afastou.
  });
});

describe('simulateGalaxyForces — atracao constelacional k3 (aceite #1, decisao 5)', () => {
  it('membros de uma org do top-N puxam ao centroide; nao-membro nao e afetado', () => {
    const input = galaxyInput(3, { galaxies: GALAXY_POINTS });
    const pull: ConstellationPull = { strength: 100, members: new Uint32Array([0, 1]) };
    const inputWith = { ...input, constellations: [pull] };
    const initialDist = dist2(
      simulateGalaxyForces(quietConfig({ k3: 0 }), inputWith).xy,
      0,
      1,
    );
    const withPull = simulateGalaxyForces(quietConfig({ k3: 1 }), inputWith);
    const memberDist = dist2(withPull.xy, 0, 1);
    expect(memberDist).toBeLessThan(initialDist); // membros se aproximaram.
    // O nao-membro (indice 2) permanece no lugar (nenhuma outra forca).
    const before = simulateGalaxyForces(quietConfig({ k3: 0 }), inputWith);
    expect(withPull.xy[4]).toBeCloseTo(before.xy[4]!, 4);
    expect(withPull.xy[5]).toBeCloseTo(before.xy[5]!, 4);
  });
});

describe('simulateGalaxyForces — deriva poliglota k4 com clamp de 15% (aceite #1, decisao 6)', () => {
  it('estrela com linguagem secundaria deriva em direcao a galaxia secundaria', () => {
    const input = galaxyInput(1, {
      commits: new Float32Array([0]),
      secondaryGalaxy: new Int32Array([1]),
      secondaryFrac: new Float32Array([0.5]),
      galaxies: GALAXY_POINTS,
    });
    const result = simulateGalaxyForces(quietConfig({ k4: 3 }), input);
    const target = GALAXY_POINTS[1]!;
    // A estrela nao se move por conta propria; medimos contra a execucao sem deriva.
    const withoutDrift = simulateGalaxyForces(quietConfig({ k4: 0 }), input);
    const moved = Math.hypot(
      result.xy[0]! - withoutDrift.xy[0]!,
      result.xy[1]! - withoutDrift.xy[1]!,
    );
    expect(moved).toBeGreaterThan(0); // mexeu.
    const dWith = Math.hypot(result.xy[0]! - target.x, result.xy[1]! - target.y);
    const dWithout = Math.hypot(withoutDrift.xy[0]! - target.x, withoutDrift.xy[1]! - target.y);
    expect(dWith).toBeLessThan(dWithout); // mais perto da secundaria do que sem a forca.
    // Sinal: o deslocamento aponta para a secundaria (x positivo na config).
    expect(result.xy[0]!).toBeGreaterThan(withoutDrift.xy[0]!);
  });

  it('sem linguagem secundaria (secondaryGalaxy=-1) a deriva e zero — xy intacto', () => {
    const input = galaxyInput(1, {
      commits: new Float32Array([0]),
      secondaryGalaxy: new Int32Array([-1]),
      secondaryFrac: new Float32Array([0]),
    });
    const result = simulateGalaxyForces(quietConfig({ k4: 3 }), input);
    const rest = simulateGalaxyForces(quietConfig({ k4: 0 }), input);
    expectBitwise(result.xy, rest.xy); // mesma coisa: deriva 0.
  });

  it('fracao 0 tambem e deriva zero', () => {
    const input = galaxyInput(1, {
      commits: new Float32Array([0]),
      secondaryGalaxy: new Int32Array([1]),
      secondaryFrac: new Float32Array([0]),
    });
    const result = simulateGalaxyForces(quietConfig({ k4: 3 }), input);
    const rest = simulateGalaxyForces(quietConfig({ k4: 0 }), input);
    expectBitwise(result.xy, rest.xy);
  });
});

describe('simulateGalaxyForces — ruido Perlin k5 (aceite #1, decisao 7)', () => {
  it('k5>0 quebra o alinhamento artificial; k5=0 deixa xy intacto (forcas zero)', () => {
    const input = galaxyInput(1, { commits: new Float32Array([0]) });
    const withNoise = simulateGalaxyForces(quietConfig({ k5: 1 }), input);
    const without = simulateGalaxyForces(quietConfig({ k5: 0 }), input);
    // k5=0: nenhuma forca -> xy identico ao inicial (verificado por k5=0 vs k5=0).
    const again = simulateGalaxyForces(quietConfig({ k5: 0 }), input);
    expectBitwise(without.xy, again.xy);
    // k5=1: o campo no ponto da estrela nao e exatamente zero (amostrado em grid).
    let moved = false;
    for (let i = 0; i < withNoise.xy.length; i += 1) {
      if (!Object.is(withNoise.xy[i], without.xy[i])) moved = true;
    }
    expect(moved).toBe(true);
  });

  it('mesma seed -> mesmo deslocamento de ruido; seed diferente -> deslocamento diferente', () => {
    const input = galaxyInput(1, { commits: new Float32Array([0]) });
    const a = simulateGalaxyForces(quietConfig({ k5: 1, seed: 9 }), input);
    const b = simulateGalaxyForces(quietConfig({ k5: 1, seed: 9 }), input);
    expectBitwise(a.xy, b.xy);
    const c = simulateGalaxyForces(quietConfig({ k5: 1, seed: 10 }), input);
    let differs = false;
    for (let i = 0; i < a.xy.length && !differs; i += 1) {
      differs = a.xy[i] !== c.xy[i];
    }
    expect(differs).toBe(true);
  });
});

describe('simulateGalaxyForces — z sutil (aceite #7)', () => {
  it('posicoes finais em disco fino: max |z - galaxy.z| <= 0.15 * R', () => {
    const result = simulateGalaxyForces(
      resolveForceConfig({ convergenceFrac: 0.02, maxIterations: 100 }),
      galaxyInput(100),
    );
    let maxDeviation = 0;
    for (let i = 0; i < result.z.length; i += 1) {
      maxDeviation = Math.max(maxDeviation, Math.abs(result.z[i]! - GALAXY.z));
    }
    expect(maxDeviation).toBeLessThan(0.15 * GALAXY.radius);
  });

  it('zRestoreK=1 com zForceFrac=0 devolve cada estrela ao seu z0 (plano 2D puro)', () => {
    const config = quietConfig({ zForceFrac: 0, zRestoreK: 1 });
    const input = galaxyInput(10);
    const placed = initialStarPositions(config, GALAXY, input.devIds, input.commits);
    const result = simulateGalaxyForces(config, input);
    for (let i = 0; i < result.z.length; i += 1) {
      expect(result.z[i]!).toBeCloseTo(placed.z0[i]!, 4);
    }
  });
});

describe('simulateGalaxyForces — aceite #6: estabilidade entre builds', () => {
  it('reprocessar com 1% de devs novos desloca as posicoes < 2% do raio galactico', () => {
    // Base: 400 devs com commits deterministicos (>0). Nova build: +4 devs novos
    // (1%) com 0 commits (ids maiores — apendam no fim, indices estaveis).
    const config = resolveForceConfig({ convergenceFrac: 0.02, maxIterations: 100 });
    const base = galaxyInput(400);
    const grown = galaxyInput(404, {}, (i) => (i < 400 ? 1 + ((i * 7919) % 50000) : 0));
    for (let i = 0; i < 404; i += 1) {
      grown.devIds[i] = i < 400 ? 1000 + i : 1_000_000 + (i - 400);
    }

    const before = simulateGalaxyForces(config, base);
    expect(before.converged).toBe(true);
    const after = simulateGalaxyForces(config, grown);
    expect(after.converged).toBe(true);

    // Os 400 originais ocupam os MESMOS indices (dev_ids ASC; novos no fim).
    let sumDisplacement = 0;
    for (let i = 0; i < 400; i += 1) {
      const dx = after.xy[2 * i]! - before.xy[2 * i]!;
      const dy = after.xy[2 * i + 1]! - before.xy[2 * i + 1]!;
      const dz = after.z[i]! - before.z[i]!;
      sumDisplacement += Math.hypot(dx, dy, dz);
    }
    const meanDisplacement = sumDisplacement / 400;
    expect(meanDisplacement).toBeLessThan(0.02 * GALAXY.radius);
  });
});

// ---------------------------------------------------------------------------
// Parte 2 — SQL: forma e regra inviolavel #2 (nenhum limiar no SQL)
// ---------------------------------------------------------------------------

describe('SQLs da simulacao — forma, streaming e NENHUM limiar (regra #2)', () => {
  it('STARS_PAGE_SQL: keyset streaming com backpressure (galaxy_id, cursor, LIMIT)', () => {
    expect(STARS_PAGE_SQL).toContain('WHERE galaxy_id = $1');
    expect(STARS_PAGE_SQL).toContain('dev_id > $2');
    expect(STARS_PAGE_SQL).toContain('ORDER BY dev_id');
    expect(STARS_PAGE_SQL).toContain('LIMIT $3');
  });

  it('UPDATE_STAR_POSITIONS_SQL: UPDATE chunked via unnest (4 arrays)', () => {
    expect(UPDATE_STAR_POSITIONS_SQL).toContain('UPDATE devs');
    expect(UPDATE_STAR_POSITIONS_SQL).toContain('SET pos_x = u.pos_x');
    expect(UPDATE_STAR_POSITIONS_SQL).toContain('pos_y = u.pos_y');
    expect(UPDATE_STAR_POSITIONS_SQL).toContain('pos_z = u.pos_z');
    expect(UPDATE_STAR_POSITIONS_SQL).toContain('unnest($1::bigint[])');
    expect(UPDATE_STAR_POSITIONS_SQL).toContain('unnest($2::real[])');
    expect(UPDATE_STAR_POSITIONS_SQL).toContain('unnest($4::real[])');
  });

  it('STARS_MEMBERSHIPS_SQL: LEFT JOIN com constellations detecta membership cortada', () => {
    expect(STARS_MEMBERSHIPS_SQL).toContain('LEFT JOIN constellations');
    expect(STARS_MEMBERSHIPS_SQL).toContain('WHERE m.dev_id = ANY($1::bigint[])');
  });

  it('contagens honestas: devs sem galaxy_id tem query propria (nunca fabricados)', () => {
    expect(STARS_NULL_GALAXY_SQL).toContain('galaxy_id IS NULL');
    expect(STARS_TOTAL_DEVS_SQL).toContain('count(*) AS total');
  });

  it('pipeline_runs: running no inicio, done com rows = posicionados, upsert idempotente', () => {
    expect(INSERT_RUN_RUNNING_SQL).toContain("'running'");
    expect(INSERT_RUN_RUNNING_SQL).toContain('ON CONFLICT (stage, target)');
    expect(INSERT_RUN_DONE_SQL).toContain("'done'");
    expect(INSERT_RUN_DONE_SQL).toContain('rows = EXCLUDED.rows');
  });

  it('regra inviolavel #2 — NENHUM limiar de forca/geometria vaza para as SQLs', () => {
    const sqls = [
      STARS_GALAXIES_SQL,
      STARS_TOTAL_DEVS_SQL,
      STARS_NULL_GALAXY_SQL,
      STARS_PAGE_SQL,
      STARS_MEMBERSHIPS_SQL,
      UPDATE_STAR_POSITIONS_SQL,
    ];
    const thresholds = [
      DEFAULT_FORCE_CONFIG.k1,
      DEFAULT_FORCE_CONFIG.k2,
      DEFAULT_FORCE_CONFIG.k3,
      DEFAULT_FORCE_CONFIG.k4,
      DEFAULT_FORCE_CONFIG.k5,
      DEFAULT_FORCE_CONFIG.seed,
      DEFAULT_FORCE_CONFIG.maxIterations,
      DEFAULT_FORCE_CONFIG.convergenceFrac,
      DEFAULT_FORCE_CONFIG.stepFrac,
      DEFAULT_FORCE_CONFIG.forceRef,
      DEFAULT_FORCE_CONFIG.minCooling,
      DEFAULT_FORCE_CONFIG.bhTheta,
      DEFAULT_FORCE_CONFIG.bhBucketSize,
      DEFAULT_FORCE_CONFIG.initialRadiusCommitFrac,
      DEFAULT_FORCE_CONFIG.angularNoiseFrac,
      DEFAULT_FORCE_CONFIG.zInitFrac,
      DEFAULT_FORCE_CONFIG.zForceFrac,
      DEFAULT_FORCE_CONFIG.zRestoreK,
      DEFAULT_FORCE_CONFIG.perlinScaleFrac,
      DEFAULT_FORCE_CONFIG.driftMaxFrac,
      GOLDEN_ANGLE_DEG,
      SPATIALIZE_STARS_PAGE_SIZE,
      SPATIALIZE_STARS_UPDATE_CHUNK,
    ];
    for (const sql of sqls) {
      for (const threshold of thresholds) {
        const repr = String(threshold);
        if (repr.length >= 3) {
          expect(sql, `limiar ${repr} vazou para SQL`).not.toContain(repr);
        }
      }
    }
  });
});

// ---------------------------------------------------------------------------
// Parte 3 — fluxo com fakes (keyset, contagens honestas, idempotencia)
// ---------------------------------------------------------------------------

interface FakeGalaxy {
  id: string;
  pos_x: number;
  pos_y: number;
  pos_z: number;
  radius: number;
}

interface FakeStar {
  dev_id: number;
  galaxy_id: string | null;
  commits_total: number;
  languages_percentages: Record<string, number> | null;
}

interface FakeMembership {
  dev_id: number;
  org_id: number;
  total_commits: number | null; // null = org fora do top-N (GU-406) — cortada.
  member_count: number | null;
}

/** Fake do Postgres: galaxias, devs com keyset, memberships e UPDATEs. */
class FakePgClient {
  galaxies: FakeGalaxy[] = [];
  stars: FakeStar[] = [];
  memberships: FakeMembership[] = [];
  totalDevs = 0;
  released = 0;
  queries: string[] = [];
  runStatus: string[] = [];
  updated: Array<{ dev_id: number; pos_x: number; pos_y: number; pos_z: number }> = [];
  /**
   * Espelha fielmente o SQL real: memberships voltam filtradas pelos dev_ids do
   * chunk. Com `injectForeignMembership: true`, ignora o filtro e devolve
   * memberships de devs fora do chunk — como um PG real faria (o mismatch so
   * existe no banco, o fake nao pode "corrigir" silenciosamente).
   */
  injectForeignMembership = false;

  release(): void {
    this.released += 1;
  }

  async connect(): Promise<FakePgClient> {
    return this;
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
        .filter((m) => this.injectForeignMembership || devIds.has(m.dev_id))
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

/** Fatia deterministica: 2 galaxias, 7 devs posicionaveis + 1 sem galaxy_id. */
function happyFake(): FakePgClient {
  const pg = new FakePgClient();
  pg.galaxies = [
    { id: 'TypeScript', pos_x: 0, pos_y: 0, pos_z: 0, radius: 100 },
    { id: 'Go', pos_x: 300, pos_y: 0, pos_z: 0, radius: 50 },
  ];
  pg.stars = [
    // Poliglota: 60% TypeScript, 40% Go — deriva para a galaxia Go (indice 1).
    { dev_id: 1, galaxy_id: 'TypeScript', commits_total: 50, languages_percentages: { TypeScript: 0.6, Go: 0.4 } },
    { dev_id: 2, galaxy_id: 'TypeScript', commits_total: 120, languages_percentages: { TypeScript: 1.0 } },
    { dev_id: 3, galaxy_id: 'TypeScript', commits_total: 30, languages_percentages: { TypeScript: 1.0 } },
    { dev_id: 4, galaxy_id: 'TypeScript', commits_total: 400, languages_percentages: null },
    { dev_id: 5, galaxy_id: 'TypeScript', commits_total: 10, languages_percentages: { TypeScript: 1.0 } },
    { dev_id: 6, galaxy_id: 'Go', commits_total: 200, languages_percentages: { Go: 1.0 } },
    { dev_id: 7, galaxy_id: 'Go', commits_total: 5, languages_percentages: null },
    // Fora do contrato GU-402: nunca posicionado, nunca fabricado.
    { dev_id: 8, galaxy_id: null, commits_total: 999, languages_percentages: null },
  ];
  pg.totalDevs = 8;
  pg.memberships = [
    // Org 100 no top-N: devs 1 e 2 com puxao constelacional.
    { dev_id: 1, org_id: 100, total_commits: 200, member_count: 2 },
    { dev_id: 2, org_id: 100, total_commits: 200, member_count: 2 },
    // Org 200 FORA do top-N (GU-406): membership cortada — contada, sem puxao.
    { dev_id: 3, org_id: 200, total_commits: null, member_count: null },
  ];
  return pg;
}

describe('spatializeStars — fluxo com fakes', () => {
  it('caminho feliz: contagens honestas, pipeline_runs e posicoes gravadas', async () => {
    const pg = happyFake();
    const result = await spatializeStars({
      pool: { connect: async () => pg as unknown as PoolClient },
      pageSize: 2,
      log: () => {},
    });

    expect(result).toMatchObject({
      galaxyCount: 2,
      emptyGalaxyCount: 0,
      positioned: 7, // 5 TypeScript + 2 Go.
      devsWithoutGalaxy: 1, // dev 8 (NULL) — nunca posicionado.
      devsInUnknownGalaxies: 0,
      devsWithoutSecondary: 6, // 4 TS monolingues + 2 Go.
      devsWithConstellation: 2, // devs 1 e 2 (org 100 no top-N).
      devsWithoutConstellation: 1, // dev 3 (org 200 cortada).
      nonConvergedGalaxies: 0,
    });
    expect(pg.runStatus).toEqual(['running', 'done']);
    expect(pg.released).toBe(1);

    // 7 devs gravados, todos com posicoes finitas e dentro de uma faixa sanidade.
    expect(pg.updated).toHaveLength(7);
    const byDev = new Map(pg.updated.map((u) => [u.dev_id, u]));
    for (const dev of [1, 2, 3, 4, 5, 6, 7]) {
      const pos = byDev.get(dev)!;
      expect(Number.isFinite(pos.pos_x)).toBe(true);
      expect(Number.isFinite(pos.pos_y)).toBe(true);
      expect(Number.isFinite(pos.pos_z)).toBe(true);
      expect(Math.hypot(pos.pos_x, pos.pos_y)).toBeLessThan(2000); // dentro do universo.
    }
    // Nenhum dev sem galaxy_id gravado (dev 8 ausente).
    expect(byDev.has(8)).toBe(false);
  });

  it('backpressure: pageSize=2 com 5 devs na galaxia -> paginas de keyset sem probe no caso comum', async () => {
    const pg = happyFake();
    await spatializeStars({
      pool: { connect: async () => pg as unknown as PoolClient },
      pageSize: 2,
      log: () => {},
    });
    const pages = pg.queries.filter((q) => q.trimStart().startsWith('SELECT dev_id, commits_total'));
    // TypeScript: 5 devs -> 3 paginas (a ultima, com 1 dev, e parcial: fim sem
    // probe). Go: 2 devs -> 2 paginas (1 de dados + 1 probe de terminacao,
    // porque 2 = pageSize: nao da para saber que acabou sem perguntar).
    expect(pages).toHaveLength(5);
  });

  it('galaxia vazia e contada, sem gravacao (divergencia leve com o GU-501)', async () => {
    const pg = happyFake();
    pg.galaxies.push({ id: 'Rust', pos_x: 600, pos_y: 0, pos_z: 0, radius: 40 });
    const result = await spatializeStars({
      pool: { connect: async () => pg as unknown as PoolClient },
      log: () => {},
    });
    expect(result.galaxyCount).toBe(3);
    expect(result.emptyGalaxyCount).toBe(1);
    expect(result.positioned).toBe(7);
  });

  it('devs com galaxy_id fora da tabela galaxies sao contados (regra 6), nunca posicionados', async () => {
    const pg = happyFake();
    pg.stars.push({ dev_id: 9, galaxy_id: 'MissingLang', commits_total: 1, languages_percentages: null });
    pg.totalDevs = 9;
    const result = await spatializeStars({
      pool: { connect: async () => pg as unknown as PoolClient },
      log: () => {},
    });
    // total 9 - 1 sem galaxy - 7 posicionados = 1 em galaxia desconhecida.
    expect(result.devsInUnknownGalaxies).toBe(1);
    expect(result.positioned).toBe(7);
    const byDev = new Set(pg.updated.map((u) => u.dev_id));
    expect(byDev.has(9)).toBe(false);
  });

  it('membership de dev fora da galaxia e corrupcao (single-writer): LANÇA, nunca ignora', async () => {
    const pg = happyFake();
    pg.injectForeignMembership = true; // dev 42 existe no banco, mas nao no chunk.
    pg.memberships.push({ dev_id: 42, org_id: 300, total_commits: 10, member_count: 1 });
    await expect(
      spatializeStars({ pool: { connect: async () => pg as unknown as PoolClient }, log: () => {} }),
    ).rejects.toThrow('corrupcao detectada');
  });

  it('idempotencia: re-run grava as MESMAS posicoes para os MESMOS devs (sobrescrita, nunca duplica)', async () => {
    const pg = happyFake();
    await spatializeStars({ pool: { connect: async () => pg as unknown as PoolClient }, log: () => {} });
    const first = pg.updated.map((u) => [u.dev_id, u.pos_x, u.pos_y, u.pos_z]);
    pg.updated = [];
    await spatializeStars({ pool: { connect: async () => pg as unknown as PoolClient }, log: () => {} });
    const second = pg.updated.map((u) => [u.dev_id, u.pos_x, u.pos_y, u.pos_z]);
    expect(second).toEqual(first);
    expect(pg.runStatus).toEqual(['running', 'done', 'running', 'done']);
  });

  it('formata o relatorio com TODAS as contagens (regra 6 — corte nunca silencioso)', () => {
    const report = formatStarsReport({
      galaxyCount: 3,
      emptyGalaxyCount: 1,
      positioned: 7,
      devsWithoutGalaxy: 1,
      devsInUnknownGalaxies: 2,
      devsWithoutSecondary: 6,
      devsWithConstellation: 2,
      devsWithoutConstellation: 1,
      nonConvergedGalaxies: 1,
      iterationsTotal: 45,
      finalMeanDisplacementFrac: 0.012,
      elapsedMs: 123,
    });
    expect(report).toContain('spatialize-stars ok (3 galaxias, 7 devs, 123ms)');
    expect(report).toContain('sem galaxy_id: 1');
    expect(report).toContain('galaxia sem entrada: 2');
    expect(report).toContain('1 vazias');
    expect(report).toContain('6 sem linguagem secundaria');
    expect(report).toContain('2 com puxao, 1 com membership fora do top-N');
    expect(report).toContain('1 galaxias no teto');
  });
});

// ---------------------------------------------------------------------------
// Parte 4 — CLI com deps injetaveis
// ---------------------------------------------------------------------------

describe('CLI spatialize-stars', () => {
  it('parseSpatializeStarsArgs: defaults e flags (aceite #3)', () => {
    const defaults = parseSpatializeStarsArgs([]);
    expect(defaults).toEqual({
      patch: {},
      pageSize: SPATIALIZE_STARS_PAGE_SIZE,
      mode: 'parallel',
      workers: undefined,
    });

    const overridden = parseSpatializeStarsArgs([
      '--k1', '2.5', '--k2', '0', '--k4', '1', '--seed', '42',
      '--max-iterations', '80', '--convergence-frac', '0.05', '--page-size', '1000',
    ]);
    expect(overridden.patch).toEqual({
      k1: 2.5,
      k2: 0,
      k4: 1,
      seed: 42,
      maxIterations: 80,
      convergenceFrac: 0.05,
    });
    expect(overridden.pageSize).toBe(1000);
    expect(overridden.mode).toBe('parallel');

    // GU-504: --workers limita o pool; --serial opta pelo caminho do GU-503.
    expect(parseSpatializeStarsArgs(['--workers', '4']).workers).toBe(4);
    expect(parseSpatializeStarsArgs(['--serial']).mode).toBe('serial');
    expect(parseSpatializeStarsArgs(['--serial', '--workers', '2']).mode).toBe('serial');
    expect(() => parseSpatializeStarsArgs(['--workers', '0'])).toThrow(RangeError);
    expect(() => parseSpatializeStarsArgs(['--workers', 'abc'])).toThrow(RangeError);

    expect(() => parseSpatializeStarsArgs(['--k1'])).toThrow(RangeError);
    expect(() => parseSpatializeStarsArgs(['--k1', 'abc'])).toThrow(RangeError);
    expect(() => parseSpatializeStarsArgs(['--k1', '-0.5'])).toThrow(RangeError);
    expect(() => parseSpatializeStarsArgs(['--seed', '-1'])).toThrow(RangeError);
    expect(() => parseSpatializeStarsArgs(['--seed', '4294967296'])).toThrow(RangeError);
    expect(() => parseSpatializeStarsArgs(['--max-iterations', '0'])).toThrow(RangeError);
    expect(() => parseSpatializeStarsArgs(['--max-iterations', '1.5'])).toThrow(RangeError);
    expect(() => parseSpatializeStarsArgs(['--convergence-frac', '0'])).toThrow(RangeError);
    expect(() => parseSpatializeStarsArgs(['--page-size', 'abc'])).toThrow(RangeError);
    expect(() => parseSpatializeStarsArgs(['--desconhecido'])).toThrow(RangeError);
  });

  it('caminho inteiro (serial explicito): flags viram config resolvida (CLI > env > defaults), imprime relatorio, fecha deps', async () => {
    const pg = happyFake();
    const logged: string[] = [];
    const outputs: string[] = [];
    let exitCode = 0;
    let ended = false;
    await runSpatializeStars(['--serial', '--k1', '2', '--page-size', '3'], {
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
    expect(logged.some((line) => line.includes('k1..k5 2/0.04/0.02/3/0.1'))).toBe(true);
    expect(logged.some((line) => line.includes('page-size 3'))).toBe(true);
    expect(outputs.join('\n')).toContain('spatialize-stars ok (2 galaxias, 7 devs');
    expect(outputs.join('\n')).toContain('devs posicionados: 7');
    expect(exitCode).toBe(0);
    expect(ended).toBe(true);
    expect(pg.released).toBe(1);
  });

  it('falha na simulacao seta exit code 1 e nao imprime relatorio', async () => {
    const logged: string[] = [];
    const outputs: string[] = [];
    let exitCode = 0;
    await runSpatializeStars([], {
      pool: { connect: async () => { throw new Error('PG fora do ar'); }, end: async () => {} } as unknown as Pool,
      log: (m) => logged.push(m),
      out: (m) => outputs.push(m),
      setExitCode: (code) => {
        exitCode = code;
      },
    });
    expect(exitCode).toBe(1);
    expect(logged.some((line) => line.includes('falha ao posicionar estrelas'))).toBe(true);
    expect(outputs).toEqual([]);
  });

  it('env invalido (GU_FORCE_*) falha antes de tocar o banco (nunca calibracao corrompida)', async () => {
    const pg = happyFake();
    const previous = { ...process.env };
    process.env.GU_FORCE_K1 = 'abc';
    try {
      const logged: string[] = [];
      let exitCode = 0;
      // resolveForceConfig roda dentro do try do handler, mas ANTES do pool:
      // a rejeicao (RangeError) propaga — exitCode nunca e setado, banco intocado.
      await expect(
        runSpatializeStars([], {
          pool: { connect: async () => pg as unknown as PoolClient, end: async () => {} } as unknown as Pool,
          log: (m) => logged.push(m),
          out: () => {},
          setExitCode: (code) => {
            exitCode = code;
          },
        }),
      ).rejects.toThrow(RangeError);
      expect(exitCode).toBe(0); // falhou antes do setExitCode(1).
      expect(pg.queries.length).toBe(0); // nunca chegou ao banco.
    } finally {
      process.env.GU_FORCE_K1 = previous.GU_FORCE_K1;
    }
  });
});

// ---------------------------------------------------------------------------
// Parte 5 — integracao real PG (skipIf probe, banco universe_test_stars)
// ---------------------------------------------------------------------------

async function probePostgres(): Promise<boolean> {
  const { Pool } = await import('pg');
  const { pgConfigFromEnv } = await import('../db/migrate.js');
  const probe = new Pool({ ...pgConfigFromEnv(), database: 'postgres', max: 1, connectionTimeoutMillis: 2000 });
  try {
    await probe.query('SELECT 1');
    return true;
  } catch {
    return false;
  } finally {
    await probe.end();
  }
}

const postgresAvailable = await probePostgres();

const PG_TEST_DATABASE = 'universe_test_stars';
const TEST_TIMEOUT_MS = 60_000;

describe.skipIf(!postgresAvailable)('spatializeStars — integracao real no Postgres local', () => {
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
    // Galaxias posicionadas pelo GU-501 (origem/raio da simulacao).
    await pool.query(
      `INSERT INTO galaxies (id, name, color, pos_x, pos_y, pos_z, radius, dev_count, total_commits)
       VALUES ('TypeScript', 'TypeScript', NULL, 0, 0, 0, 100, 10, 50000),
              ('Go', 'Go', NULL, 300, 0, 0, 50, 2, 1000)`,
    );
    // 10 devs TypeScript + 2 Go + 1 sem galaxy_id + 1 em galaxia desconhecida.
    await pool.query(
      `INSERT INTO devs (dev_id, login, galaxy_id, commits_total, languages_percentages)
       SELECT i, 'stars-503-' || i,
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
    // Orgs + memberships + 1 constelacao do top-N (GU-406).
    await pool.query(`INSERT INTO orgs (org_id, login) VALUES (100, 'org-a'), (200, 'org-b')`);
    await pool.query(
      `INSERT INTO org_members (org_id, dev_id) VALUES (100, 1), (100, 2), (200, 3)`,
    );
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

  it('aceites #1-#7: estrelas posicionadas no PG batem com o simulador puro, contagens honestas', async () => {
    const result = await spatializeStars({ pool, log: () => {} });
    expect(result).toMatchObject({
      galaxyCount: 2,
      emptyGalaxyCount: 0,
      positioned: 12, // 10 TS + 2 Go.
      devsWithoutGalaxy: 1, // dev 13 (NULL).
      devsInUnknownGalaxies: 1, // dev 14 (MissingLang).
      devsWithoutSecondary: 11, // so o dev 1 tem linguagem secundaria.
      devsWithConstellation: 2, // devs 1 e 2.
      devsWithoutConstellation: 1, // dev 3 (org 200 fora do top-N).
    });

    // Todos os devs com galaxy_id valido tem posicao; os demais continuam NULL.
    const positioned = await pool.query(
      `SELECT count(*) FROM devs WHERE galaxy_id IS NOT NULL AND galaxy_id != 'MissingLang' AND pos_x IS NULL`,
    );
    expect(Number(positioned.rows[0]?.count)).toBe(0);
    const nulled = await pool.query(
      `SELECT count(*) FROM devs WHERE (galaxy_id IS NULL OR galaxy_id = 'MissingLang') AND pos_x IS NOT NULL`,
    );
    expect(Number(nulled.rows[0]?.count)).toBe(0);

    // Determinismo vs funcao pura (aceite #4): o fluxo grava exatamente o que
    // o simulador puro calcula — REAL (float4) no PG: folga de 0.01.
    const tsRows = await pool.query(
      `SELECT dev_id, commits_total, languages_percentages FROM devs
       WHERE galaxy_id = 'TypeScript' ORDER BY dev_id`,
    );
    const devIds = new Uint32Array(tsRows.rows.length);
    const commits = new Float32Array(tsRows.rows.length);
    const secondary = new Int32Array(tsRows.rows.length);
    const secondaryFrac = new Float32Array(tsRows.rows.length);
    tsRows.rows.forEach((row, i) => {
      devIds[i] = Number(row.dev_id);
      commits[i] = Number(row.commits_total);
      const languages = row.languages_percentages as Record<string, number> | null;
      let best = 0;
      if (languages !== null) {
        for (const [language, frac] of Object.entries(languages)) {
          if (language !== 'TypeScript' && frac > best) {
            best = frac;
            secondary[i] = language === 'Go' ? 1 : -1;
            secondaryFrac[i] = frac;
          }
        }
      }
      if (secondary[i]! < 0) {
        secondary[i] = -1;
        secondaryFrac[i] = 0;
      }
    });
    // Constelacao con_100 (org-a): devs 1 e 2 -> indices 0 e 1 (devIds ASC),
    // strength = total_commits / member_count = 300 / 2 (decisao 5).
    const pure = simulateGalaxyForces(resolveForceConfig(), {
      galaxy: { x: 0, y: 0, z: 0, radius: 100 },
      devIds,
      commits,
      secondaryGalaxy: secondary,
      secondaryFrac,
      constellations: [{ strength: 150, members: new Uint32Array([0, 1]) }],
      galaxies: GALAXY_POINTS,
    });
    const stored = await pool.query(
      `SELECT dev_id, pos_x, pos_y, pos_z FROM devs WHERE galaxy_id = 'TypeScript' ORDER BY dev_id`,
    );
    for (let i = 0; i < stored.rows.length; i += 1) {
      const row = stored.rows[i]!;
      expect(Number(row.pos_x)).toBeCloseTo(pure.xy[2 * i]!, 2);
      expect(Number(row.pos_y)).toBeCloseTo(pure.xy[2 * i + 1]!, 2);
      expect(Number(row.pos_z)).toBeCloseTo(pure.z[i]!, 2);
    }

    // pipeline_runs: uma linha done com rows = posicionados.
    const run = await pool.query(
      `SELECT stage, target, status, rows FROM pipeline_runs WHERE stage = 'spatialize-stars'`,
    );
    expect(run.rows).toHaveLength(1);
    expect(run.rows[0]).toMatchObject({
      stage: 'spatialize-stars',
      target: 'devs',
      status: 'done',
      rows: '12',
    });
  }, TEST_TIMEOUT_MS);

  it('aceite #6: re-run idempotente — snapshot identico, nenhum run duplicado', async () => {
    await spatializeStars({ pool, log: () => {} });
    const rows = await pool.query(
      `SELECT dev_id, pos_x, pos_y, pos_z FROM devs WHERE galaxy_id IS NOT NULL ORDER BY dev_id`,
    );
    const snapshot = JSON.stringify(rows.rows);

    await spatializeStars({ pool, log: () => {} });
    const after = await pool.query(
      `SELECT dev_id, pos_x, pos_y, pos_z FROM devs WHERE galaxy_id IS NOT NULL ORDER BY dev_id`,
    );
    expect(after.rows).toHaveLength(rows.rows.length);
    expect(JSON.stringify(after.rows)).toBe(snapshot);

    const runs = await pool.query(
      `SELECT count(*) FROM pipeline_runs WHERE stage = 'spatialize-stars'`,
    );
    expect(Number(runs.rows[0]?.count)).toBe(1);
  }, TEST_TIMEOUT_MS);
});
