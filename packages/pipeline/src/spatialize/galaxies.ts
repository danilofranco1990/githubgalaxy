// Posicionamento fixo das galaxias em espiral logaritmica — GU-501 (L5-01).
//
// Deriva a posicao e o raio de CADA galaxia a partir de devs.galaxy_id (nome
// bruto da linguagem, 'unknown' ou 'mixed' — GU-402) e persiste em `galaxies`
// (migration 014). O writer do manifest (GU-604) le esta tabela.
//
// SDD Secao 5: "As galaxias tem posicoes fixas no espaco. Nao se movem entre
// snapshots. Sua disposicao no universo segue uma espiral logaritmica".
//
// DECISOES CENTRAIS (brief GU-501; evidencia em GU-501/summary.md):
//
//  1. ID ESTAVEL (aceite #2): o id da galaxia e devs.galaxy_id bruto — o nome
//     de linguagem Linguist, 'unknown' ou 'mixed' (GU-402 decidiu: galaxy_id
//     e TEXT livre; o mapeamento para as 12 chaves da paleta e do manifest
//     writer GU-604, nao da classificacao). Nomes Linguist sao estaveis entre
//     builds; a posicao e FUNCAO PURA do id (D2-D4), nunca da ordem de um
//     array — o manifest pode reordenar entradas sem mover galaxia nenhuma.
//
//  2. HASH (aceite #2): FNV-1a de 64 bits REAPROVEITADA de sync-repos.ts
//     (GU-304 usa a mesma funcao para a orbita deterministica dos planetas —
//     uma so fonte de hash estavel no pipeline). O FNV-1a CRU tem avalanche
//     fraca para strings curtas com prefixos comuns (medido: chi2 8736 para
//     'Lang N' sequenciais, 167/231 para ~470 nomes de linguagem reais vs
//     critico 123) — entao `galaxyHash64` aplica o finalizer murmur-style
//     sobre o FNV-1a (chi2 ~114, ZERO colisoes no grid 1000x1000). `angle`
//     vem de galaxyHash64(id) e `radius` de galaxyHash64('r:' + id): duas
//     avaliacoes independentes — fracoes decorrelacionadas por construcao.
//
//  3. ESPIRAL LOGARITMICA (aceite #1): theta = angle * 2*pi*TURNS (2,5 voltas)
//     e r = R_MIN * RATIO^radius (RATIO = 6) — o raio cresce EXPONENCIALMENTE
//     com o angulo, que e a definicao da espiral logaritmica (passo radial
//     proporcional ao proprio raio; pontos vizinhos no angulo tem raios
//     proximos, entao a espiral separa os pontos por construcao). z = disco
//     fino centralizado (mesma filosofia do sintetico, synthetic.ts:266).
//
//  4. RAIO DA GALAXIA (aceite #3): radius = GALAXY_RADIUS_MIN +
//     GALAXY_RADIUS_SCALE * sqrt(dev_count) — densidade superficial constante
//     (mesma formula de escala do gerador sintetico, synthetic.ts:278; la o
//     peso, aqui o dev_count REAL). dev_count x4 -> (radius - MIN) x2. A base
//     MIN garante que uma galaxia pequena nao vire um ponto; a escala 0,25
//     calibra para 30M devs: a maior galaxia (~7M devs, JavaScript ~22%)
//     fica com raio ~760.
//
//  5. 'unknown' NA PERIFERIA (aceite #4, ADR-atribuicao-de-linguagem): a
//     galaxia cinza fica num anel FORA de todas as normais: raio =
//     R_MAX_EFETIVO * (1 + UNKNOWN_OFFSET_FRAC), onde R_MAX_EFETIVO e o maior
//     raio efetivo (pos-resolucao de colisoes) das galaxias normais — a
//     periferia e relativa ao conjunto real, nao uma constante que o backfill
//     pode estourar. Angulo/z do hash, como qualquer galaxia.
//
//  6. ZONA MISTA (aceite #5): entrada PROPIA na tabela com id 'mixed' (GU-402
//     grava 'mixed' como galaxy_id dos devs do halo cromatico; sem entrada na
//     tabela o aceite "ocupa o espaco entre galaxias" nao tem ponto/raio para
//     ser verificado). Posicao na ORIGEM — o "espaco entre as galaxias" — com
//     raio = maior raio normal (halo cromatico do ADR). A colisao com normais
//     e excluida POR CONSTRUCAO: R_MIN dinamico = max(BASE,
//     (r_max + raio_mixed) * CLEARANCE), entao a galaxia normal mais interna
//     esta a >= 1,2x (r_max + raio_mixed) do centro — sempre > soma dos raios.
//
//  7. NAO-SOBREPOSICAO (aceite #6): alem das garantias construtivas (D5/D6),
//     `resolveGalaxyOverlaps` aplica empurroes RADIAIS deterministicos (so o
//     raio muda; angulo e z ficam) ate o fixpoint, com margem de folga. No
//     conjunto real (12 principais) nenhum empurrao ocorre — as posicoes sao
//     exatamente f(id). Empurroes so aparecem em conjuntos grandes ou extremos
//     (linguagem nova com massa enorme) e sao contados no relatorio (regra 6
//     — nada sai em silencio). Se nao convergir em MAX_ITERATIONS, ERRO — o
//     build aborta em vez de publicar galaxia sobreposta.
//
//  8. FRONTEIRA DE DOMINIO: dev_count/total_commits do GROUP BY sao validados
//     como inteiros seguros >= 0 (mesma fronteira dos classificadores); devs
//     com galaxy_id NULL (fora do contrato GU-402) sao CONTADOS em
//     devsWithoutGalaxy — nunca fabricar 'unknown' para eles (regra 7).
//
//  9. REGRA INVIOLAVEL #2: nenhum limiar de geometria (escala, voltas, raios,
//     margem, offset) vaza para as SQLs — elas so leem/gravam colunas. Os
//     parametros configurados chegam das opcoes do TS, nunca do SQL.
//
//  Concorrencia: single-writer (pipeline local, um processo por vez — mesma
//  premissa de todos os classificadores). Substituicao atomica DELETE+INSERT.
//  Sem cursor/keyset: a fonte e um GROUP BY unico (~200-1000 linhas).

