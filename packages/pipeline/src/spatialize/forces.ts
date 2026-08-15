// Simulacao de forcas com angulo dourado e ruido Perlin — GU-503 (L5-03).
//
// Posiciona as ESTRELAS (devs) dentro de cada galaxia do SDD Secao 5:
//
//   forca_resultante = atracao_nucleo(k1*sqrt(commits)) + repulsao_mutua
//     (k2, via Barnes-Hut do GU-502) + atracao_constelacional(k3) +
//     deriva_poliglota(k4, max. 15% da distancia galactica) +
//     ruido_perlin(k5)     —  angulo inicial = indice*137.5 graus + ruido
//
// Consome o modulo do GU-502 (computeRepulsion) SEM altera-lo, persiste em
// devs.pos_x/pos_y/pos_z (colunas da migration 004 — nenhuma migration nova)
// e registra pipeline_runs (stage 'spatialize-stars', target 'devs').
//
// DECISOES CENTRAIS (brief GU-503; evidencia em GU-503/summary.md):
//
//  1. PROCESSAMENTO POR GALAXIA (aceite #5/nada em memoria): a repulsao e
//     intra-galaxia (o Barnes-Hut roda com as estrelas da galaxia); a
//     simulacao inteira carrega UMA galaxia por vez (a maior, ~7M devs,
//     ~350MB pico — medido) e grava as posicoes antes de soltar os buffers.
//     Streaming por keyset (dev_id) com backpressure de pagina. Nenhum
//     caminho carrega o universo inteiro.
//
//  2. ANGULO DOURADO (aceite #2): angulo = (indice * 137.5 graus) +
//     noise_angular(dev_id). O INDICE e o rank do dev_id ASC dentro da
//     galaxia — chave estavel (actor_id, CLAUDE.md). Devs novos (ids
//     maiores) apendam no fim e NAO mudam o indice dos existentes — a base
//     da estabilidade entre builds (aceite #6). O noise_angular vem do
//     campo Perlin amostrado num ponto deterministico do dev_id (hash
//     FNV-1a do GU-501) — depende do dev, nunca do indice.
//
//  3. RAIO INICIAL (aceite #1, "mais commits = mais proximo do centro"):
//     r0 = R * (1 - 0.7 * rank_commits/(n-1)), onde rank_commits e o rank
//     por commits_total ASC (0 = menos commits, na periferia; desempate
//     dev_id ASC). Deterministico e monotono; com 1% de devs novos o rank
//     desloca <=1% e o raio inicial desloca <=0,7% do R — aceite #6 mede o
//     efeito total pos-relaxacao. (Corrigido nesta execucao: o commit
//     original tinha o sort DESC, que invertia o aceite — mais commits na
//     periferia. Teste forces.test.ts "raio inicial" pega a regressao.)
//
//  4. MASSA DA REPULSAO (aceite #1): massa = 1 + starRadius(commits_total)
//     — o raio visual da estrela (schema classification.ts, a fonte unica
//     de limiares) mais 1, para que devs de 0 commits (classe V) nao sejam
//     inertes: massa zero e INERTE no Barnes-Hut (GU-502 D3). Repulsao
//     maior entre estrelas maiores = "minimo de sobreposicao baseado no
//     tamanho da estrela" (SDD).
//
//  5. ATRACAO CONSTELACIONAL (aceite #1; ambiguidade do SDD resolvida): o
//     SDD pede "k3 * (commits_em_repos_compartilhados)", dado que nao
//     existe em Postgres por dev (vive no ClickHouse, GU-406 so persiste o
//     no central). Aproximacao concreta, deterministica e honesta: puxa o
//     dev para o CENTROIDE dos membros da constelacao NA MESMA galaxia
//     (emerge do proprio SoA a cada iteracao), com forca
//     k3 * (total_commits / member_count) da org — a massa compartilhada
//     media por membro. Membros em galaxias diferentes formam subclusters
//     locais (cada galaxia tem seu centroide). Sem fonte de dados
//     inventada: so org_members + constellations (migrations 004/013).
//     Devs cujas orgs ficaram fora do top-N do GU-406 (sem entrada em
//     constellations) nao recebem a forca — CONTADOS no relatorio
//     (devsWithoutConstellation, regra 6).
//
//  6. DERIVA POLIGLOTA (aceite #1): fracao secundaria = maior fracao de
//     languages_percentages (GU-402) cuja linguagem != galaxy_id; forca =
//     k4 * fracao rumo a galaxia secundaria, clampada a
//     driftMaxFrac (15%) da distancia ate ela ("max. 15% da distancia
//     galactica" — interpretacao: a forca nunca passa de 15% da distancia
//     ate a galaxia secundaria; clamp explicito e testado). Sem linguagem
//     secundaria (NULL ou monolingue) -> forca 0, CONTADO
//     (devsWithoutSecondary). Dev 'unknown' tem languages_percentages NULL
//     (GU-402) -> nunca uma galaxia "adivinhada" (regra 7).
//
//  7. RUIDO PERLIN (aceite #1): Perlin 2D propriamente implementado (sem
//     dependencia externa), permutacao de 256 embaralhada de forma
//     DETERMINISTICA pela seed (mulberry32, mesma do gerador sintetico) —
//     mesma seed, mesmo campo, bit a bit. Tres usos: (a) noise_angular do
//     angulo dourado, amostrado no ponto do dev; (b) campo espacial
//     k5*noise2(x/scale, y/scale) aplicado por eixo planar a cada iteracao
//     ("evita alinhamentos artificiais"); (c) campo vertical (com offsets
//     fixos de dominio, decorrelacionados por construcao).
//
//  8. INTEGRACAO (aceite #5): relaxacao sem velocidade — a cada iteracao a
//     forca resultante move a estrela de step * |F|/(|F|+forceRef) na
//     direcao de F (sigmoide: bounded e monotono, sem explosao por
//     estrelas coincidentes), com cooling linear de 1 ate minCooling.
//     Convergencia: deslocamento medio < convergenceFrac * R (raio da
//     galaxia). Teto maxIterations: estourar NAO e erro — e reportado
//     (converged=false + contagem no relatorio e no log; regra 6). Sem
//     estado global, puro — pronto para o GU-504 (worker_threads).
//
//  9. Z SUTIL (aceite #7): o plano e 2D (forcas em x/y apenas). z0 =
//     galaxy.z + zInitFrac*R*noise2(ponto do dev) — desvio inicial pequeno
//     (<= 10% do R); a cada iteracao z move zForceFrac (10%) do deslocamento
//     planar + restauracao suave zRestoreK*(z0 - z) (5%/iteracao, sem
//     clamp). Disco fino por construcao: |z - galaxy.z| <= ~0.12*R.
//
//  10. PERSISTENCIA (aceite de destino): devs.pos_x/pos_y/pos_z (migration
//      004) via UPDATE chunked (unnest, 4 arrays por statement — mesmo
//      contrato do UPDATE_CLASSES_SQL do GU-401), 50k linhas por chunk.
//      Commit implicito por statement (sem transacao global): idempotente
//      por sobrescrita (re-run nunca duplica), e um crash no meio deixa
//      galaxias completas (retomada = re-rodar; cada galaxia e
//      independente). NENHUMA migration nova: colunas ja existem.
//
//  11. CONTAGENS HONESTAS (regras 6/7): devs com galaxy_id NULL e devs cuja
//      galaxia nao tem entrada em `galaxies` (divergencia com o GU-501)
//      NAO sao posicionados e sao contados; devsWithoutSecondary e
//      devsWithoutConstellation sao contados; galaxias vazias e
//      nao-convergencias sao contadas. Nada sai em silencio.
//
//  12. LIMIARES SO NO TS (regra inviolavel #2): nenhuma constante de forca
//      ou geometria vaza para as SQLs — elas so leem/gravam colunas (o
//      teste estrutural verifica). Toda a calibracao mora em config.ts.
//
//  Concorrencia: single-writer (pipeline local; mesma premissa dos demais
//  classificadores/spatializers). Ordem de processamento das galaxias: por
//  id (deterministico; cada galaxia e independente).

