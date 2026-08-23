// GU-605: comando build-universe — orquestra L3..L6 de ponta a ponta.
//
// Fluxo (gates primeiro, classificar -> espacializar -> tilear -> publicar):
//
//   coverage-gate (GU-205)          -> aborta se < threshold ou sem medicao
//   reconcile (GU-305)              -> aborta se divergente (limiar 0,1%)
//   classify-stars (GU-401)
//   classify-galaxies (GU-402)
//   classify-black-holes (GU-403)
//   apply-opt-out (GU-404)          -> ANTES da espacializacao (regra #8)
//   classify-nebulas (GU-405)
//   classify-constellations (GU-406)
//   spatialize-galaxies (GU-501)
//   spatialize-stars (GU-503/504)   -> PARALELO por default (GU-504)
//   octree (GU-601) + encode tiles (GU-602)
//   publish (GU-604)                -> tiles, tile_index, manifest, ponteiro
//
// A ordem da classificacao espelha o contrato documentado em classify/opt-out.ts
// ("classify-stars -> classify-galaxies -> classify-black-holes -> apply-opt-out
// -> L5 -> L6") com nebulas/constellations (L4-05/L4-06) apos o opt-out — quem
// pediu para sair nunca polui centroides derivados.
//
// LOCK (aceite #5, desvio registrado em GU-605/): o ADR-20260728-hospedagem
// eliminou o Redis ("eliminado — nao ha API para limitar"); o lock e um
// advisory lock do Postgres em conexao DEDICADA (mesmo padrao do GU-104,
// INGEST_LOCK_KEY). Chave propria 0x47554e42 = "GUNB". Lock em uso -> nada e
// executado e o run sai com exit 0 (resultado esperado, nunca erro). --dry-run
// NAO adquire lock (nenhum efeito colateral).
//
// HONESTIDADE (regra #6): nenhuma etapa corta em silencio. Cada etapa grava
// running/done em pipeline_runs (stage='build-universe', target=<etapa>) com a
// contagem ao lado; falha grava 'error' com a mensagem e o build aborta (exit
// 1) com relatorio PARCIAL impresso. Excluidos do octree (in_universe=false e
// sem posicao) sao contados em separado e logados. NaN/galaxy_id fora da
// tabela/color_class fora da tupla -> TypeError com o dev_id — nunca lixo
// binario em silencio (o codec trunca u16/u8, entao a validacao vive aqui).
//
// MEMORIA (regra de cardinalidade): a entrada do octree e UM array de records
// em RAM (~3 GB para 30M devs — decisao aceita do GU-601/GU-604: o pico do
// encode e O(tile), nunca O(universo)); os tiles sao um generator lazy
// (re-iteravel via factory) que encoda no-maximo um tile de 8192 estrelas por
// vez. Nada alem disso e materializado.

import type { Pool, PoolClient } from 'pg';
import {
  BRIGHTNESS_CLASS,
  COLOR_CLASS,
  encodeTile,
  starRadius,
  type BrightnessClass,
  type ColorClass,
  type TileStarInput,
  type Vec3,
} from '@gu/schema';
import type { ClickHouseClient } from '@clickhouse/client';
import { formatReconcileReport, runReconcile } from './aggregate/reconcile.js';
import {
  applyOptOut,
  formatOptOutReport,
  type ApplyOptOutResult,
} from './classify/opt-out.js';
import {
  classifyStars,
  formatClassifyReport,
  INSERT_RUN_DONE_SQL,
  INSERT_RUN_RUNNING_SQL,
  type ClassifyStarsResult,
} from './classify/stars.js';
import {
  classifyGalaxies,
  formatGalaxyReport,
  type ClassifyGalaxiesResult,
} from './classify/galaxy.js';
import {
  classifyBlackHoles,
  formatBlackHoleReport,
  type ClassifyBlackHolesResult,
} from './classify/black-holes.js';
import {
  classifyNebulas,
  formatNebulaReport,
  type ClassifyNebulasResult,
} from './classify/nebulas.js';
import {
  classifyConstellations,
  formatConstellationReport,
  type ClassifyConstellationsResult,
} from './classify/constellations.js';
import {
  assertLanguageCoverageGate,
  computeLanguageCoverage,
  DEFAULT_COVERAGE_THRESHOLD_PCT,
  formatCoverageReport,
  recordLanguageCoverage,
} from './enrich/coverage.js';
import {
  formatGalaxiesReport,
  spatializeGalaxies,
  type SpatializeGalaxiesResult,
} from './spatialize/galaxies.js';
import {
  spatializeStarsParallel,
} from './spatialize/parallel.js';
import { formatStarsReport, type SpatializeStarsResult } from './spatialize/forces.js';
import { forceConfigFromEnv, resolveForceConfig } from './spatialize/config.js';
import {
  buildOctree,
  encodeOctreeIndex,
  type OctreeResult,
} from './tile/octree.js';
import {
  GALAXIES_SQL,
  publishVersion,
  type PublishResult,
} from './tile/publish.js';
import {
  tileWriterConfigFromEnv,
  type TileToUpload,
  type TileWriterS3Options,
} from './tile/writer.js';