import type { PoolClient } from 'pg';
import { fnv1a64 } from '../aggregate/sync-repos.js';
import { INSERT_RUN_DONE_SQL, INSERT_RUN_RUNNING_SQL } from '../classify/stars.js';

export { INSERT_RUN_DONE_SQL, INSERT_RUN_RUNNING_SQL };

/** Stage + target do run em pipeline_runs (chave de auditoria). */
export const SPATIALIZE_GALAXIES_STAGE = 'spatialize-galaxies';
export const SPATIALIZE_GALAXIES_TARGET = 'galaxies';

/** Ids reservados: nao sao linguagens, sao estados (ADR-atribuicao-de-linguagem). */
export const UNKNOWN_GALAXY_ID = 'unknown';
export const MIXED_GALAXY_ID = 'mixed';

// ---------------------------------------------------------------------------
// Parametros da geometria (decisoes 3-7 — moram AQUI, nunca no SQL)
// ---------------------------------------------------------------------------

/** Raio da galaxia = MIN + SCALE * sqrt(dev_count) — densidade superficial constante (decisao 4). */
export const GALAXY_RADIUS_MIN = 100;
export const GALAXY_RADIUS_SCALE = 0.25;

/** Voltas da espiral logaritmica: theta = angle * 2*pi*TURNS (decisao 3). */
export const GALAXY_SPIRAL_TURNS = 2.5;
/** Raio da espiral mais interno (calibrado: >= 2,4x o raio maximo de galaxia + folga). */
export const GALAXY_SPIRAL_R_MIN = 2000;
/** r = R_MIN * RATIO^radius — r em [R_MIN, R_MIN*RATIO] (decisao 3). */
export const GALAXY_SPIRAL_RATIO = 6;
/** R_MIN dinamico = max(BASE, (r_max + raio_mixed) * CLEARANCE) — colisao mixed x normal (decisao 6). */
export const GALAXY_SPIRAL_CLEARANCE = 1.2;
/** Espessura do disco de galaxias: z em [-Z_SPREAD/2, +Z_SPREAD/2] (decisao 3). */
export const GALAXY_Z_SPREAD = 120;