import type { PoolClient } from 'pg';
import { starRadius } from '@gu/schema';
import { computeRepulsion } from './barnes-hut.js';
import { DEFAULT_FORCE_CONFIG, type ForceConfig } from './config.js';
import { galaxyHash64 } from './galaxies.js';
import { INSERT_RUN_DONE_SQL, INSERT_RUN_RUNNING_SQL } from '../classify/stars.js';

export { INSERT_RUN_DONE_SQL, INSERT_RUN_RUNNING_SQL };

/** Stage + target do run em pipeline_runs (chave de auditoria). */
export const SPATIALIZE_STARS_STAGE = 'spatialize-stars';
export const SPATIALIZE_STARS_TARGET = 'devs';

/** Tamanho da pagina do keyset de devs por galaxia (backpressure de memoria). */
export const SPATIALIZE_STARS_PAGE_SIZE = 50_000;
/** Tamanho do chunk do UPDATE unnest (4 arrays por statement — folgado). */
export const SPATIALIZE_STARS_UPDATE_CHUNK = 50_000;

/** Angulo dourado do SDD Secao 5 (137.5 graus — distribuicao de girassol). */
export const GOLDEN_ANGLE_DEG = 137.5;
export const GOLDEN_ANGLE_RAD = (GOLDEN_ANGLE_DEG * Math.PI) / 180;

/** Dominio dos pontos de ruido por dev (unidades do campo Perlin). */
const NOISE_POINT_DOMAIN = 16;
/** Offsets fixos que decorrelacionam os tres campos Perlin por construcao. */
const NOISE_FIELD_OFFSET = 31.7;
const NOISE_Z_OFFSET = 91.3;

// ---------------------------------------------------------------------------
// Perlin 2D deterministico (decisao 7)
// ---------------------------------------------------------------------------

/**
 * PRNG deterministico mulberry32 (mesmo do gerador sintetico do schema —
 * uma so familia de PRNG no pipeline). Pura: mesma seed, mesma sequencia.
 */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Gradientes de 45 graus do Perlin 2D (8 direcoes unitarias). */
const PERLIN_GRADIENTS: readonly (readonly [number, number])[] = [
  [1, 0],
  [Math.SQRT1_2, Math.SQRT1_2],
  [0, 1],
  [-Math.SQRT1_2, Math.SQRT1_2],
  [-1, 0],
  [-Math.SQRT1_2, -Math.SQRT1_2],
  [0, -1],
  [Math.SQRT1_2, -Math.SQRT1_2],
];

function fade(t: number): number {
  return t * t * t * (t * (t * 6 - 15) + 10);
}

function lerp(a: number, b: number, t: number): number {
  return a + t * (b - a);
}

/**
 * Perlin 2D classico (decisao 7): permutacao de 256 embaralhada de forma
 * deterministica pela seed (Fisher-Yates com mulberry32) e duplicada para
 * 512 (wrap-around sem ramo). Retorna o campo em [-1, 1] — valores
 * deterministicos: mesma seed, mesmos bytes, em qualquer maquina.
 */