/** Stage de TODAS as etapas do build em pipeline_runs (chave de auditoria). */
export const BUILD_UNIVERSE_STAGE = 'build-universe';

/** Etapas na ordem de execucao (a ordem E o contrato deste arquivo). */
export const BUILD_UNIVERSE_TARGETS = [
  'coverage-gate',
  'reconcile',
  'classify-stars',
  'classify-galaxies',
  'classify-black-holes',
  'apply-opt-out',
  'classify-nebulas',
  'classify-constellations',
  'spatialize-galaxies',
  'spatialize-stars',
  'octree',
  'tiles',
  'publish',
] as const;

export type BuildUniverseTarget = (typeof BUILD_UNIVERSE_TARGETS)[number];

/**
 * Chave do advisory lock: 0x47554e42 = bytes "GUNB" (Github UNiverse Build).
 * Diferente de INGEST_LOCK_KEY (0x47554e49 = "GUNI") — os dois runs podem
 * coexistir (o build le a fatia curada; o ingest escreve a proxima).
 */
export const BUILD_UNIVERSE_LOCK_KEY = 0x4755_4e42;

/** Capacidade dos tiles do universo (default do octree, ADR-tiles-binarios). */
export const UNIVERSE_TILE_CAPACITY = 8192;

/** Profundidade maxima do octree (default do ADR-tiles-binarios). */
export const UNIVERSE_MAX_DEPTH = 9;

/**
 * Marca a etapa como falha em pipeline_runs. NAO existe INSERT com status
 * 'error' nos modulos (os classificadores so abrem running e fecham done);
 * o UPDATE mantem started_at da running e grava a mensagem — decisao local
 * documentada (mesmo contrato de checkpoint dos demais stages).
 */
export const UPDATE_RUN_ERROR_SQL = `
UPDATE pipeline_runs
SET status = 'error', error = $3, finished_at = now()
WHERE stage = $1 AND target = $2`;

// ---------------------------------------------------------------------------
// Leitura da fatia para o octree (L6-01/L6-02)
// ---------------------------------------------------------------------------

/**
 * Devs que ENTRAM no octree: in_universe=true (black-holes GU-403) e com as
 * tres posicoes gravadas (spatialize-stars GU-503/504). Sem ORDER BY: a ordem
 * da entrada nao afeta o resultado do buildOctree (particao estavel + amostra
 * ordenada por (metricMass desc, devId asc) com desempate determinista).
 */
export const UNIVERSE_DEVS_SQL = `
SELECT dev_id::text, galaxy_id, color_class, brightness_class,
       pos_x, pos_y, pos_z,
       commits_total::text, commits_12m::text, stars_received::text, is_black_hole
FROM devs
WHERE in_universe = true
  AND pos_x IS NOT NULL AND pos_y IS NOT NULL AND pos_z IS NOT NULL`;

/** Contagens dos EXCLUIDOS, em separado (regra 6 — nunca corte silencioso). */
export const EXCLUDED_COUNTS_SQL = `
SELECT
  count(*) FILTER (WHERE in_universe = false) AS not_in_universe,
  count(*) FILTER (
    WHERE in_universe = true AND (pos_x IS NULL OR pos_y IS NULL OR pos_z IS NULL)
  ) AS unpositioned
FROM devs`;

/**
 * Devs que seriam carregados com galaxy_id NULL: apos GU-402 (sweep) e
 * impossivel — se existir algum, a classificacao nao completou e o build
 * ABORTA antes de montar a arvore (nunca galaxia 'adivinhada', regra #7).
 */
export const UNIVERSE_DEVS_NULL_GALAXY_COUNT_SQL = `
SELECT count(*) AS n
FROM devs
WHERE in_universe = true
  AND pos_x IS NOT NULL AND pos_y IS NOT NULL AND pos_z IS NOT NULL
  AND galaxy_id IS NULL`;

/** Linha crua do load (pg serializa bigint/integer como string). */
export interface UniverseDevRowRaw {
  dev_id: string;
  galaxy_id: string;
  color_class: string | null;
  brightness_class: string | null;
  pos_x: number | null;
  pos_y: number | null;
  pos_z: number | null;
  commits_total: string;
  commits_12m: string;
  stars_received: string;
  is_black_hole: boolean | null;
}

/**
 * Dev validado, pronto para o octree e o encode (indices ja resolvidos).
 * Estruturalmente um `OctreeStarInput` (devId + position + metricMass) — o
 * MESMO array vai para o buildOctree e para o encode, sem segundo array
 * O(universo) (decisao GU-601/604).
 */