/** 'unknown' fica em R_MAX_EFETIVO * (1 + OFFSET_FRAC) — periferia (decisao 5). */
export const GALAXY_UNKNOWN_OFFSET_FRAC = 0.15;
/** Raio da zona mista = fator * maior raio normal (decisao 6). */
export const GALAXY_MIXED_RADIUS_FACTOR = 1.0;
/** Folga entre esferas na resolucao de colisoes (decisao 7). */
export const GALAXY_OVERLAP_MARGIN = 120;
/** Teto de iteracoes da resolucao — acima disso, ERRO (decisao 7). */
export const GALAXY_COLLISION_MAX_ITERATIONS = 64;

// ---------------------------------------------------------------------------
// Pure: hash e posicao (decisoes 2 e 3 — aceite #2: id -> ponto, sempre)
// ---------------------------------------------------------------------------

/** Duas fracoes em [0,1) do hash do id (angulo e raio decorrelacionados). */
export interface GalaxyHashFractions {
  /** Fração para o angulo da espiral (0..1). */
  angle: number;
  /** Fracao para o raio da espiral (0..1). */
  radius: number;
}

/**
 * FNV-1a 64-bit (de sync-repos, GU-304) + finalizer murmur-style (avalanche).
 * O FNV-1a cru espalha MAL strings curtas com prefixos comuns (medido: chi2
 * 8736 para 'Lang 1'..'Lang 471'; 167/231 para nomes de linguagem reais vs
 * critico 123 em 99 gl) — o finalizer leva a chi2 ~114 e zero colisoes num
 * grid 1000x1000 de ~470 pontos. Deterministico e estavel entre builds.
 */
export function galaxyHash64(input: string): bigint {
  let hash = fnv1a64(input);
  hash ^= hash >> 33n;
  hash = (hash * 0xff51afd7ed558ccdn) & 0xffffffffffffffffn;
  hash ^= hash >> 33n;
  hash = (hash * 0xc4ceb9fe1a85ec53n) & 0xffffffffffffffffn;
  hash ^= hash >> 33n;
  return hash;
}

/**
 * Fracoes deterministicas do id (decisao 2). Duas avaliacoes INDEPENDENTES
 * do hash (a segunda com prefixo 'r:') — fracoes decorrelacionadas por
 * construcao, sem agrupamento de angulos.
 */
export function galaxyHashFractions(id: string): GalaxyHashFractions {
  const angleHash = galaxyHash64(id);
  const radiusHash = galaxyHash64(`r:${id}`);
  return {
    angle: Number(angleHash & 0xffffffffn) / 0x1_0000_0000,
    radius: Number(radiusHash & 0xffffffffn) / 0x1_0000_0000,
  };
}

/** Ponto na espiral logaritmica: theta = angle*2*pi*TURNS, r = R_MIN*RATIO^radius. */
export function galaxySpiralPosition(id: string, spiralRMin: number): [number, number, number] {
  const { angle, radius } = galaxyHashFractions(id);
  const theta = angle * 2 * Math.PI * GALAXY_SPIRAL_TURNS;
  const r = spiralRMin * Math.pow(GALAXY_SPIRAL_RATIO, radius);
  const z = (radius - 0.5) * GALAXY_Z_SPREAD;
  return [r * Math.cos(theta), r * Math.sin(theta), z];
}