export function createPerlin2D(seed: number): (x: number, y: number) => number {
  const base = new Uint8Array(256);
  for (let i = 0; i < 256; i += 1) {
    base[i] = i;
  }
  const rand = mulberry32(seed);
  for (let i = 255; i > 0; i -= 1) {
    const j = Math.floor(rand() * (i + 1));
    const tmp = base[i]!;
    base[i] = base[j]!;
    base[j] = tmp;
  }
  const perm = new Uint8Array(512);
  for (let i = 0; i < 512; i += 1) {
    perm[i] = base[i & 255]!;
  }

  return (x: number, y: number): number => {
    const xi = Math.floor(x);
    const yi = Math.floor(y);
    const xf = x - xi;
    const yf = y - yi;
    const u = fade(xf);
    const v = fade(yf);
    const xa = xi & 255;
    const ya = yi & 255;
    const aa = perm[(perm[xa]! + ya) & 255]! & 7;
    const ba = perm[(perm[xa + 1]! + ya) & 255]! & 7;
    const ab = perm[(perm[xa]! + ya + 1) & 255]! & 7;
    const bb = perm[(perm[xa + 1]! + ya + 1) & 255]! & 7;
    const g00 = PERLIN_GRADIENTS[aa]!;
    const g10 = PERLIN_GRADIENTS[ba]!;
    const g01 = PERLIN_GRADIENTS[ab]!;
    const g11 = PERLIN_GRADIENTS[bb]!;
    const n00 = g00[0] * xf + g00[1] * yf;
    const n10 = g10[0] * (xf - 1) + g10[1] * yf;
    const n01 = g01[0] * xf + g01[1] * (yf - 1);
    const n11 = g11[0] * (xf - 1) + g11[1] * (yf - 1);
    const nx0 = lerp(n00, n10, u);
    const nx1 = lerp(n01, n11, u);
    return lerp(nx0, nx1, v);
  };
}

/**
 * Ponto deterministico de ruido por dev (decisao 2): duas avaliacoes
 * independentes do hash FNV-1a do GU-501 com um salt — o ponto depende do
 * dev_id (chave estavel), nunca do indice no array (estabilidade entre
 * builds). Salt fixo por uso ('a' = angular, 'z' = z).
 */
export function devNoisePoint(devId: number, salt: string): [number, number] {
  const h1 = galaxyHash64(`${salt}:${devId}`);
  const h2 = galaxyHash64(`${salt}:r:${devId}`);
  const u = Number(h1 & 0xffffffffn) / 0x1_0000_0000;
  const v = Number(h2 & 0xffffffffn) / 0x1_0000_0000;
  return [u * NOISE_POINT_DOMAIN, v * NOISE_POINT_DOMAIN];
}

// ---------------------------------------------------------------------------
// Massa e posicao inicial (decisoes 3, 4 e 2)
// ---------------------------------------------------------------------------

/**
 * Massa da repulsao (decisao 4): 1 + raio visual da estrela (schema). A
 * fonte dos limiares e classification.ts do schema — este modulo NAO
 * reimplementa o raio, reusa a funcao.
 */
export function starMass(commitsTotal: number): number {
  return 1 + starRadius(commitsTotal);
}

/** Ponto da galaxia (para o mapa id -> posicao da deriva poliglota). */
export interface GalaxyPoint {
  x: number;
  y: number;
}

/** Resultado da colocacao inicial (angulo dourado + raio por rank). */
export interface InitialPlacementResult {
  /** xy interleaved [x0, y0, x1, y1, ...] — mesmo layout do Barnes-Hut. */
  xy: Float32Array;
  /** z inicial por estrela (disco fino — decisao 9). */
  z0: Float32Array;
}

/**
 * Colocacao inicial (aceite #2 e decisao 3): angulo = indice*137.5 graus +
 * ruido angular(dev_id), raio = R * (1 - 0.7*rank_commits/(n-1)), z =
 * galaxy.z + zInitFrac*R*noise2(ponto do dev). Pura e deterministica.
 */
export function initialStarPositions(
  config: ForceConfig,
  galaxy: { x: number; y: number; z: number; radius: number },
  devIds: Uint32Array,
  commits: Float32Array,
): InitialPlacementResult {
  const n = devIds.length;
  const noise2 = createPerlin2D(config.seed);

  // Indice do angulo dourado: rank por dev_id ASC (decisao 2).
  const goldenIndex = new Uint32Array(n);
  for (let i = 0; i < n; i += 1) {
    goldenIndex[i] = i;
  }
  goldenIndex.sort((a, b) => devIds[a]! - devIds[b]!);

  // Rank de commits: ASC (0 = menos commits), desempate dev_id ASC (decisao 3)
  // — r0 = R * (1 - 0.7*rank/(n-1)): o MENOS commits na periferia (rank 0,
  // r0 = R), o MAIS commits no nucleo (rank n-1, r0 = 0.3R).
  const commitRank = new Uint32Array(n);
  for (let i = 0; i < n; i += 1) {
    commitRank[i] = i;
  }
  commitRank.sort((a, b) => commits[a]! - commits[b]! || devIds[a]! - devIds[b]!);
  const rankByStar = new Uint32Array(n);
  for (let r = 0; r < n; r += 1) {
    rankByStar[commitRank[r]!] = r;
  }

  const xy = new Float32Array(n * 2);
  const z0 = new Float32Array(n);
  const radiusFrac = config.initialRadiusCommitFrac;
  for (let i = 0; i < n; i += 1) {
    const index = goldenIndex[i]!;
    const [ax, ay] = devNoisePoint(devIds[i]!, 'a');
    const angle = index * GOLDEN_ANGLE_RAD + config.angularNoiseFrac * 2 * Math.PI * noise2(ax, ay);
    const rankFrac = n > 1 ? rankByStar[i]! / (n - 1) : 0;
    const r0 = galaxy.radius * (1 - radiusFrac * rankFrac);
    xy[2 * i] = galaxy.x + r0 * Math.cos(angle);
    xy[2 * i + 1] = galaxy.y + r0 * Math.sin(angle);
    const [zx, zy] = devNoisePoint(devIds[i]!, 'z');
    z0[i] = galaxy.z + config.zInitFrac * galaxy.radius * noise2(zx, zy);
  }
  return { xy, z0 };
}