export interface UniverseDevRecord {
  readonly devId: number;
  readonly position: Vec3;
  /** Massa (commits totais) — usada pelo octree e gravada no tile. */
  readonly metricMass: number;
  /** Indice u16 no manifest (ordem GALAXIES_SQL, COLLATE "C" — GU-604). */
  readonly galaxyIndex: number;
  readonly colorClass: ColorClass;
  readonly brightnessClass: BrightnessClass;
  readonly metricRecent: number;
  readonly metricImpact: number;
}

function toSafeNonNegativeInteger(value: string, field: string): number {
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number < 0) {
    throw new TypeError(
      `valor corrompido em ${field}: ${JSON.stringify(value)} ` +
        '(esperado inteiro seguro >= 0) — build abortado, nunca metrica inventada',
    );
  }
  return number;
}

/**
 * Valida uma linha da fatia (mesmo contrato dos classificadores: dado
 * corrompido ABORTA com o dev_id, nunca vira lixo binario no tile — o codec
 * trunca u16/u8 em silencio, entao a fronteira vive aqui).
 */
export function normalizeUniverseDevRow(
  raw: UniverseDevRowRaw,
  galaxyIndexByGalaxyId: ReadonlyMap<string, number>,
): UniverseDevRecord {
  const devId = Number(raw.dev_id);
  if (!Number.isInteger(devId) || devId < 1 || devId > 4_294_967_295) {
    throw new TypeError(
      `valor corrompido em dev_id: ${JSON.stringify(raw.dev_id)} ` +
        '(esperado u32 em 1..4294967295) — build abortado',
    );
  }
  const galaxyIndex = galaxyIndexByGalaxyId.get(raw.galaxy_id);
  if (galaxyIndex === undefined) {
    throw new TypeError(
      `dev ${devId}: galaxy_id ${JSON.stringify(raw.galaxy_id)} fora da tabela ` +
        "'galaxies' (divergencia com o GU-501) — build abortado, nunca indice inventado",
    );
  }
  if (raw.color_class === null || !(COLOR_CLASS as readonly string[]).includes(raw.color_class)) {
    throw new TypeError(
      `dev ${devId}: color_class ${JSON.stringify(raw.color_class)} fora da tupla do schema ` +
        '(classificacao incompleta? rode classify-stars) — build abortado',
    );
  }
  if (raw.brightness_class === null || !(BRIGHTNESS_CLASS as readonly string[]).includes(raw.brightness_class)) {
    throw new TypeError(
      `dev ${devId}: brightness_class ${JSON.stringify(raw.brightness_class)} fora da tupla do schema ` +
        '(classificacao incompleta? rode classify-stars) — build abortado',
    );
  }
  const posX = raw.pos_x;
  const posY = raw.pos_y;
  const posZ = raw.pos_z;
  if (posX === null || posY === null || posZ === null) {
    // O SQL ja filtra NULL; chegar aqui e um bug do filtro — nunca fabricar posicao.
    throw new TypeError(`dev ${devId}: posicao NULL entrou no load do octree — bug do filtro SQL`);
  }
  if (![posX, posY, posZ].every((v) => Number.isFinite(v))) {
    throw new TypeError(
      `dev ${devId}: posicao nao finita (${posX}, ${posY}, ${posZ}) — ` +
        'build abortado, nunca posicao inventada',
    );
  }
  if (raw.is_black_hole !== true && raw.is_black_hole !== false) {
    throw new TypeError(`dev ${devId}: is_black_hole invalido: ${JSON.stringify(raw.is_black_hole)}`);
  }
  const commitsTotal = toSafeNonNegativeInteger(raw.commits_total, `commits_total do dev ${devId}`);
  return {
    devId,
    // `as` apos a validacao contra a tupla compartilhada do schema (o includes
    // acima nao estreita o tipo para a union literal).
    position: [posX, posY, posZ],
    metricMass: commitsTotal,
    galaxyIndex,
    colorClass: raw.color_class as ColorClass,
    brightnessClass: raw.brightness_class as BrightnessClass,
    metricRecent: toSafeNonNegativeInteger(raw.commits_12m, `commits_12m do dev ${devId}`),
    metricImpact: toSafeNonNegativeInteger(raw.stars_received, `stars_received do dev ${devId}`),
  };
}

// ---------------------------------------------------------------------------
// Encode dos tiles (L6-02) — generator lazy, pico O(tile)
// ---------------------------------------------------------------------------

/**
 * Tile do octree encodado, pronto para subir. Generator lazy: materializa no
 * maximo UM tile (8192 estrelas) por vez; re-iteravel via factory (generator
 * e single-pass). `radius` vem de classification.ts — regra inviolavel #2.
 */