/** Ponto num anel de raio FIXO (usado na periferia do 'unknown' — decisao 5). */
export function galaxyRingPosition(id: string, radius: number): [number, number, number] {
  const { angle, radius: spreadFrac } = galaxyHashFractions(id);
  const theta = angle * 2 * Math.PI * GALAXY_SPIRAL_TURNS;
  const z = (spreadFrac - 0.5) * GALAXY_Z_SPREAD;
  return [radius * Math.cos(theta), radius * Math.sin(theta), z];
}

/** Raio da galaxia (decisao 4): densidade superficial constante em sqrt(dev_count). */
export function galaxyRadius(devCount: number): number {
  const count = Number.isFinite(devCount) && devCount > 0 ? devCount : 0;
  return GALAXY_RADIUS_MIN + GALAXY_RADIUS_SCALE * Math.sqrt(count);
}

// ---------------------------------------------------------------------------
// Pure: layout completo + resolucao de colisoes (aceites #4, #5 e #6)
// ---------------------------------------------------------------------------

/** Grupo de devs por galaxia (uma linha do GROUP BY). */
export interface GalaxyGroup {
  /** devs.galaxy_id bruto ('TypeScript', 'unknown', 'mixed'). */
  id: string;
  devCount: number;
  totalCommits: number;
}

/** Galaxia posicionada, persistida em `galaxies` (contrato com o GU-604). */
export interface PlacedGalaxy {
  /** devs.galaxy_id bruto — chave estavel. */
  id: string;
  /** Mesmo valor do id (nome bruto; a paleta de cores e do GU-604). */
  name: string;
  /** NULL: a cor da paleta so e resolvida no manifest writer (GU-604). */
  color: string | null;
  position: [number, number, number];
  radius: number;
  devCount: number;
  totalCommits: number;
}

/** Contagens da resolucao de colisoes (regra 6 — empurroes nunca silenciosos). */
export interface OverlapStats {
  /** Pares colidentes na primeira varredura (empurrados). */
  overlapsResolved: number;
  /** Iteracoes ate o fixpoint (1 = nenhum par colidiu). */
  iterations: number;
}

/** Soma dos raios das duas esferas mais a margem. */
function overlapThreshold(a: PlacedGalaxy, b: PlacedGalaxy, margin: number): number {
  return a.radius + b.radius + margin;
}

function distance3d(a: readonly [number, number, number], b: readonly [number, number, number]): number {
  const dx = a[0] - b[0];
  const dy = a[1] - b[1];
  const dz = a[2] - b[2];
  return Math.sqrt(dx * dx + dy * dy + dz * dz);
}

function radialOf(position: readonly [number, number, number]): number {
  return Math.sqrt(position[0] * position[0] + position[1] * position[1]);
}

/**
 * Empurra `galaxy` radialmente para fora (angulo e z fixos). Na origem (raio
 * planar 0 — o 'mixed' no centro) a direcao vem do proprio hash do id:
 * deterministica, como qualquer posicao deste modulo.
 */
function pushOutward(galaxy: PlacedGalaxy, delta: number): void {
  const currentR = radialOf(galaxy.position);
  if (currentR <= 0) {
    const direction = galaxyRingPosition(galaxy.id, 1);
    const targetR = delta > 0 ? delta : 1;
    galaxy.position = [direction[0] * targetR, direction[1] * targetR, direction[2]];
    return;
  }
  const factor = (currentR + delta) / currentR;
  galaxy.position = [
    galaxy.position[0] * factor,
    galaxy.position[1] * factor,
    galaxy.position[2],
  ];
}

/**
 * Resolucao deterministica de colisoes (decisao 7 — aceite #6): varre todos os
 * pares em ordem de id e empurra radialmente para fora o de MAIOR id ate
 * nenhuma esfera se sobrepor (com margem). Empurrao so altera o raio — a
 * posicao base f(id) e preservada quando nao ha colisao. Nao-convergencia em
 * MAX_ITERATIONS e erro (build abortado, nunca galaxia sobreposta publicada).
 */