// ---------------------------------------------------------------------------
// Simulacao (decisoes 5-9)
// ---------------------------------------------------------------------------

/** Puxao constelacional de uma org (decisao 5) — membros no SoA da galaxia. */
export interface ConstellationPull {
  /** k3 * (total_commits / member_count) da org — massa compartilhada por membro. */
  strength: number;
  /** Indices (no SoA da galaxia) das estrelas membro. */
  members: Uint32Array;
}

/** Entrada da simulacao de UMA galaxia (SoA — sem objeto por estrela). */
export interface GalaxyForcesInput {
  galaxy: { x: number; y: number; z: number; radius: number };
  /** dev_ids u32 — ordenacao interna por dev_id define o indice do angulo dourado. */
  devIds: Uint32Array;
  /** commits_total por estrela (ordem = devIds). */
  commits: Float32Array;
  /** Indice em `galaxies` da galaxia secundaria; -1 = sem secundaria (decisao 6). */
  secondaryGalaxy: Int32Array;
  /** Fracao da linguagem secundaria (0 quando secondaryGalaxy < 0). */
  secondaryFrac: Float32Array;
  /** Puxoes constelacionais presentes na galaxia (vazio = nenhum; decisao 5). */
  constellations: readonly ConstellationPull[];
  /** Todas as galaxias do universo (posicao x/y) — alvo da deriva poliglota. */
  galaxies: readonly GalaxyPoint[];
}

/** Resultado da simulacao de UMA galaxia. */
export interface GalaxySimulationResult {
  /** xy interleaved — posicoes finais (Float32Array SoA, mesmo layout do barnes-hut). */
  xy: Float32Array;
  /** z final por estrela (disco fino — aceite #7). */
  z: Float32Array;
  /** Iteracoes executadas (0 = galaxia vazia; 1..maxIterations caso contrario). */
  iterations: number;
  /** false quando o teto de iteracoes estourou — SEMPRE reportado (regra 6). */
  converged: boolean;
  /** Deslocamento medio da ultima iteracao (unidades do universo). */
  finalMeanDisplacement: number;
}

/**
 * Clamp da deriva poliglota (decisao 6; aceite #1 — "max. 15% da distancia
 * galactica"): a forca nunca passa de driftMaxFrac (0.15) vezes a distancia
 * ate a galaxia secundaria. Pura e exportada para o teste do limite.
 */
export function clampDrift(force: number, distToSecondaryGalaxy: number, driftMaxFrac: number): number {
  return Math.min(force, driftMaxFrac * distToSecondaryGalaxy);
}

/**
 * Simula as forcas de UMA galaxia ate a convergencia (aceite #5) ou o teto
 * (reportado). Pura e deterministica: mesma config + mesma entrada =>
 * exatamente as mesmas posicoes, bit a bit (aceite #4). Sem objeto por
 * estrela no hot loop: xy interleaved (Float32Array) passado direto ao
 * Barnes-Hut do GU-502 e forcas acumuladas num buffer reusado.
 */