export function encodeUniverseTiles(
  result: OctreeResult,
  records: readonly UniverseDevRecord[],
): () => Generator<TileToUpload> {
  return function* iterate() {
    for (const node of result.nodes) {
      const stars = new Array<TileStarInput>(node.tileStars.length);
      for (let i = 0; i < node.tileStars.length; i += 1) {
        const record = records[node.tileStars[i]!]!;
        stars[i] = {
          devId: record.devId,
          position: record.position,
          galaxyId: record.galaxyIndex,
          colorClass: record.colorClass,
          brightnessClass: record.brightnessClass,
          radius: starRadius(record.metricMass),
          metricMass: record.metricMass,
          metricRecent: record.metricRecent,
          metricImpact: record.metricImpact,
        };
      }
      yield {
        depth: node.depth,
        x: node.x,
        y: node.y,
        z: node.z,
        buffer: encodeTile({
          depth: node.depth,
          bboxMin: node.cellMin,
          bboxMax: node.cellMax,
          stars,
        }),
      };
    }
  };
}

// ---------------------------------------------------------------------------
// Relatorio (regra 6: TODAS as contagens ao lado, inclusive em falha)
// ---------------------------------------------------------------------------

export interface BuildUniverseReport {
  dryRun: boolean;
  locked: boolean;
  lockHeldByOther: boolean;
  thresholdPct: number;
  coverage: { commitsTotal: number; commitsResolved: number; coveragePct: number | null } | null;
  reconcile: { passed: boolean; threshold: number; compared: number; divergence: number } | null;
  classifyStars: ClassifyStarsResult | null;
  classifyGalaxies: ClassifyGalaxiesResult | null;
  classifyBlackHoles: ClassifyBlackHolesResult | null;
  optOut: ApplyOptOutResult | null;
  classifyNebulas: ClassifyNebulasResult | null;
  classifyConstellations: ClassifyConstellationsResult | null;
  spatializeGalaxies: SpatializeGalaxiesResult | null;
  spatializeStars: SpatializeStarsResult | null;
  excluded: { notInUniverse: number; unpositioned: number } | null;
  octree: OctreeResult | null;
  tiles: { count: number; bytes: number } | null;
  publish: PublishResult | null;
  elapsedMs: number;
}