export function resolveGalaxyOverlaps(
  galaxies: readonly PlacedGalaxy[],
  options: { margin?: number; maxIterations?: number } = {},
): { galaxies: PlacedGalaxy[]; stats: OverlapStats } {
  const margin = options.margin ?? GALAXY_OVERLAP_MARGIN;
  const maxIterations = options.maxIterations ?? GALAXY_COLLISION_MAX_ITERATIONS;
  if (!Number.isFinite(margin) || margin < 0) {
    throw new RangeError(`margin invalida: ${margin}`);
  }
  if (!Number.isInteger(maxIterations) || maxIterations < 1) {
    throw new RangeError(`maxIterations invalido: ${maxIterations}`);
  }

  const placed = galaxies.map((galaxy) => ({ ...galaxy, position: [...galaxy.position] as [number, number, number] }));
  // Ordem deterministica da resolucao: por id (empurra sempre o de maior id).
  placed.sort((a, b) => a.id.localeCompare(b.id));

  let overlapsResolved = 0;
  let iterations = 0;
  for (;;) {
    iterations += 1;
    if (iterations > maxIterations) {
      throw new RangeError(
        `resolucao de colisoes nao convergiu em ${maxIterations} iteracoes ` +
          `(${overlapsResolved} pares empurrados) — build abortado, nunca galaxia sobreposta`,
      );
    }
    let resolvedThisPass = 0;
    for (let i = 0; i < placed.length; i += 1) {
      const a = placed[i]!;
      for (let j = i + 1; j < placed.length; j += 1) {
        const b = placed[j]!;
        const dist = distance3d(a.position, b.position);
        const overlap = overlapThreshold(a, b, margin) - dist;
        if (overlap <= 0) {
          continue;
        }
        resolvedThisPass += 1;
        // Empurra o de maior id (ordem lexicografica estavel) por overlap+margem.
        const loser = b.id > a.id ? b : a;
        pushOutward(loser, overlap + margin);
      }
    }
    if (resolvedThisPass === 0) {
      return { galaxies: placed, stats: { overlapsResolved, iterations } };
    }
    overlapsResolved += resolvedThisPass;
  }
}

/** Resultado do layout — posicoes e contagens honestas (regra 6). */
export interface GalaxyLayout {
  galaxies: PlacedGalaxy[];
  /** Devs agregados em galaxias (soma dos dev_count). */
  totalDevs: number;
  /** Devs da galaxia 'unknown' (periferia). */
  unknownDevs: number;
  /** Devs da zona mista (centro). */
  mixedDevs: number;
  /** Maior raio efetivo entre as galaxias normais (base da periferia, decisao 5). */
  maxNormalRadius: number;
  /** Pares empurrados na resolucao de colisoes. */
  overlapsResolved: number;
  /** Iteracoes da resolucao (1 = sem colisoes). */
  collisionIterations: number;
}

export interface BuildGalaxyLayoutOptions {
  /** Escala do raio (default GALAXY_RADIUS_SCALE). */
  radiusScale?: number;
  /** Margem de folga da resolucao (default GALAXY_OVERLAP_MARGIN). */
  margin?: number;
}

/**
 * Constroi o layout completo (decisoes 3-7). Pura e deterministica: a mesma
 * lista de grupos produz exatamente as mesmas posicoes — o teste do aceite #6
 * compara duas execucoes.
 */