export function simulateGalaxyForces(config: ForceConfig, input: GalaxyForcesInput): GalaxySimulationResult {
  const n = input.devIds.length;
  if (n === 0) {
    return {
      xy: new Float32Array(0),
      z: new Float32Array(0),
      iterations: 0,
      converged: true,
      finalMeanDisplacement: 0,
    };
  }

  const { galaxy } = input;
  const radius = galaxy.radius;
  const maxIterations = config.maxIterations;

  // Massas (decisao 4) e posicoes iniciais (decisoes 2-3).
  const masses = new Float32Array(n);
  for (let i = 0; i < n; i += 1) {
    masses[i] = starMass(input.commits[i]!);
  }
  const placed = initialStarPositions(config, galaxy, input.devIds, input.commits);
  const xy = placed.xy;
  const z = placed.z0;
  const noise2 = createPerlin2D(config.seed);
  const perlinScale = Math.max(radius * config.perlinScaleFrac, 1e-6);

  // Forcas acumuladas (buffer reusado entre iteracoes).
  const forces = new Float32Array(n * 2);
  let finalMeanDisplacement = 0;
  let converged = false;
  let iterations = 0;

  for (let t = 1; t <= maxIterations; t += 1) {
    iterations = t;

    // 1. Repulsao mutua via Barnes-Hut (GU-502) — k2 do SDD (decisao 4).
    const repulsion = computeRepulsion(xy, masses, {
      theta: config.bhTheta,
      k: config.k2,
      bucketSize: config.bhBucketSize,
    });
    forces.set(repulsion);

    // 2. Atracao ao nucleo: k1 * sqrt(commits) rumo ao centro da galaxia.
    for (let i = 0; i < n; i += 1) {
      const dx = galaxy.x - xy[2 * i]!;
      const dy = galaxy.y - xy[2 * i + 1]!;
      const dist = Math.hypot(dx, dy);
      if (dist > 0) {
        const f = config.k1 * Math.sqrt(input.commits[i]!);
        forces[2 * i] = forces[2 * i]! + (f * dx) / dist;
        forces[2 * i + 1] = forces[2 * i + 1]! + (f * dy) / dist;
      }
    }

    // 3. Atracao constelacional (decisao 5): puxao ao centroide dos membros
    //    na mesma galaxia, forca k3 * (total_commits / member_count).
    for (let c = 0; c < input.constellations.length; c += 1) {
      const pull = input.constellations[c]!;
      const members = pull.members;
      if (members.length === 0) {
        continue;
      }
      let cx = 0;
      let cy = 0;
      for (let k = 0; k < members.length; k += 1) {
        const idx = members[k]!;
        cx += xy[2 * idx]!;
        cy += xy[2 * idx + 1]!;
      }
      cx /= members.length;
      cy /= members.length;
      const strength = config.k3 * pull.strength;
      for (let k = 0; k < members.length; k += 1) {
        const idx = members[k]!;
        const dx = cx - xy[2 * idx]!;
        const dy = cy - xy[2 * idx + 1]!;
        const dist = Math.hypot(dx, dy);
        if (dist > 0) {
          forces[2 * idx] = forces[2 * idx]! + (strength * dx) / dist;
          forces[2 * idx + 1] = forces[2 * idx + 1]! + (strength * dy) / dist;
        }
      }
    }

    // 4. Deriva poliglota (decisao 6): k4 * fracao rumo a galaxia secundaria,
    //    clampada a 15% da distancia ate ela.
    for (let i = 0; i < n; i += 1) {
      const galaxyIdx = input.secondaryGalaxy[i]!;
      if (galaxyIdx < 0) {
        continue;
      }
      const target = input.galaxies[galaxyIdx]!;
      const dx = target.x - xy[2 * i]!;
      const dy = target.y - xy[2 * i + 1]!;
      const dist = Math.hypot(dx, dy);
      if (dist > 0) {
        const f = clampDrift(
          config.k4 * input.secondaryFrac[i]!,
          dist,
          config.driftMaxFrac,
        );
        forces[2 * i] = forces[2 * i]! + (f * dx) / dist;
        forces[2 * i + 1] = forces[2 * i + 1]! + (f * dy) / dist;
      }
    }

    // 5. Ruido Perlin espacial (decisao 7): k5 * noise2(x/scale, y/scale),
    //    campos x/y decorrelacionados por offset fixo.
    for (let i = 0; i < n; i += 1) {
      const nx = xy[2 * i]! / perlinScale;
      const ny = xy[2 * i + 1]! / perlinScale;
      forces[2 * i] = forces[2 * i]! + config.k5 * noise2(nx, ny);
      forces[2 * i + 1] = forces[2 * i + 1]! + config.k5 * noise2(nx + NOISE_FIELD_OFFSET, ny + NOISE_FIELD_OFFSET);
    }

    // Deslocamento (decisao 8): passo sigmoide bounded com cooling linear.
    const cooling =
      maxIterations > 1
        ? 1 - ((t - 1) / (maxIterations - 1)) * (1 - config.minCooling)
        : 1;
    const step = cooling * config.stepFrac * radius;
    let sumDisplacement = 0;
    for (let i = 0; i < n; i += 1) {
      const fx = forces[2 * i]!;
      const fy = forces[2 * i + 1]!;
      const mag = Math.hypot(fx, fy);
      if (mag > 0) {
        const magnitude = step * (mag / (mag + config.forceRef));
        const dx = (magnitude * fx) / mag;
        const dy = (magnitude * fy) / mag;
        xy[2 * i] = xy[2 * i]! + dx;
        xy[2 * i + 1] = xy[2 * i + 1]! + dy;
        // z sutil (decisao 9): fracao do deslocamento planar + restauracao ao z0.
        const nx = xy[2 * i]! / perlinScale;
        const ny = xy[2 * i + 1]! / perlinScale;
        const dz =
          config.zForceFrac * magnitude * noise2(nx + NOISE_Z_OFFSET, ny + NOISE_Z_OFFSET) +
          config.zRestoreK * (placed.z0[i]! - z[i]!);
        z[i] = z[i]! + dz;
        sumDisplacement += magnitude;
      } else {
        z[i] = z[i]! + config.zRestoreK * (placed.z0[i]! - z[i]!);
        sumDisplacement += 0;
      }
    }
    finalMeanDisplacement = sumDisplacement / n;
    if (finalMeanDisplacement < config.convergenceFrac * radius) {
      converged = true;
      break;
    }
  }

  return { xy, z, iterations, converged, finalMeanDisplacement };
}

// ---------------------------------------------------------------------------
// SQL (constantes testaveis) — NENHUM limiar de forca aqui (decisao 12)
// ---------------------------------------------------------------------------

/** Galaxias posicionadas (GU-501) — origem e raio da simulacao. */
export const STARS_GALAXIES_SQL = `SELECT id, pos_x, pos_y, pos_z, radius FROM galaxies ORDER BY id`;

/** Total de devs — denominador honesto das contagens (decisao 11). */
export const STARS_TOTAL_DEVS_SQL = `SELECT count(*) AS total FROM devs`;

/** Devs sem galaxy_id (fora do contrato GU-402) — contados, nunca posicionados. */
export const STARS_NULL_GALAXY_SQL = `SELECT count(*) AS total FROM devs WHERE galaxy_id IS NULL`;

/**
 * Pagina do keyset de devs de UMA galaxia (decisao 1). `galaxy_id = $1`
 * exclui NULL por construcao (NULL = qualquer coisa e NULL em SQL).
 */
export const STARS_PAGE_SQL =
  `SELECT dev_id, commits_total, languages_percentages ` +
  `FROM devs ` +
  `WHERE galaxy_id = $1 AND dev_id > $2 ` +
  `ORDER BY dev_id LIMIT $3`;

/**
 * Memberships das estrelas da galaxia (decisao 5): LEFT JOIN com
 * constellations separa as orgs do top-N (GU-406) das demais — rows com
 * total_commits NULL sao memberships CORTADAS, contadas no relatorio.
 */
export const STARS_MEMBERSHIPS_SQL =
  `SELECT m.dev_id, m.org_id, c.total_commits, c.member_count ` +
  `FROM org_members m LEFT JOIN constellations c ON c.org_id = m.org_id ` +
  `WHERE m.dev_id = ANY($1::bigint[])`;