function formatBytes(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${bytes} B`;
}

/** Relatorio consolidado do build — impresso SEMPRE (sucesso, dry-run e falha). */
export function formatBuildUniverseReport(report: BuildUniverseReport): string {
  const lines = [
    `build-universe ${report.lockHeldByOther ? 'NAO EXECUTADO' : 'ok'} ` +
      `(${report.elapsedMs}ms${report.dryRun ? ', dry-run — sem upload nem ponteiro' : ''})`,
  ];
  if (report.lockHeldByOther) {
    lines.push('  lock: EM USO por outro run — nada foi executado (resultado esperado, exit 0)');
    return lines.join('\n');
  }
  lines.push(
    `  lock: ${report.dryRun ? 'nao usado (dry-run)' : report.locked ? 'adquirido (chave 0x47554e42 "GUNB")' : 'falha'}`,
  );
  if (report.coverage !== null) {
    lines.push(
      `  coverage-gate: ${report.coverage.coveragePct === null ? 'SEM MEDICAO (aborta)' : `${report.coverage.coveragePct}%`} ` +
        `(commits resolvidos ${report.coverage.commitsResolved} de ${report.coverage.commitsTotal}; gate >= ${report.thresholdPct}%)`,
    );
  }
  if (report.reconcile !== null) {
    lines.push(
      `  reconcile: ${report.reconcile.passed ? 'PASS' : 'DIVERGENTE (aborta)'} ` +
        `(limiar ${report.reconcile.threshold}; ${report.reconcile.compared} comparados; ` +
        `divergencia ${(report.reconcile.divergence * 100).toFixed(4)}%)`,
    );
  }
  if (report.classifyStars !== null) {
    lines.push(`  classify-stars: ${report.classifyStars.scanned} devs (${report.classifyStars.changed} alterados)`);
  }
  if (report.classifyGalaxies !== null) {
    lines.push(`  classify-galaxies: ${report.classifyGalaxies.scanned} devs (${report.classifyGalaxies.changed} alterados)`);
  }
  if (report.classifyBlackHoles !== null) {
    lines.push(`  classify-black-holes: ${report.classifyBlackHoles.scanned} devs (${report.classifyBlackHoles.changed} alterados)`);
  }
  if (report.optOut !== null) {
    lines.push(
      `  apply-opt-out: ${report.optOut.deletedDevs} devs, ${report.optOut.deletedOrgs} orgs, ` +
        `${report.optOut.deletedRepos} repos (${report.optOut.unmatchedLogins} logins sem match)`,
    );
  }
  if (report.classifyNebulas !== null) {
    lines.push(
      `  classify-nebulas: ${report.classifyNebulas.nebulas} nebulosas em ${report.classifyNebulas.galaxyCount} galaxias`,
    );
  }
  if (report.classifyConstellations !== null) {
    lines.push(
      `  classify-constellations: ${report.classifyConstellations.constellations} constelacoes ` +
        `(${report.classifyConstellations.cutOrgs} orgs cortadas)`,
    );
  }
  if (report.spatializeGalaxies !== null) {
    lines.push(
      `  spatialize-galaxies: ${report.spatializeGalaxies.galaxyCount} galaxias ` +
        `(${report.spatializeGalaxies.devs} devs; unknown ${report.spatializeGalaxies.unknownDevs}; ` +
        `mixed ${report.spatializeGalaxies.mixedDevs})`,
    );
  }
  if (report.spatializeStars !== null) {
    lines.push(
      `  spatialize-stars: ${report.spatializeStars.positioned} devs posicionados ` +
        `(${report.spatializeStars.galaxyCount} galaxias; ` +
        `${report.spatializeStars.devsWithoutGalaxy} sem galaxy_id; ` +
        `${report.spatializeStars.devsInUnknownGalaxies} fora da tabela; ` +
        `${report.spatializeStars.nonConvergedGalaxies} no teto de iteracoes)`,
    );
  }
  if (report.excluded !== null) {
    lines.push(
      `  excluidos do octree: ${report.excluded.notInUniverse} fora do universo (in_universe=false), ` +
        `${report.excluded.unpositioned} sem posicao (nunca fabricada)`,
    );
  }
  if (report.octree !== null) {
    const bounds = report.octree.bounds;
    lines.push(
      `  octree: ${report.octree.totalStars} estrelas, profundidade max ${report.octree.maxDepth}, ` +
        `bounds [${bounds.min.join(',')}]..[${bounds.max.join(',')}]`,
    );
  }
  if (report.tiles !== null) {
    lines.push(
      `  tiles: ${report.tiles.count} (${formatBytes(report.tiles.bytes)} crus, ` +
        `capacidade ${UNIVERSE_TILE_CAPACITY}/tile)`,
    );
  }
  if (report.publish !== null) {
    const uploaded = report.publish.tileUpload;
    lines.push(
      `  publish: versao ${report.publish.version} — ${uploaded.uploaded} tiles subidos ` +
        `(${formatBytes(uploaded.bytesRaw)} crus / ${formatBytes(uploaded.bytesCompressed)} brotli, ` +
        `${uploaded.skipped} ja presentes), ${report.publish.galaxiesIncluded} galaxias, ` +
        'manifest + tile_index + ponteiro trocado',
    );
  } else if (report.dryRun && report.tiles !== null) {
    lines.push(`  publish: dry-run — ${report.tiles.count} tiles seriam subidos e o ponteiro trocado`);
  }
  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// Argumentos
// ---------------------------------------------------------------------------

export interface ParsedBuildUniverseArgs {
  /** Executa tudo (inclusive o encode e o registro em pipeline_runs) menos
   *  lock, upload e troca do ponteiro (aceites #4/#6). */
  dryRun: boolean;
  /** Limiar do gate de cobertura (default DEFAULT_COVERAGE_THRESHOLD_PCT). */
  thresholdPct: number;
}

/** Parse puro do build-universe (unit-testavel sem spawn). */
export function parseBuildUniverseArgs(argv: readonly string[]): ParsedBuildUniverseArgs {
  const args: ParsedBuildUniverseArgs = { dryRun: false, thresholdPct: DEFAULT_COVERAGE_THRESHOLD_PCT };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const value = argv[i + 1];
    switch (arg) {
      case '--dry-run':
        args.dryRun = true;
        break;
      case '--threshold': {
        if (value === undefined) {
          throw new RangeError('--threshold exige um valor (percentual 0..100)');
        }
        const parsed = Number(value);
        if (!Number.isFinite(parsed) || parsed < 0 || parsed > 100) {
          throw new RangeError(`--threshold deve ser um percentual 0..100, recebido: ${JSON.stringify(value)}`);
        }
        args.thresholdPct = parsed;
        i += 1;
        break;
      }
      default:
        throw new RangeError(`argumento desconhecido: ${JSON.stringify(arg)}`);
    }
  }
  return args;
}

// ---------------------------------------------------------------------------
// Orquestracao
// ---------------------------------------------------------------------------

/** Dependencias injetaveis (mesmo contrato dos demais runs do CLI). */
export interface RunBuildUniverseDeps {
  clickhouse: ClickHouseClient;
  pool: Pool;
  log?: (message: string) => void;
  out?: (message: string) => void;
  err?: (message: string) => void;
  setExitCode?: (code: number) => void;
  /** S3/MinIO do publish (default tileWriterConfigFromEnv(); injetavel nos testes). */
  s3?: TileWriterS3Options;
  /** Workers do spatialize-stars paralelo (default cpus-1, GU-504). Seam de teste. */
  spatializeWorkers?: number;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Abre e fecha a etapa em pipeline_runs. running -> work -> done com a
 * contagem; falha grava 'error' com a mensagem e RELANCA (o build aborta —
 * nunca lixo parcial em silencio).
 */
async function runBuildStep(
  pool: Pool,
  target: BuildUniverseTarget,
  log: (message: string) => void,
  work: () => Promise<number>,
): Promise<void> {
  const startedAt = new Date();
  await pool.query(INSERT_RUN_RUNNING_SQL, [BUILD_UNIVERSE_STAGE, target, startedAt]);
  try {
    const rows = await work();
    await pool.query(INSERT_RUN_DONE_SQL, [BUILD_UNIVERSE_STAGE, target, rows, startedAt]);
    log(`etapa ${target} concluida (${rows} linhas)`);
  } catch (error) {
    const message = messageOf(error);
    await pool.query(UPDATE_RUN_ERROR_SQL, [BUILD_UNIVERSE_STAGE, target, message]);
    throw error;
  }
}

/** Mapa galaxy_id -> indice u16 (MESMA query/ordem do manifest — GU-604). */
async function loadGalaxyIndexMap(pool: Pool): Promise<Map<string, number>> {
  const result = await pool.query<{ id: string }>(GALAXIES_SQL);
  const map = new Map<string, number>();
  for (let i = 0; i < result.rows.length; i += 1) {
    const id = result.rows[i]!.id;
    if (i >= 65_536) {
      throw new Error(
        `mais de 65536 galaxias (${result.rows.length}) — o indice u16 do tile estouraria; ` +
          'nunca truncar em silencio',
      );
    }
    map.set(id, i);
  }
  return map;
}

/** Le e valida a fatia inteira do octree (UM array — decisao do GU-601/604). */
async function loadUniverseRecords(
  pool: Pool,
  galaxyIndexByGalaxyId: ReadonlyMap<string, number>,
): Promise<UniverseDevRecord[]> {
  const result = await pool.query<UniverseDevRowRaw>(UNIVERSE_DEVS_SQL);
  const records = new Array<UniverseDevRecord>(result.rows.length);
  for (let i = 0; i < result.rows.length; i += 1) {
    records[i] = normalizeUniverseDevRow(result.rows[i]!, galaxyIndexByGalaxyId);
  }
  return records;
}

/**
 * Adquire o advisory lock do build numa conexao DEDICADA (o lock e POR SESSAO:
 * pool.query direto cairia em conexoes diferentes e o lock "sumiria" — mesmo
 * bug classico documentado no GU-104). Devolve o client com o lock segurado,
 * ou null quando outro run o detem (resultado esperado, nao erro).
 */
async function tryAcquireBuildLock(pool: Pool): Promise<PoolClient | null> {
  const client = await pool.connect();
  try {
    const lockResult = await client.query<{ locked: boolean }>(
      'SELECT pg_try_advisory_lock($1) AS locked',
      [BUILD_UNIVERSE_LOCK_KEY],
    );
    if (lockResult.rows[0]?.locked === true) {
      return client;
    }
    client.release();
    return null;
  } catch (error) {
    client.release();
    throw new Error(`falha ao adquirir o lock do build-universe: ${messageOf(error)}`, { cause: error });
  }
}

/**
 * Executa o build do universo inteiro (GU-605). Sempre termina: lock em uso e
 * dry-run sao resultados esperados (exit 0); gate/etapa falhou -> setExitCode(1)
 * com o relatorio parcial impresso (regra 6). Erro fatal real (lock query,
 * config) relanca.
 */
export async function runBuildUniverse(argv: readonly string[], deps: RunBuildUniverseDeps): Promise<void> {
  const args = parseBuildUniverseArgs(argv);
  const log = deps.log ?? ((message: string): void => console.log(`[build-universe] ${message}`));
  const out = deps.out ?? ((message: string): void => console.log(message));
  const err = deps.err ?? ((message: string): void => console.error(message));
  const setExitCode = deps.setExitCode ?? ((code: number): void => { process.exitCode = code; });
  const { pool, clickhouse } = deps;
  const s3 = deps.s3 ?? tileWriterConfigFromEnv();
  const startedAt = Date.now();

  const report: BuildUniverseReport = {
    dryRun: args.dryRun,
    locked: false,
    lockHeldByOther: false,
    thresholdPct: args.thresholdPct,
    coverage: null,
    reconcile: null,
    classifyStars: null,
    classifyGalaxies: null,
    classifyBlackHoles: null,
    optOut: null,
    classifyNebulas: null,
    classifyConstellations: null,
    spatializeGalaxies: null,
    spatializeStars: null,
    excluded: null,
    octree: null,
    tiles: null,
    publish: null,
    elapsedMs: 0,
  };

  // Lock (somente em modo real). Conexao dedicada, segurada ate o fim; o
  // unlock acontece no finally, ANTES do pool.end() (segurar conexao aqui
  // vazaria o pool e o end() penduraria — padrao do GU-104).
  let lockClient: PoolClient | null = null;
  if (!args.dryRun) {
    lockClient = await tryAcquireBuildLock(pool);
    if (lockClient === null) {
      report.lockHeldByOther = true;
      report.elapsedMs = Date.now() - startedAt;
      log('outro run de build-universe esta ativo — saindo (lock em uso; resultado esperado, exit 0)');
      out(formatBuildUniverseReport(report));
      // O early-return vive ANTES do try/finally: fechar os recursos AQUI
      // (nao ha client retido — tryAcquireBuildLock ja fez release).
      await pool.end();
      clickhouse.close();
      return;
    }
    report.locked = true;
    log('lock do build adquirido (advisory lock do Postgres, chave 0x47554e42 = "GUNB")');
  }

  try {
    // 1) GATE de cobertura de linguagem (GU-205) — antes de QUALQUER etapa.
    await runBuildStep(pool, 'coverage-gate', log, async () => {
      const coverage = await computeLanguageCoverage({ clickhouse, pool, log });
      report.coverage = {
        commitsTotal: coverage.commits_total,
        commitsResolved: coverage.commits_resolved,
        coveragePct: coverage.coverage_pct,
      };
      out(formatCoverageReport(coverage));
      await recordLanguageCoverage(pool, coverage);
      log('historico de cobertura persistido (language_coverage_history)');
      assertLanguageCoverageGate(coverage, { thresholdPct: args.thresholdPct });
      out(`gate de cobertura PASS: coverage ${coverage.coverage_pct}% >= ${args.thresholdPct}%`);
      return coverage.commits_total;
    });

    // 2) GATE de reconciliação (GU-305) — fatia Postgres vs MV do ClickHouse.
    await runBuildStep(pool, 'reconcile', log, async () => {
      const reconcile = await runReconcile({ clickhouse, pool, log });
      report.reconcile = {
        passed: reconcile.passed,
        threshold: reconcile.threshold,
        compared: reconcile.sample.compared,
        divergence: reconcile.counts.divergence,
      };
      out(formatReconcileReport(reconcile));
      if (!reconcile.passed) {
        throw new Error(
          `reconcile DIVERGENTE (limiar ${reconcile.threshold}) — ` +
            'a fatia Postgres nao espelha o ClickHouse; build abortado antes de classificar',
        );
      }
      return reconcile.sample.compared;
    });

    // 3) L4: classificacao, na ordem do contrato (opt-out antes de nebulas/
    //    constellations — quem saiu nunca polui centroides derivados).
    await runBuildStep(pool, 'classify-stars', log, async () => {
      const result = await classifyStars({ pool, log });
      report.classifyStars = result;
      out(formatClassifyReport(result));
      return result.scanned;
    });

    await runBuildStep(pool, 'classify-galaxies', log, async () => {
      const result = await classifyGalaxies({ clickhouse, pool, log });
      report.classifyGalaxies = result;
      out(formatGalaxyReport(result));
      return result.scanned;
    });

    await runBuildStep(pool, 'classify-black-holes', log, async () => {
      const result = await classifyBlackHoles({ clickhouse, pool, log });
      report.classifyBlackHoles = result;
      out(formatBlackHoleReport(result));
      return result.scanned;
    });

    await runBuildStep(pool, 'apply-opt-out', log, async () => {
      const result = await applyOptOut({ pool, log });
      report.optOut = result;
      out(formatOptOutReport(result));
      return result.deletedDevs;
    });

    await runBuildStep(pool, 'classify-nebulas', log, async () => {
      const result = await classifyNebulas({ clickhouse, pool, log });
      report.classifyNebulas = result;
      out(formatNebulaReport(result));
      return result.nebulas;
    });

    await runBuildStep(pool, 'classify-constellations', log, async () => {
      const result = await classifyConstellations({ clickhouse, pool, log });
      report.classifyConstellations = result;
      out(formatConstellationReport(result));
      return result.constellations;
    });

    // 4) L5: espacializacao — galaxias primeiro, estrelas depois (paralelo).
    await runBuildStep(pool, 'spatialize-galaxies', log, async () => {
      const result = await spatializeGalaxies({ pool, log });
      report.spatializeGalaxies = result;
      out(formatGalaxiesReport(result));
      return result.galaxyCount;
    });

    await runBuildStep(pool, 'spatialize-stars', log, async () => {
      const config = resolveForceConfig(forceConfigFromEnv());
      const result = await spatializeStarsParallel({
        pool,
        config,
        workers: deps.spatializeWorkers,
        log,
      });
      report.spatializeStars = result;
      out(formatStarsReport(result));
      return result.positioned;
    });

    // 5) L6: octree + encode dos tiles (o pico de memoria e O(tile)).
    let records: UniverseDevRecord[] = [];
    let galaxyIndexByGalaxyId: Map<string, number> = new Map();
    let octreeResult: OctreeResult;
    await runBuildStep(pool, 'octree', log, async () => {
      const excludedResult = await pool.query<{ not_in_universe: string; unpositioned: string }>(EXCLUDED_COUNTS_SQL);
      const excludedRow = excludedResult.rows[0];
      if (excludedRow === undefined) {
        throw new Error('EXCLUDED_COUNTS_SQL devolveu zero linhas — a tabela devs sumiu?');
      }
      report.excluded = {
        notInUniverse: Number(excludedRow.not_in_universe),
        unpositioned: Number(excludedRow.unpositioned),
      };
      log(
        `excluidos do octree (contados, nunca silenciosos): ` +
          `${report.excluded.notInUniverse} fora do universo, ${report.excluded.unpositioned} sem posicao`,
      );

      const nullGalaxyResult = await pool.query<{ n: string }>(UNIVERSE_DEVS_NULL_GALAXY_COUNT_SQL);
      const nullGalaxyCount = Number(nullGalaxyResult.rows[0]?.n ?? 0);
      if (nullGalaxyCount > 0) {
        throw new Error(
          `${nullGalaxyCount} dev(s) posicionado(s) sem galaxy_id — a classificacao de galaxias ` +
            '(GU-402) nao completou; rode classify-galaxies antes do build',
        );
      }

      galaxyIndexByGalaxyId = await loadGalaxyIndexMap(pool);
      log(`ordem de galaxias do manifest (u16): ${galaxyIndexByGalaxyId.size} galaxias, COLLATE "C"`);
      records = await loadUniverseRecords(pool, galaxyIndexByGalaxyId);
      log(`carregadas ${records.length} estrelas da fatia (memoria O(universo) — decisao GU-601/604)`);
      octreeResult = buildOctree(records, {
        tileCapacity: UNIVERSE_TILE_CAPACITY,
        maxDepth: UNIVERSE_MAX_DEPTH,
      });
      report.octree = octreeResult;
      log(
        `octree: ${octreeResult.totalStars} estrelas, ${octreeResult.nodes.length} nos, ` +
          `profundidade max ${octreeResult.maxDepth}`,
      );
      return octreeResult.totalStars;
    });

    await runBuildStep(pool, 'tiles', log, async () => {
      const makeTiles = encodeUniverseTiles(octreeResult, records);
      let count = 0;
      let bytes = 0;
      for (const tile of makeTiles()) {
        count += 1;
        bytes += tile.buffer.byteLength;
      }
      report.tiles = { count, bytes };
      log(`tiles encodados: ${count} (${formatBytes(bytes)} crus, ${UNIVERSE_TILE_CAPACITY} estrelas/tile)`);
      return octreeResult.nodes.length;
    });

    // 6) L6: publicacao atomica (GU-604) — pulada no dry-run (nenhum efeito
    //    colateral; o upload e o ponteiro ja sao cobertos pelo GU-604).
    if (!args.dryRun) {
      await runBuildStep(pool, 'publish', log, async () => {
        const makeTiles = encodeUniverseTiles(octreeResult, records);
        const published = await publishVersion(
          {
            version: new Date().toISOString(),
            // OctreeBounds usa Vec3 (readonly); o manifest exige tuplas mutaveis.
            bounds: {
              min: [...octreeResult.bounds.min],
              max: [...octreeResult.bounds.max],
            },
            octree: {
              max_depth: octreeResult.maxDepth,
              root_tile: '0/0/0/0',
              tile_capacity: UNIVERSE_TILE_CAPACITY,
            },
            tileIndex: encodeOctreeIndex(octreeResult),
            tiles: makeTiles(),
          },
          { pool, s3, log },
        );
        report.publish = published;
        return published.tileUpload.uploaded;
      });
    }
  } catch (error) {
    err(`build-universe abortado: ${messageOf(error)}`);
    report.elapsedMs = Date.now() - startedAt;
    out(formatBuildUniverseReport(report));
    setExitCode(1);
    return;
  } finally {
    if (lockClient !== null) {
      try {
        const unlockResult = await lockClient.query<{ unlocked: boolean }>(
          'SELECT pg_advisory_unlock($1) AS unlocked',
          [BUILD_UNIVERSE_LOCK_KEY],
        );
        if (unlockResult.rows[0]?.unlocked === true) {
          log('lock do build liberado');
        } else {
          log('aviso: pg_advisory_unlock retornou false — o lock nao pertencia a esta sessao');
        }
      } catch (error) {
        log(`falha ao liberar o lock do build: ${messageOf(error)}`);
      } finally {
        lockClient.release();
      }
    }
    await pool.end();
    clickhouse.close();
  }

  report.elapsedMs = Date.now() - startedAt;
  out(formatBuildUniverseReport(report));
}