export function buildGalaxyLayout(
  groups: readonly GalaxyGroup[],
  options: BuildGalaxyLayoutOptions = {},
): GalaxyLayout {
  const radiusScale = options.radiusScale ?? GALAXY_RADIUS_SCALE;
  if (!Number.isFinite(radiusScale) || radiusScale <= 0) {
    throw new RangeError(`radiusScale invalido: ${radiusScale}`);
  }
  const margin = options.margin ?? GALAXY_OVERLAP_MARGIN;

  const normals: PlacedGalaxy[] = [];
  let unknown: GalaxyGroup | null = null;
  let mixed: GalaxyGroup | null = null;
  let totalDevs = 0;
  for (const group of groups) {
    totalDevs += group.devCount;
    if (group.id === UNKNOWN_GALAXY_ID) {
      unknown = group;
      continue;
    }
    if (group.id === MIXED_GALAXY_ID) {
      mixed = group;
      continue;
    }
    normals.push({
      id: group.id,
      name: group.id,
      color: null,
      position: [0, 0, 0], // preenchido abaixo
      radius: GALAXY_RADIUS_MIN + radiusScale * Math.sqrt(group.devCount),
      devCount: group.devCount,
      totalCommits: group.totalCommits,
    });
  }

  // Raios prontos -> raio maximo das normais (decisao 4; base da zona mista e periferia).
  const maxNormalRadius = normals.reduce((max, galaxy) => Math.max(max, galaxy.radius), 0);
  const mixedRadius = GALAXY_MIXED_RADIUS_FACTOR * maxNormalRadius;

  // R_MIN dinamico (decisao 6): a galaxia normal mais interna fica a >= CLEARANCE
  // vezes (maxNormalRadius + mixedRadius) do centro — a zona mista nunca colide.
  const spiralRMin = Math.max(
    GALAXY_SPIRAL_R_MIN,
    (maxNormalRadius + mixedRadius) * GALAXY_SPIRAL_CLEARANCE,
  );
  const spiralRMax = spiralRMin * GALAXY_SPIRAL_RATIO;

  for (const galaxy of normals) {
    galaxy.position = galaxySpiralPosition(galaxy.id, spiralRMin);
  }

  const placed: PlacedGalaxy[] = [...normals];
  if (mixed !== null) {
    placed.push({
      id: MIXED_GALAXY_ID,
      name: MIXED_GALAXY_ID,
      color: null,
      position: [0, 0, 0], // o espaco entre as galaxias (decisao 6)
      radius: mixedRadius,
      devCount: mixed.devCount,
      totalCommits: mixed.totalCommits,
    });
  }
  if (unknown !== null) {
    placed.push({
      id: UNKNOWN_GALAXY_ID,
      name: UNKNOWN_GALAXY_ID,
      color: null,
      position: [0, 0, 0], // preenchido abaixo
      radius: GALAXY_RADIUS_MIN + radiusScale * Math.sqrt(unknown.devCount),
      devCount: unknown.devCount,
      totalCommits: unknown.totalCommits,
    });
  }

  // Posicao base de todos -> resolucao de colisoes (decisao 7).
  for (const galaxy of placed) {
    if (galaxy.id === MIXED_GALAXY_ID) {
      continue; // origem — coberto pela garantia construtiva da decisao 6
    }
    if (galaxy.id === UNKNOWN_GALAXY_ID) {
      // Periferia RELATIVA ao conjunto: anel alem da maior galaxia (decisao 5).
      const peripheryRadius = spiralRMax * (1 + GALAXY_UNKNOWN_OFFSET_FRAC);
      galaxy.position = galaxyRingPosition(galaxy.id, peripheryRadius);
    }
  }

  // A resolucao roda depois do posicionamento base (ela cobre ate o caso em que
  // empurroes entre normais levam uma delas alem de R_MAX — o unknown acompanha
  // os raios efetivos, nao os nominais).
  const resolved = resolveGalaxyOverlaps(placed, { margin });

  const resolvedUnknown = resolved.galaxies.find((galaxy) => galaxy.id === UNKNOWN_GALAXY_ID) ?? null;
  const unknownDevs = resolvedUnknown?.devCount ?? 0;
  const mixedDevs = mixed?.devCount ?? 0;

  return {
    galaxies: resolved.galaxies,
    totalDevs,
    unknownDevs,
    mixedDevs,
    maxNormalRadius,
    overlapsResolved: resolved.stats.overlapsResolved,
    collisionIterations: resolved.stats.iterations,
  };
}

// ---------------------------------------------------------------------------
// SQL (constantes testaveis) — NENHUM limiar de geometria aqui (decisao 9)
// ---------------------------------------------------------------------------