/** Gravacao das posicoes (decisao 10): UPDATE chunked via unnest. */
export const UPDATE_STAR_POSITIONS_SQL = `
UPDATE devs
SET pos_x = u.pos_x, pos_y = u.pos_y, pos_z = u.pos_z, updated_at = now()
FROM (
  SELECT unnest($1::bigint[]) AS dev_id,
         unnest($2::real[]) AS pos_x,
         unnest($3::real[]) AS pos_y,
         unnest($4::real[]) AS pos_z
) AS u
WHERE devs.dev_id = u.dev_id`;

// ---------------------------------------------------------------------------
// Relatorio (decisao 11 — contagens SEMPRE no log)
// ---------------------------------------------------------------------------

/** Resultado agregado do run inteiro. */
export interface SpatializeStarsResult {
  /** Galaxias com entrada em `galaxies` e devs posicionados. */
  galaxyCount: number;
  /** Galaxias com entrada mas ZERO devs (divergencia leve com o GU-501). */
  emptyGalaxyCount: number;
  /** Devs posicionados (pos_x/pos_y/pos_z gravados). */
  positioned: number;
  /** Devs com galaxy_id NULL — nunca posicionados nem fabricados. */
  devsWithoutGalaxy: number;
  /** Devs com galaxy_id fora da tabela `galaxies` (divergencia) — nao posicionados. */
  devsInUnknownGalaxies: number;
  /** Devs sem linguagem secundaria (NULL ou monolingue) — deriva 0 (decisao 6). */
  devsWithoutSecondary: number;
  /** Devs com >= 1 membership em org do top-N (constellation puxa). */
  devsWithConstellation: number;
  /** Devs com >= 1 membership em org FORA do top-N — puxao cortado, contado. */
  devsWithoutConstellation: number;
  /** Galaxias que estouraram o teto de iteracoes (regra 6 — nunca silencioso). */
  nonConvergedGalaxies: number;
  /** Soma das iteracoes (media = / galaxyCount). */
  iterationsTotal: number;
  /** Deslocamento medio final agregado, em fracao do raio da galaxia. */
  finalMeanDisplacementFrac: number;
  elapsedMs: number;
}