/**
 * Grupo de devs por galaxia: contagem e soma de commits (a fatia ja passou por
 * opt-out, GU-404). Sem filtro: devs com galaxy_id NULL sao tratados no TS
 * (contados em devsWithoutGalaxy, regra 6).
 */
export const GALAXIES_GROUP_SQL =
  `SELECT galaxy_id, count(*) AS dev_count, sum(commits_total) AS total_commits ` +
  `FROM devs GROUP BY galaxy_id ORDER BY galaxy_id`;

/** Substituicao atomica (mesmo contrato dos classificadores): DELETE + INSERT. */
export const DELETE_GALAXIES_SQL = `DELETE FROM galaxies`;

/**
 * INSERT multi-row (chunk de ate 1000 por statement — 9 colunas x 1000 = 9000
 * parametros, folgado para o limite de 65535 do pg). `color` e NULL: a paleta
 * e do manifest writer (GU-604). `updated_at` cai no default now().
 */
export const INSERT_GALAXIES_SQL =
  `INSERT INTO galaxies (id, name, color, pos_x, pos_y, pos_z, radius, ` +
  `dev_count, total_commits) VALUES `;

// ---------------------------------------------------------------------------
// Relatorio
// ---------------------------------------------------------------------------

export interface SpatializeGalaxiesResult {
  /** Galaxias emitidas (linhas gravadas). */
  galaxyCount: number;
  /** Devs agregados (soma dos dev_count das galaxias emitidas). */
  devs: number;
  /** Devs com galaxy_id NULL (fora do contrato GU-402) — NAO viram galaxia. */
  devsWithoutGalaxy: number;
  /** Devs da galaxia 'unknown' (periferia). */
  unknownDevs: number;
  /** Devs da zona mista (centro). */
  mixedDevs: number;
  /** Pares empurrados na resolucao de colisoes (0 = posicoes puras f(id)). */
  overlapsResolved: number;
  /** Iteracoes da resolucao (1 = sem colisoes). */
  collisionIterations: number;
  /** Maior raio efetivo entre as galaxias normais. */
  maxNormalRadius: number;
  elapsedMs: number;
}

/** Relatorio legivel para o CLI (contagens SEMPRE no log — regra 6). */
export function formatGalaxiesReport(result: SpatializeGalaxiesResult): string {
  const periphery = result.unknownDevs > 0 ? ` (periferia)` : '';
  const mixed = result.mixedDevs > 0 ? ` (centro)` : '';
  return [
    `spatialize-galaxies ok (${result.galaxyCount} galaxias, ${result.elapsedMs}ms)`,
    `  devs: ${result.devs} em ${result.galaxyCount} galaxias` +
      (result.devsWithoutGalaxy > 0 ? ` (sem galaxy_id: ${result.devsWithoutGalaxy})` : ''),
    `  unknown: ${result.unknownDevs} devs${periphery}`,
    `  mixed: ${result.mixedDevs} devs${mixed}`,
    `  colisoes: ${result.overlapsResolved} pares empurrados` +
      ` (${result.collisionIterations} iteracoes; 0 = posicoes puras do id)`,
    `  maior raio normal: ${result.maxNormalRadius.toFixed(1)}`,
  ].join('\n');
}

// ---------------------------------------------------------------------------
// Fluxo principal
// ---------------------------------------------------------------------------

export interface SpatializeGalaxiesOptions {
  pool: {
    connect(): Promise<PoolClient>;
  };
  /** Escala do raio (default GALAXY_RADIUS_SCALE). */
  radiusScale?: number;
  /** Margem da resolucao de colisoes (default GALAXY_OVERLAP_MARGIN). */
  margin?: number;
  log?: (message: string) => void;
}

interface GalaxyGroupRowRaw {
  galaxy_id: string | null;
  dev_count: string | number;
  total_commits: string | number;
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

/**
 * Posiciona as galaxias (aceites #1-#6): um GROUP BY sobre devs -> layout
 * deterministico -> substituicao atomica em transacao. Idempotente por
 * construcao: o mesmo banco produz o mesmo conteudo; o re-run nao duplica nem
 * desloca galaxia nenhuma. Registra pipeline_runs (stage 'spatialize-galaxies',
 * target 'galaxies', rows = galaxias emitidas).
 */
export async function spatializeGalaxies(
  options: SpatializeGalaxiesOptions,
): Promise<SpatializeGalaxiesResult> {
  const log = options.log ?? (() => {});
  const startedAt = Date.now();
  const runStartedAt = new Date();

  const client = await options.pool.connect();
  try {
    await client.query(INSERT_RUN_RUNNING_SQL, [
      SPATIALIZE_GALAXIES_STAGE,
      SPATIALIZE_GALAXIES_TARGET,
      runStartedAt,
    ]);

    // Grupo de devs por galaxia — tabela pequena, um SELECT basta (sem keyset).
    const groupResult = await client.query<GalaxyGroupRowRaw>(GALAXIES_GROUP_SQL);
    const groups: GalaxyGroup[] = [];
    let devsWithoutGalaxy = 0;
    for (const row of groupResult.rows) {
      if (row.galaxy_id === null) {
        devsWithoutGalaxy += toSafeNonNegativeInteger(row.dev_count, 'dev_count sem galaxy_id');
        continue;
      }
      groups.push({
        id: row.galaxy_id,
        devCount: toSafeNonNegativeInteger(row.dev_count, `dev_count da galaxia ${row.galaxy_id}`),
        totalCommits: toSafeNonNegativeInteger(
          row.total_commits,
          `total_commits da galaxia ${row.galaxy_id}`,
        ),
      });
    }

    const layout = buildGalaxyLayout(groups, {
      radiusScale: options.radiusScale,
      margin: options.margin,
    });

    // Substituicao atomica: DELETE + INSERT na mesma transacao (decisao 7).
    await client.query('BEGIN');
    try {
      await client.query(DELETE_GALAXIES_SQL);
      for (let offset = 0; offset < layout.galaxies.length; offset += 1000) {
        const chunk = layout.galaxies.slice(offset, offset + 1000);
        const values = chunk.map(
          (galaxy, index) =>
            `($${index * 9 + 1}, $${index * 9 + 2}, $${index * 9 + 3}, ` +
            `$${index * 9 + 4}, $${index * 9 + 5}, $${index * 9 + 6}, ` +
            `$${index * 9 + 7}, $${index * 9 + 8}, $${index * 9 + 9})`,
        );
        const params: unknown[] = [];
        for (const galaxy of chunk) {
          params.push(
            galaxy.id,
            galaxy.name,
            galaxy.color,
            galaxy.position[0],
            galaxy.position[1],
            galaxy.position[2],
            galaxy.radius,
            galaxy.devCount,
            galaxy.totalCommits,
          );
        }
        await client.query(INSERT_GALAXIES_SQL + values.join(', '), params);
      }
      await client.query(INSERT_RUN_DONE_SQL, [
        SPATIALIZE_GALAXIES_STAGE,
        SPATIALIZE_GALAXIES_TARGET,
        layout.galaxies.length,
        runStartedAt,
      ]);
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    }

    log(
      `run concluido: ${layout.galaxies.length} galaxias, ${layout.totalDevs} devs, ` +
        `${layout.overlapsResolved} pares empurrados na resolucao de colisoes ` +
        `(${layout.collisionIterations} iteracoes) (${Date.now() - startedAt}ms)`,
    );

    return {
      galaxyCount: layout.galaxies.length,
      devs: layout.totalDevs,
      devsWithoutGalaxy,
      unknownDevs: layout.unknownDevs,
      mixedDevs: layout.mixedDevs,
      overlapsResolved: layout.overlapsResolved,
      collisionIterations: layout.collisionIterations,
      maxNormalRadius: layout.maxNormalRadius,
      elapsedMs: Date.now() - startedAt,
    };
  } finally {
    client.release();
  }
}