/** Relatorio legivel para o CLI (contagens SEMPRE ao lado — regra 6). */
export function formatStarsReport(result: SpatializeStarsResult): string {
  const lines = [
    `spatialize-stars ok (${result.galaxyCount} galaxias, ${result.positioned} devs, ${result.elapsedMs}ms)`,
    `  devs posicionados: ${result.positioned}` +
      (result.devsWithoutGalaxy > 0 ? ` (sem galaxy_id: ${result.devsWithoutGalaxy})` : '') +
      (result.devsInUnknownGalaxies > 0 ? ` (galaxia sem entrada: ${result.devsInUnknownGalaxies})` : ''),
    `  galaxias: ${result.galaxyCount} processadas` +
      (result.emptyGalaxyCount > 0 ? ` (${result.emptyGalaxyCount} vazias)` : ''),
    `  deriva poliglota: ${result.devsWithoutSecondary} sem linguagem secundaria (deriva 0)`,
    `  constelacao: ${result.devsWithConstellation} com puxao, ` +
      `${result.devsWithoutConstellation} com membership fora do top-N (sem puxao)`,
    `  convergencia: ${result.nonConvergedGalaxies} galaxias no teto ` +
      `(media ${result.galaxyCount > 0 ? (result.iterationsTotal / result.galaxyCount).toFixed(1) : 0} iteracoes; ` +
      `deslocamento medio final ${(result.finalMeanDisplacementFrac * 100).toFixed(2)}% do raio)`,
  ];
  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// Fluxo principal (decisoes 1, 10 e 11)
// ---------------------------------------------------------------------------

export interface SpatializeStarsOptions {
  pool: {
    connect(): Promise<PoolClient>;
  };
  /** Constantes das forcas (default DEFAULT_FORCE_CONFIG; CLI sobrescreve por env/flags). */
  config?: ForceConfig;
  /** Tamanho da pagina do keyset por galaxia (default SPATIALIZE_STARS_PAGE_SIZE). */
  pageSize?: number;
  log?: (message: string) => void;
}

interface GalaxyRowRaw {
  id: string;
  pos_x: number | string;
  pos_y: number | string;
  pos_z: number | string;
  radius: number | string;
}

interface StarRowRaw {
  dev_id: string | number;
  commits_total: string | number;
  languages_percentages: Record<string, number> | null;
}

interface MembershipRowRaw {
  dev_id: string | number;
  org_id: string | number;
  total_commits: string | number | null;
  member_count: string | number | null;
}

function toSafeNonNegativeInteger(value: string | number, field: string): number {
  const number = typeof value === 'string' ? Number(value) : value;
  if (!Number.isSafeInteger(number) || number < 0) {
    throw new TypeError(
      `valor corrompido em ${field}: ${JSON.stringify(value)} ` +
        '(esperado inteiro seguro >= 0) — build abortado, nunca metrica inventada',
    );
  }
  return number;
}

function toFiniteNumber(value: string | number, field: string): number {
  const number = typeof value === 'string' ? Number(value) : value;
  if (!Number.isFinite(number)) {
    throw new TypeError(`valor corrompido em ${field}: ${JSON.stringify(value)} (esperado numero finito)`);
  }
  return number;
}

/** Indice de devId num array u32 ORDENADO ascendente (busca binaria); -1 se ausente. */
function binarySearch(sorted: Uint32Array, target: number): number {
  let lo = 0;
  let hi = sorted.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const value = sorted[mid]!;
    if (value === target) {
      return mid;
    }
    if (value < target) {
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return -1;
}

/** Acumulador SoA com crescimento por dobragem (decisao 1 — sem lista por estrela). */
class StarBuffers {
  // Tipos explicitos `Uint32Array` (= <ArrayBufferLike>): o construtor infere
  // <ArrayBuffer> e os grow* devolvem <ArrayBufferLike> — a anotacao os
  // unifica (TS 5.7 typed-array generics).
  devIds: Uint32Array = new Uint32Array(1 << 16);
  commits: Float32Array = new Float32Array(1 << 16);
  secondaryGalaxy: Int32Array = new Int32Array(1 << 16);
  secondaryFrac: Float32Array = new Float32Array(1 << 16);
  length = 0;

  ensure(extra: number): void {
    const needed = this.length + extra;
    if (needed <= this.devIds.length) {
      return;
    }
    let next = this.devIds.length * 2;
    while (next < needed) {
      next *= 2;
    }
    this.devIds = growU32(this.devIds, next);
    this.commits = growF32(this.commits, next);
    this.secondaryGalaxy = growI32(this.secondaryGalaxy, next);
    this.secondaryFrac = growF32(this.secondaryFrac, next);
  }

  push(devId: number, commitsTotal: number, secondary: number, secondaryFrac: number): void {
    this.devIds[this.length] = devId;
    this.commits[this.length] = commitsTotal;
    this.secondaryGalaxy[this.length] = secondary;
    this.secondaryFrac[this.length] = secondaryFrac;
    this.length += 1;
  }
}

function growU32(src: Uint32Array, size: number): Uint32Array {
  const next = new Uint32Array(size);
  next.set(src);
  return next;
}

function growI32(src: Int32Array, size: number): Int32Array {
  const next = new Int32Array(size);
  next.set(src);
  return next;
}

function growF32(src: Float32Array, size: number): Float32Array {
  const next = new Float32Array(size);
  next.set(src);
  return next;
}

/**
 * Posiciona todas as estrelas (aceites #1-#7): le as galaxias do GU-501,
 * simula uma galaxia por vez (decisao 1) e grava devs.pos_* em chunks
 * (decisao 10). Idempotente por sobrescrita: re-run nao duplica nem desloca
 * sem motivo — o mesmo banco produz as mesmas posicoes (aceite #4, testado
 * bit a bit na funcao pura e com folga de REAL no PG). Registra
 * pipeline_runs (stage 'spatialize-stars', target 'devs').
 */
export async function spatializeStars(options: SpatializeStarsOptions): Promise<SpatializeStarsResult> {
  const log = options.log ?? (() => {});
  const config = options.config ?? DEFAULT_FORCE_CONFIG;
  const pageSize = options.pageSize ?? SPATIALIZE_STARS_PAGE_SIZE;
  if (!Number.isInteger(pageSize) || pageSize < 1) {
    throw new RangeError(`pageSize invalido: ${pageSize}`);
  }
  const startedAt = Date.now();
  const runStartedAt = new Date();

  const client = await options.pool.connect();
  try {
    await client.query(INSERT_RUN_RUNNING_SQL, [
      SPATIALIZE_STARS_STAGE,
      SPATIALIZE_STARS_TARGET,
      runStartedAt,
    ]);

    // Galaxias posicionadas pelo GU-501 (origem e raio de cada simulacao).
    const galaxiesResult = await client.query<GalaxyRowRaw>(STARS_GALAXIES_SQL);
    const galaxyPoints: GalaxyPoint[] = [];
    const galaxyIndexById = new Map<string, number>();
    const galaxyRecords: Array<{ id: string; x: number; y: number; z: number; radius: number }> = [];
    for (const row of galaxiesResult.rows) {
      const point = { x: toFiniteNumber(row.pos_x, `pos_x da galaxia ${row.id}`), y: toFiniteNumber(row.pos_y, `pos_y da galaxia ${row.id}`) };
      const radius = toFiniteNumber(row.radius, `radius da galaxia ${row.id}`);
      if (radius < 0) {
        throw new TypeError(`radius negativo na galaxia ${row.id}: ${radius}`);
      }
      galaxyIndexById.set(row.id, galaxyPoints.length);
      galaxyPoints.push(point);
      galaxyRecords.push({
        id: row.id,
        ...point,
        z: toFiniteNumber(row.pos_z, `pos_z da galaxia ${row.id}`),
        radius,
      });
    }

    // Denominadores honestos (decisao 11).
    const totalResult = await client.query<{ total: string }>(STARS_TOTAL_DEVS_SQL);
    const totalDevs = toSafeNonNegativeInteger(totalResult.rows[0]?.total ?? '0', 'total de devs');
    const nullResult = await client.query<{ total: string }>(STARS_NULL_GALAXY_SQL);
    const devsWithoutGalaxy = toSafeNonNegativeInteger(nullResult.rows[0]?.total ?? '0', 'devs sem galaxy_id');

    let positioned = 0;
    let devsWithoutSecondary = 0;
    let devsWithConstellation = 0;
    let devsWithoutConstellation = 0;
    let nonConvergedGalaxies = 0;
    let emptyGalaxyCount = 0;
    let iterationsTotal = 0;
    let meanDisplacementFracSum = 0;

    for (const galaxy of galaxyRecords) {
      // ---- streaming dos devs da galaxia (decisao 1) -----------------------
      // Keyset: pagina parcial = fim (economiza o probe de terminacao no caso
      // comum; galaxias com contagem exatamente multipla de pageSize fazem 1
      // probe — contagem no relatorio e honesta, nada e cortado em silencio).
      const buffers = new StarBuffers();
      let cursor = 0;
      const consumePage = (rows: StarRowRaw[]): void => {
        buffers.ensure(rows.length);
        for (const row of rows) {
          const devId = toSafeNonNegativeInteger(row.dev_id, `dev_id da galaxia ${galaxy.id}`);
          const commitsTotal = toSafeNonNegativeInteger(
            row.commits_total,
            `commits_total do dev ${row.dev_id} da galaxia ${galaxy.id}`,
          );
          let secondary = -1;
          let secondaryFrac = 0;
          const languages = row.languages_percentages;
          if (languages !== null && typeof languages === 'object') {
            let best = 0;
            for (const [language, frac] of Object.entries(languages)) {
              if (language !== galaxy.id && frac > best) {
                best = frac;
                const galaxyIdx = galaxyIndexById.get(language);
                if (galaxyIdx !== undefined) {
                  secondary = galaxyIdx;
                  secondaryFrac = frac;
                }
              }
            }
          }
          if (secondary < 0) {
            devsWithoutSecondary += 1;
          }
          buffers.push(devId, commitsTotal, secondary, secondaryFrac);
        }
      };
      for (;;) {
        const pageResult = await client.query<StarRowRaw>(STARS_PAGE_SQL, [galaxy.id, cursor, pageSize]);
        const rows = pageResult.rows;
        if (rows.length === 0) {
          break;
        }
        const lastDevId = toSafeNonNegativeInteger(rows[rows.length - 1]!.dev_id, `dev_id da galaxia ${galaxy.id}`);
        consumePage(rows);
        if (rows.length < pageSize) {
          // Pagina parcial: fim da galaxia, sem probe extra.
          break;
        }
        cursor = lastDevId;
      }

      const n = buffers.length;
      if (n === 0) {
        emptyGalaxyCount += 1;
        log(`galaxia '${galaxy.id}': 0 devs (vazia) — sem posicoes a gravar`);
        continue;
      }

      // ---- memberships (decisao 5): orgs do top-N puxam, as demais contam --
      const devIds = buffers.devIds.slice(0, n);
      const constellationsByOrg = new Map<number, { strength: number; devIds: number[] }>();
      const withConstellation = new Uint8Array(n);
      const withoutConstellation = new Uint8Array(n);
      for (let offset = 0; offset < n; offset += pageSize) {
        const chunk = Array.from(devIds.subarray(offset, offset + pageSize));
        const membersResult = await client.query<MembershipRowRaw>(STARS_MEMBERSHIPS_SQL, [chunk]);
        for (const row of membersResult.rows) {
          const devId = toSafeNonNegativeInteger(row.dev_id, 'dev_id do membership');
          const starIndex = binarySearch(devIds, devId);
          if (starIndex < 0) {
            throw new Error(
              `corrupcao detectada: membership do dev ${devId} sem estrela na galaxia ` +
                `'${galaxy.id}' (single-writer: mismatch e bug)`,
            );
          }
          if (row.total_commits === null || row.member_count === null) {
            // Org fora do top-N do GU-406: membership cortada — contada (regra 6).
            withoutConstellation[starIndex] = 1;
            continue;
          }
          withConstellation[starIndex] = 1;
          const orgId = toSafeNonNegativeInteger(row.org_id, 'org_id do membership');
          let entry = constellationsByOrg.get(orgId);
          if (entry === undefined) {
            const memberCount = toSafeNonNegativeInteger(row.member_count, `member_count da org ${orgId}`);
            const totalCommits = toSafeNonNegativeInteger(row.total_commits, `total_commits da org ${orgId}`);
            entry = {
              // A massa compartilhada por membro (decisao 5).
              strength: memberCount > 0 ? totalCommits / memberCount : 0,
              devIds: [],
            };
            constellationsByOrg.set(orgId, entry);
          }
          entry.devIds.push(devId);
        }
      }
      // Ordem deterministica dos puxoes: org_id ASC (decisao 5).
      const constellations = [...constellationsByOrg.entries()]
        .sort((a, b) => a[0] - b[0])
        .map(([, entry]) => {
          entry.devIds.sort((a, b) => a - b);
          const members = new Uint32Array(entry.devIds.length);
          for (let k = 0; k < entry.devIds.length; k += 1) {
            const index = binarySearch(devIds, entry.devIds[k]!);
            if (index < 0) {
              throw new Error(`corrupcao detectada: membro da org sem estrela na galaxia '${galaxy.id}'`);
            }
            members[k] = index;
          }
          return { strength: entry.strength, members };
        });

      let withCount = 0;
      let withoutCount = 0;
      for (let i = 0; i < n; i += 1) {
        withCount += withConstellation[i]!;
        withoutCount += withoutConstellation[i]!;
      }
      devsWithConstellation += withCount;
      devsWithoutConstellation += withoutCount;

      // ---- simulacao (aceites #1-#7) ---------------------------------------
      const result = simulateGalaxyForces(config, {
        galaxy,
        devIds,
        commits: buffers.commits.slice(0, n),
        secondaryGalaxy: buffers.secondaryGalaxy.slice(0, n),
        secondaryFrac: buffers.secondaryFrac.slice(0, n),
        constellations,
        galaxies: galaxyPoints,
      });
      if (!result.converged) {
        nonConvergedGalaxies += 1;
      }
      iterationsTotal += result.iterations;
      meanDisplacementFracSum += galaxy.radius > 0 ? result.finalMeanDisplacement / galaxy.radius : 0;

      // ---- gravacao em chunks (decisao 10) ---------------------------------
      for (let offset = 0; offset < n; offset += SPATIALIZE_STARS_UPDATE_CHUNK) {
        const size = Math.min(SPATIALIZE_STARS_UPDATE_CHUNK, n - offset);
        const devChunk: number[] = [];
        const xChunk: number[] = [];
        const yChunk: number[] = [];
        const zChunk: number[] = [];
        for (let k = 0; k < size; k += 1) {
          const star = offset + k;
          devChunk.push(devIds[star]!);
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
          `deslocamento medio final ${(result.finalMeanDisplacement / galaxy.radius * 100).toFixed(2)}% do raio)`,
      );
    }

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
    client.release();
  }
}
