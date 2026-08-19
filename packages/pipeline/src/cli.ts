// CLI de subcomandos do pipeline (GU-104, GU-108, GU-204, GU-205, GU-605).
//
//   pnpm pipeline ingest [--from AAAA-MM-DD] [--to AAAA-MM-DD]
//                        [--window 24h | 30d | full] [--since-last] [--dry-run]
//   pnpm pipeline stats --report
//   pnpm pipeline sync-devs [--page-size N]
//   pnpm pipeline reconcile [--gate] [--sample-size N] [--threshold 0..1]
//   pnpm pipeline resolve-language [--once] [--poll-ms N] [--page-size N]
//                                  [--metrics-ms N]
//   pnpm pipeline coverage [--gate] [--threshold N]
//   pnpm pipeline classify-stars [--page-size N]
//   pnpm pipeline classify-galaxies [--page-size N]
//   pnpm pipeline classify-black-holes [--page-size N]
//   pnpm pipeline classify-nebulas [--page-size N] [--top-n N] [--min-repos N]
//                                   [--blocklist a,b,c]
//   pnpm pipeline classify-constellations [--page-size N] [--top-n N]
//   pnpm pipeline apply-opt-out
//   pnpm pipeline sync-moons [--page-size N]
//   pnpm pipeline build-dev-shards [--version AAAA-MM-DDTHH:mm:ss.sssZ] [--out <dir>]
//   pnpm pipeline build-search-index [--version AAAA-MM-DDTHH:mm:ss.sssZ] [--out <dir>]
//   pnpm pipeline build-universe [--dry-run] [--threshold N]
//   pnpm pipeline inspect-tile <path|url> [--stars N] [--manifest <path|url>]
//
// Decisoes:
// * Subcomando obrigatorio ('ingest' | 'stats' | 'resolve-language' | 'coverage'): 'stats' mede o que o gate
//   financeiro (GU-108) precisa — bytes baixados, disco real no ClickHouse
//   apos merges, parede de tempo de carga e taxa de eventos/s.
// * Prioridade da janela: --from/--to > --since-last > --window > GU_ENV.
//   --from/--to dados ignoram --window e --since-last com warning no log —
//   nunca erro confuso.
// * --window full == janela prod (2011-02-12 -> hoje). --window 24h/30d sao
//   as janelas dev/staging, independente do GU_ENV.
// * --since-last: from = hora seguinte ao MAIOR target de pipeline_runs
//   (stage='ingest'); sem checkpoint, cai para a janela do ambiente (warning).
// * Progresso SEM dependencia: stderr TTY -> barra com \r (percentual, ETA,
//   eventos/s); stderr nao-TTY (CI/redirect) -> linha por hora. Nenhuma
//   biblioteca de terminal.
// * Exit codes: 0 = sucesso (inclui lock em uso e dry-run — sao resultados
//   esperados); 1 = erro fatal (config invalida, conexao falha).
// * O orquestrador processa horas SEQUENCIALMENTE; o GhArchiveDownloader e
//   construido com concurrency 1 por clareza — downloadMany nao e usado neste
//   caminho, cada hora baixa em uma chamada download().

import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createClient, type ClickHouseClient } from '@clickhouse/client';
import { Pool } from 'pg';
import { pgConfigFromEnv } from './db/migrate.js';
import { GitHubClient, githubAppConfigFromEnv } from './enrich/github-client.js';
import {
  LanguageWorker,
  PostgresRepoLanguageStore,
  type WorkerMetricsSnapshot,
} from './enrich/language-worker.js';
import { listRepoRankingPage } from './enrich/ranking.js';
import {
  DEFAULT_COVERAGE_THRESHOLD_PCT,
  CoverageGateError,
  assertLanguageCoverageGate,
  computeLanguageCoverage,
  formatCoverageReport,
  recordLanguageCoverage,
  type LanguageCoverageReport,
} from './enrich/coverage.js';
import { GhArchiveDownloader } from './ingest/downloader.js';
import { clickhouseConfigFromEnv } from './ingest/loader.js';
import { collectStats, formatStatsReport, parseStatsArgs } from './ingest/stats.js';
import {
  SYNC_DEVS_PAGE_SIZE,
  syncDevs,
} from './aggregate/sync-devs.js';
import { classifyStars, formatClassifyReport } from './classify/stars.js';
import { classifyGalaxies, formatGalaxyReport } from './classify/galaxy.js';
import {
  classifyBlackHoles,
  formatBlackHoleReport,
} from './classify/black-holes.js';
import {
  CLASSIFY_NEBULAS_PAGE_SIZE,
  NEBULA_BLOCKLIST_DEFAULT,
  NEBULA_MIN_REPOS_DEFAULT,
  NEBULA_TOP_N_DEFAULT,
  classifyNebulas,
  formatNebulaReport,
} from './classify/nebulas.js';
import {
  CLASSIFY_CONSTELLATIONS_PAGE_SIZE,
  CONSTELLATION_TOP_N_DEFAULT,
  classifyConstellations,
  formatConstellationReport,
} from './classify/constellations.js';
import { applyOptOut, formatOptOutReport } from './classify/opt-out.js';
import {
  GALAXY_OVERLAP_MARGIN,
  GALAXY_RADIUS_SCALE,
  formatGalaxiesReport,
  spatializeGalaxies,
} from './spatialize/galaxies.js';
import {
  SPATIALIZE_STARS_PAGE_SIZE,
  formatStarsReport,
  spatializeStars,
} from './spatialize/forces.js';
import { spatializeStarsParallel } from './spatialize/parallel.js';
import {
  forceConfigFromEnv,
  resolveForceConfig,
  type ForceConfigPatch,
} from './spatialize/config.js';
import { syncMetrics } from './aggregate/sync-metrics.js';
import { syncOrgs } from './aggregate/sync-orgs.js';
import { syncRepos } from './aggregate/sync-repos.js';
import {
  formatReconcileReport,
  reconcileSampleSizeFromEnv,
  reconcileThresholdFromEnv,
  runReconcile,
} from './aggregate/reconcile.js';
import { refreshDevTotals } from './aggregate/totals.js';
import {
  GH_ARCHIVE_START,
  formatEtaMs,
  ingestWindow,
  ingestWindowFromEnv,
  lastIngestTarget,
  truncateHourUtc,
  type ProgressUpdate,
} from './ingest/orchestrator.js';
import { runBuildUniverse } from './build-universe.js';
import { tileWriterConfigFromEnv, type TileWriterS3Options } from './tile/writer.js';
import { runInspectTile } from './tile/inspect.js';
import { syncMoons } from './aggregate/sync-moons.js';
import {
  buildDevShards,
  formatDevShardsReport,
  type BuildDevShardsResult,
} from './publish/dev-shards.js';
import {
  buildSearchIndex,
  formatSearchIndexReport,
  type BuildSearchIndexResult,
} from './publish/search-index.js';

export { runBuildUniverse, parseBuildUniverseArgs } from './build-universe.js';
export { runInspectTile, parseInspectTileArgs } from './tile/inspect.js';
export type WindowSpec = '24h' | '30d' | 'full';

export interface ParsedIngestArgs {
  from?: string;
  to?: string;
  window?: WindowSpec;
  sinceLast: boolean;
  dryRun: boolean;
}

/**
 * Parse puro dos argumentos da CLI (unit-testavel sem spawn).
 *
 * Datas invalidas, --window desconhecido, argumento desconhecido, valor
 * faltando e subcomando ausente -> RangeError com mensagem (exit 1 no main).
 */
export function parseIngestArgs(argv: readonly string[]): ParsedIngestArgs {
  const subcommand = argv[0];
  if (subcommand !== 'ingest') {
    throw new RangeError(
      `subcomando desconhecido: ${JSON.stringify(subcommand)} (esperado 'ingest')`,
    );
  }
  const args: ParsedIngestArgs = { sinceLast: false, dryRun: false };
  for (let i = 1; i < argv.length; i += 1) {
    const arg = argv[i];
    const value = argv[i + 1];
    switch (arg) {
      case '--from': {
        if (value === undefined) {
          throw new RangeError('--from exige um valor (AAAA-MM-DD)');
        }
        validateDateArg('--from', value);
        args.from = value;
        i += 1;
        break;
      }
      case '--to': {
        if (value === undefined) {
          throw new RangeError('--to exige um valor (AAAA-MM-DD)');
        }
        validateDateArg('--to', value);
        args.to = value;
        i += 1;
        break;
      }
      case '--window': {
        if (value === undefined) {
          throw new RangeError('--window exige um valor (24h | 30d | full)');
        }
        if (value !== '24h' && value !== '30d' && value !== 'full') {
          throw new RangeError(`--window invalido: ${JSON.stringify(value)} (esperado 24h | 30d | full)`);
        }
        args.window = value;
        i += 1;
        break;
      }
      case '--since-last':
        args.sinceLast = true;
        break;
      case '--dry-run':
        args.dryRun = true;
        break;
      default:
        throw new RangeError(`argumento desconhecido: ${JSON.stringify(arg)}`);
    }
  }
  return args;
}

function validateDateArg(flag: string, value: string): void {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    throw new RangeError(`${flag} deve ser AAAA-MM-DD, recebido: ${JSON.stringify(value)}`);
  }
  const parts = value.split('-').map((part) => Number(part));
  const year = parts[0] ?? 0;
  const month = parts[1] ?? 0;
  const day = parts[2] ?? 0;
  const date = new Date(Date.UTC(year, month - 1, day));
  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day
  ) {
    throw new RangeError(`${flag} nao e uma data valida: ${JSON.stringify(value)}`);
  }
}

/** 'AAAA-MM-DD' -> meia-noite UTC. O valor ja foi validado em parseIngestArgs. */
function parseDateArg(value: string): Date {
  const parts = value.split('-').map((part) => Number(part));
  return new Date(Date.UTC(parts[0] ?? 0, (parts[1] ?? 0) - 1, parts[2] ?? 0));
}

/** 'YYYY-MM-DD-HH' (target de checkpoint) -> Date UTC da hora. */
function parseHourTarget(target: string): Date {
  const match = /^(\d{4})-(\d{2})-(\d{2})-(\d{2})$/.exec(target);
  if (match === null) {
    throw new RangeError(`target invalido em pipeline_runs: ${JSON.stringify(target)}`);
  }
  const [, year, month, day, hour] = match;
  return new Date(Date.UTC(Number(year), Number(month) - 1, Number(day), Number(hour)));
}

/**
 * Resolve from/to com a prioridade documentada no cabecalho. `pool` so e
 * usado pelo --since-last (consulta ao pipeline_runs).
 */
async function resolveWindow(
  args: ParsedIngestArgs,
  pool: Pool,
): Promise<{ from: Date; to: Date; source: string }> {
  const now = truncateHourUtc(new Date());
  const envWindow = ingestWindowFromEnv();

  if (args.from !== undefined || args.to !== undefined) {
    if (args.window !== undefined) {
      console.warn(`[ingest] aviso: --window ${args.window} ignorado porque --from/--to foram fornecidos`);
    }
    if (args.sinceLast) {
      console.warn('[ingest] aviso: --since-last ignorado porque --from/--to foram fornecidos');
    }
    const from = args.from !== undefined ? parseDateArg(args.from) : envWindow.from;
    const to = args.to !== undefined ? parseDateArg(args.to) : now;
    return { from, to, source: '--from/--to' };
  }

  if (args.sinceLast) {
    const last = await lastIngestTarget(pool);
    if (last === null) {
      const env = process.env.GU_ENV ?? 'dev';
      console.warn(
        `[ingest] aviso: --since-last sem checkpoint anterior (pipeline_runs vazio) — ` +
          `caindo para a janela do ambiente (GU_ENV=${env})`,
      );
      return { ...envWindow, source: `GU_ENV=${env} (sem checkpoint anterior)` };
    }
    // Hora seguinte ao ultimo checkpoint: processa so o que falta.
    const from = new Date(parseHourTarget(last).getTime() + 3600_000);
    return { from, to: now, source: `incremental desde ${last}` };
  }

  if (args.window !== undefined) {
    switch (args.window) {
      case '24h':
        return { from: new Date(now.getTime() - 24 * 3600_000), to: now, source: '--window 24h' };
      case '30d':
        return { from: new Date(now.getTime() - 30 * 24 * 3600_000), to: now, source: '--window 30d' };
      case 'full':
        return { from: new Date(GH_ARCHIVE_START.getTime()), to: now, source: '--window full' };
    }
  }

  const env = process.env.GU_ENV ?? 'dev';
  return { ...envWindow, source: `GU_ENV=${env}` };
}

/**
 * dataDir default './data/gharchive' resolvido contra a RAIZ do monorepo.
 *
 * `pnpm --filter @gu/pipeline cli` roda com cwd = packages/pipeline; sem a
 * subida ate pnpm-workspace.yaml (o marcador do monorepo), o archive gravaria
 * dentro do pacote, fora de onde o dev olha. Mesmo padrao do GU-006
 * (resolveOutDir). INIT_CWD e indefinido no pnpm 10 — o walk pelo filesystem
 * e a unica forma confiavel.
 */
function resolveDataDir(): string {
  let cursor = process.cwd();
  for (;;) {
    if (existsSync(join(cursor, 'pnpm-workspace.yaml'))) {
      return join(cursor, 'data', 'gharchive');
    }
    const parent = dirname(cursor);
    if (parent === cursor) {
      break;
    }
    cursor = parent;
  }
  return resolve('data', 'gharchive');
}

/** Renderiza uma linha de progresso (sem dependencias, sem cores). */
function formatProgressLine(update: ProgressUpdate): string {
  const percent = update.totalHours > 0 ? Math.floor((update.doneHours / update.totalHours) * 100) : 100;
  const rate =
    update.eventsPerSec >= 1000
      ? `${(update.eventsPerSec / 1000).toFixed(1)}k`
      : `${Math.round(update.eventsPerSec)}`;
  return (
    `${String(percent).padStart(3)}% | ${update.doneHours}/${update.totalHours} horas | ` +
    `${rate} evt/s | ETA ${formatEtaMs(update.etaMs)} | ${update.hourTarget} (${update.status})`
  );
}

/**
 * Progresso: barra simples com \r no stderr quando TTY; linha por hora quando
 * nao-TTY (CI, redirecionamento). Nenhuma biblioteca de terminal.
 */
function makeProgressRenderer(log: (message: string) => void): (update: ProgressUpdate) => void {
  if (process.stderr.isTTY === true) {
    return (update: ProgressUpdate): void => {
      process.stderr.write(`\r[ingest] ${formatProgressLine(update)}`);
    };
  }
  return (update: ProgressUpdate): void => {
    log(`hora ${update.hourTarget}: ${update.status} — ${formatProgressLine(update)}`);
  };
}

async function runCli(argv: readonly string[]): Promise<void> {
  const subcommand = argv[0];
  if (subcommand === 'stats') {
    await runStats(argv.slice(1));
    return;
  }
  if (subcommand === 'coverage') {
    await runCoverage(argv.slice(1), {
      clickhouse: createClient(clickhouseConfigFromEnv()),
      pool: new Pool({ ...pgConfigFromEnv(), max: 4 }),
    });
    return;
  }
  if (subcommand === 'resolve-language') {
    await runResolveLanguage(argv.slice(1));
    return;
  }
  if (subcommand === 'sync-devs') {
    await runSyncDevs(argv.slice(1));
    return;
  }
  if (subcommand === 'sync-universe') {
    await runSyncUniverse(argv.slice(1));
    return;
  }
  if (subcommand === 'sync-moons') {
    await runSyncMoonsCli(argv.slice(1), {
      clickhouse: createClient(clickhouseConfigFromEnv()),
      pool: new Pool({ ...pgConfigFromEnv(), max: 4 }),
    });
    return;
  }
  if (subcommand === 'build-dev-shards') {
    await runBuildDevShardsCli(argv.slice(1), {
      pool: new Pool({ ...pgConfigFromEnv(), max: 4 }),
      s3: tileWriterConfigFromEnv(),
    });
    return;
  }
  if (subcommand === 'build-search-index') {
    await runBuildSearchIndexCli(argv.slice(1), {
      pool: new Pool({ ...pgConfigFromEnv(), max: 4 }),
      s3: tileWriterConfigFromEnv(),
    });
    return;
  }
  if (subcommand === 'reconcile') {
    await runReconcileCli(argv.slice(1), {
      clickhouse: createClient(clickhouseConfigFromEnv()),
      pool: new Pool({ ...pgConfigFromEnv(), max: 4 }),
    });
    return;
  }
  if (subcommand === 'classify-stars') {
    await runClassifyStars(argv.slice(1), {
      pool: new Pool({ ...pgConfigFromEnv(), max: 4 }),
    });
    return;
  }
  if (subcommand === 'classify-galaxies') {
    await runClassifyGalaxies(argv.slice(1), {
      clickhouse: createClient(clickhouseConfigFromEnv()),
      pool: new Pool({ ...pgConfigFromEnv(), max: 4 }),
    });
    return;
  }
  if (subcommand === 'classify-black-holes') {
    await runClassifyBlackHoles(argv.slice(1), {
      clickhouse: createClient(clickhouseConfigFromEnv()),
      pool: new Pool({ ...pgConfigFromEnv(), max: 4 }),
    });
    return;
  }
  if (subcommand === 'classify-nebulas') {
    await runClassifyNebulas(argv.slice(1), {
      clickhouse: createClient(clickhouseConfigFromEnv()),
      pool: new Pool({ ...pgConfigFromEnv(), max: 4 }),
    });
    return;
  }
  if (subcommand === 'classify-constellations') {
    await runClassifyConstellations(argv.slice(1), {
      clickhouse: createClient(clickhouseConfigFromEnv()),
      pool: new Pool({ ...pgConfigFromEnv(), max: 4 }),
    });
    return;
  }
  if (subcommand === 'apply-opt-out') {
    await runApplyOptOut(argv.slice(1), {
      pool: new Pool({ ...pgConfigFromEnv(), max: 4 }),
    });
    return;
  }
  if (subcommand === 'spatialize-galaxies') {
    await runSpatializeGalaxies(argv.slice(1), {
      pool: new Pool({ ...pgConfigFromEnv(), max: 4 }),
    });
    return;
  }
  if (subcommand === 'spatialize-stars') {
    await runSpatializeStars(argv.slice(1), {
      pool: new Pool({ ...pgConfigFromEnv(), max: 4 }),
    });
    return;
  }
  if (subcommand === 'build-universe') {
    await runBuildUniverse(argv.slice(1), {
      clickhouse: createClient(clickhouseConfigFromEnv()),
      pool: new Pool({ ...pgConfigFromEnv(), max: 4 }),
      s3: tileWriterConfigFromEnv(),
    });
    return;
  }
  if (subcommand === 'inspect-tile') {
    await runInspectTile(argv.slice(1));
    return;
  }
  if (subcommand !== 'ingest') {
    throw new RangeError(
      `subcomando desconhecido: ${JSON.stringify(subcommand)} ` +
        `(esperado 'ingest' | 'stats' | 'sync-devs' | 'sync-universe' | 'sync-moons' | 'build-dev-shards' | 'build-search-index' | 'reconcile' | 'resolve-language' | 'coverage' | 'classify-stars' | 'classify-galaxies' | 'classify-black-holes' | 'classify-nebulas' | 'classify-constellations' | 'apply-opt-out' | 'spatialize-galaxies' | 'spatialize-stars' | 'build-universe' | 'inspect-tile')`,
    );
  }
  const args = parseIngestArgs(argv);
  const log = (message: string): void => console.log(`[ingest] ${message}`);
  const pool = new Pool({ ...pgConfigFromEnv(), max: 4 });
  const clickhouse = createClient(clickhouseConfigFromEnv());
  try {
    const { from, to, source } = await resolveWindow(args, pool);
    log(`janela resolvida (${source}): ${from.toISOString()}..${to.toISOString()}`);
    const downloader = new GhArchiveDownloader({
      // O orquestrador baixa hora a hora (sequencial); concurrency 1 por
      // clareza — downloadMany nao participa deste caminho.
      concurrency: 1,
      log,
    });
    const report = await ingestWindow({
      clickhouse,
      pool,
      downloader,
      from,
      to,
      dataDir: resolveDataDir(),
      dryRun: args.dryRun,
      log,
      progress: makeProgressRenderer(log),
    });
    if (process.stderr.isTTY === true) {
      process.stderr.write('\n');
    }
    if (report.lockHeldByOther) {
      console.log('[ingest] saindo: outro run de ingestao esta ativo (exit 0 — resultado esperado)');
    }
  } finally {
    await pool.end();
    clickhouse.close();
  }
}

async function runStats(argv: readonly string[]): Promise<void> {
  const args = parseStatsArgs(argv);
  if (!args.report) {
    return;
  }
  const pool = new Pool({ ...pgConfigFromEnv(), max: 2 });
  const clickhouse = createClient(clickhouseConfigFromEnv());
  try {
    const report = await collectStats(clickhouse, pool, resolveDataDir());
    console.log(formatStatsReport(report));
  } finally {
    await pool.end();
    clickhouse.close();
  }
}

export interface ParsedCoverageArgs {
  gate: boolean;
  thresholdPct: number;
}

/** Parse puro de coverage (unit-testavel sem spawn). */
export function parseCoverageArgs(argv: readonly string[]): ParsedCoverageArgs {
  const args: ParsedCoverageArgs = { gate: false, thresholdPct: DEFAULT_COVERAGE_THRESHOLD_PCT };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const value = argv[i + 1];
    switch (arg) {
      case '--gate':
        args.gate = true;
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

/**
 * Relatorio de cobertura de linguagem (GU-205). Calcula a metrica, persiste o
 * historico e — com --gate — aborta (exit 1) com erro claro se o universo nao
 * pode ser publicado honestamente (mesmo assert que o build-universe reusa).
 *
 * Dependencias injetaveis (follow-up ALTO do verify de GU-205, mutacao M10):
 * o teste de gate precisa do caminho CLI inteiro sem tocar bancos reais —
 * `clickhouse`/`pool` sao os fakes e `setExitCode` captura o exit code em vez
 * de setar `process.exitCode`. Defaults preservam o comportamento do processo.
 */
export interface RunCoverageDeps {
  clickhouse: ClickHouseClient;
  pool: Pool;
  log?: (message: string) => void;
  out?: (message: string) => void;
  err?: (message: string) => void;
  setExitCode?: (code: number) => void;
}

export async function runCoverage(argv: readonly string[], deps: RunCoverageDeps): Promise<void> {
  const args = parseCoverageArgs(argv);
  const log = deps.log ?? ((message: string): void => console.log(`[coverage] ${message}`));
  const out = deps.out ?? ((message: string): void => console.log(message));
  const err = deps.err ?? ((message: string): void => console.error(message));
  const setExitCode = deps.setExitCode ?? ((code: number): void => { process.exitCode = code; });
  const { clickhouse, pool } = deps;
  try {
    let report: LanguageCoverageReport;
    try {
      report = await computeLanguageCoverage({ clickhouse, pool, log });
    } catch (error) {
      log(`falha ao calcular: ${error instanceof Error ? error.message : String(error)}`);
      setExitCode(1);
      return;
    }
    out(formatCoverageReport(report));
    try {
      await recordLanguageCoverage(pool, report);
      log('historico persistido');
    } catch (error) {
      log(`aviso: historico nao persistido: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (args.gate) {
      try {
        assertLanguageCoverageGate(report, { thresholdPct: args.thresholdPct });
        out(`gate PASS: coverage >= ${args.thresholdPct}% com metrica complete`);
      } catch (error) {
        err(`gate: ${error instanceof CoverageGateError ? error.message : String(error)}`);
        setExitCode(1);
      }
    }
  } finally {
    await pool.end();
    clickhouse.close();
  }
}

export interface ParsedResolveLanguageArgs {
  once: boolean;
  pollMs: number;
  pageSize: number;
  metricsMs: number;
}

export const DEFAULT_POLL_IDLE_MS = 60_000;
export const DEFAULT_METRICS_MS = 60_000;

/** Parse puro de resolve-language (unit-testavel sem spawn). */
export function parseResolveLanguageArgs(argv: readonly string[]): ParsedResolveLanguageArgs {
  const args: ParsedResolveLanguageArgs = {
    once: false,
    pollMs: DEFAULT_POLL_IDLE_MS,
    pageSize: 1000,
    metricsMs: DEFAULT_METRICS_MS,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const value = argv[i + 1];
    switch (arg) {
      case '--once':
        args.once = true;
        break;
      case '--poll-ms': {
        args.pollMs = parsePositiveInt('--poll-ms', value);
        i += 1;
        break;
      }
      case '--page-size': {
        args.pageSize = parsePositiveInt('--page-size', value);
        i += 1;
        break;
      }
      case '--metrics-ms': {
        args.metricsMs = parsePositiveInt('--metrics-ms', value);
        i += 1;
        break;
      }
      default:
        throw new RangeError(`argumento desconhecido: ${JSON.stringify(arg)}`);
    }
  }
  return args;
}

function parsePositiveInt(flag: string, value: string | undefined): number {
  if (value === undefined) {
    throw new RangeError(`${flag} exige um valor inteiro positivo`);
  }
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1) {
    throw new RangeError(`${flag} deve ser inteiro positivo, recebido: ${JSON.stringify(value)}`);
  }
  return parsed;
}

/** Linha de metricas do worker (criterio #5 — expostas no log, sem servidor). */
function formatWorkerMetrics(metrics: WorkerMetricsSnapshot): string {
  const statuses = Object.entries(metrics.byStatus)
    .map(([status, count]) => `${status}:${count}`)
    .join(' ');
  return (
    `resolvidos=${metrics.reposResolvedTotal} taxa=${metrics.ratePerHour.toFixed(1)}/h ` +
    `fila(ultima pagina)=${metrics.queueSize} paginas=${metrics.pages} erros=${metrics.errors}` +
    (Object.keys(metrics.byStatus).length > 0 ? ` statuses={${statuses}}` : '') +
    (metrics.queueExhausted ? ' fila=exausta' : '')
  );
}

/** Worker continuo de resolucao de linguagem (GU-204) — so sai por erro fatal ou Ctrl+C. */
async function runResolveLanguage(argv: readonly string[]): Promise<void> {
  const args = parseResolveLanguageArgs(argv);
  const log = (message: string): void => console.log(`[resolve-language] ${message}`);
  const pool = new Pool({ ...pgConfigFromEnv(), max: 4 });
  const clickhouse = createClient(clickhouseConfigFromEnv());
  const abort = new AbortController();
  const onSignal = (): void => abort.abort();
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);
  let metricsTimer: NodeJS.Timeout | undefined;
  try {
    const worker = new LanguageWorker({
      ranking: (cursor) =>
        listRepoRankingPage({ clickhouse, pool, cursor, pageSize: args.pageSize, log }),
      client: new GitHubClient({ config: githubAppConfigFromEnv(), log }),
      store: new PostgresRepoLanguageStore(pool),
      log,
    });
    metricsTimer = setInterval(() => {
      log(`metricas ${formatWorkerMetrics(worker.metricsSnapshot())}`);
    }, args.metricsMs);
    metricsTimer.unref();

    if (args.once) {
      log('passada unica iniciada');
      await worker.runOnce(abort.signal);
      log(`passada unica concluida: ${formatWorkerMetrics(worker.metricsSnapshot())}`);
      return;
    }

    log(`worker iniciado (poll ${args.pollMs}ms, page ${args.pageSize}) — Ctrl+C para parar`);
    await worker.runForever(abort.signal, args.pollMs);
    log(`encerrado (graceful): ${formatWorkerMetrics(worker.metricsSnapshot())}`);
  } finally {
    if (metricsTimer !== undefined) {
      clearInterval(metricsTimer);
    }
    process.off('SIGINT', onSignal);
    process.off('SIGTERM', onSignal);
    await pool.end();
    clickhouse.close();
  }
}

/** Parse puro de sync-devs: so o tamanho de pagina opcional. */
export interface ParsedSyncDevsArgs {
  pageSize: number;
}

export function parseSyncDevsArgs(argv: readonly string[]): ParsedSyncDevsArgs {
  const args: ParsedSyncDevsArgs = { pageSize: SYNC_DEVS_PAGE_SIZE };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const value = argv[i + 1];
    switch (arg) {
      case '--page-size': {
        args.pageSize = parsePositiveInt('--page-size', value);
        i += 1;
        break;
      }
      default:
        throw new RangeError(`argumento desconhecido: ${JSON.stringify(arg)}`);
    }
  }
  return args;
}

/** Sync de devs (GU-303): refresh da fatia + sync do ClickHouse para o Postgres. */
async function runSyncDevs(argv: readonly string[]): Promise<void> {
  const args = parseSyncDevsArgs(argv);
  const log = (message: string): void => console.log(`[sync-devs] ${message}`);
  const pool = new Pool({ ...pgConfigFromEnv(), max: 4 });
  const clickhouse = createClient(clickhouseConfigFromEnv());
  try {
    log('refresh de mv_dev_totals iniciado');
    const refresh = await refreshDevTotals(clickhouse, (m) => log(m));
    const result = await syncDevs({ clickhouse, pool, pageSize: args.pageSize, log });
    log(
      `concluido: ${result.lidos} lidos, ${result.inseridos} inseridos, ` +
        `${result.atualizados} atualizados, ${result.marcados} marcados, ` +
        `${result.semLogin} sem login (refresh: ${refresh.devs} devs em ${refresh.elapsedMs}ms; ` +
        `sync em ${result.elapsedMs}ms)`,
    );
    // GU-305 (L3-05): fim do run com as duas stores frescas — reconciliacao
    // automatica, por default, nunca opt-in (aceite #4). Alerta registra e
    // loga; so o `pipeline reconcile --gate` aborta (exit 1) — o sync nunca
    // morre por divergencia (aceite #5; decisoes no header da tarefa).
    await reconcileAfterSyncs(clickhouse, pool, log);
  } finally {
    await pool.end();
    clickhouse.close();
  }
}

/**
 * Sync L3 de repos, orgs e metricas mensais (GU-304) + luas (GU-701). RODA EM
 * ORDEM: orgs -> repos -> moons -> metrics — o sync de repos resolve owner por
 * login em devs (orgs entram em devs por este sync; 'sync-devs' do GU-303 roda
 * antes para os devs de pessoa existirem); o sync-moons atualiza
 * repos.issues_open/prs_open a partir de mv_repo_moons (DEPOIS de repos criar
 * os planetas; antes das metricas, que nao dependem das luas).
 */
async function runSyncUniverse(argv: readonly string[]): Promise<void> {
  const args = parseSyncDevsArgs(argv);
  const log = (message: string): void => console.log(`[sync-universe] ${message}`);
  const pool = new Pool({ ...pgConfigFromEnv(), max: 4 });
  const clickhouse = createClient(clickhouseConfigFromEnv());
  try {
    const orgs = await syncOrgs({ clickhouse, pool, log: (m) => log(`orgs: ${m}`) });
    log(
      `orgs concluido: ${orgs.lidos} lidas, ${orgs.inseridos} inseridas, ` +
        `${orgs.atualizados} atualizadas, ${orgs.membrosInseridos} membros inseridos, ` +
        `${orgs.unresolved} unresolved (${orgs.elapsedMs}ms)`,
    );
    const repos = await syncRepos({ clickhouse, pool, pageSize: args.pageSize, log: (m) => log(`repos: ${m}`) });
    log(
      `repos concluido: ${repos.lidos} lidos, ${repos.inseridos} inseridos, ` +
        `${repos.atualizados} atualizados, ${repos.unresolved} unresolved ` +
        `(${repos.elapsedMs}ms)`,
    );
    // GU-701: luas dos planetas (issues/PRs abertos) — DEPOIS do sync-repos,
    // que cria os planetas a partir de mv_repo_stars (sem Watch/ForkEvent, o
    // UPDATE do sync-moons nao acha linha e conta em unresolved).
    const moons = await syncMoons({ clickhouse, pool, log: (m) => log(`moons: ${m}`) });
    log(
      `moons concluido: ${moons.lidos} lidos, ${moons.atualizados} atualizados, ` +
        `${moons.unresolved} unresolved, ${moons.clamps} clamps de delta negativo ` +
        `(${moons.elapsedMs}ms)`,
    );
    const metrics = await syncMetrics({ clickhouse, pool, log: (m) => log(`metrics: ${m}`) });
    log(
      `metrics concluido: ${metrics.lidos} lidos, ${metrics.inseridos} inseridos, ` +
        `${metrics.atualizados} atualizados (janela ${metrics.windowStart}..${metrics.windowEnd}, ` +
        `${metrics.elapsedMs}ms)`,
    );
    // GU-305: fim do run de universo completo (orgs tocaram devs) — mesma
    // reconciliacao automatica do sync-devs (aceite #4).
    await reconcileAfterSyncs(clickhouse, pool, log);
  } finally {
    await pool.end();
    clickhouse.close();
  }
}

// ---------------------------------------------------------------------------
// GU-701: sync-moons (luas dos planetas — L7)
// ---------------------------------------------------------------------------

/**
 * Dependencias injetaveis do CLI de luas: `clickhouse`/`pool` fakes nos
 * testes do caminho inteiro (mesmo contrato do reconcile).
 */
export interface RunSyncMoonsDeps {
  clickhouse: ClickHouseClient;
  pool: Pool;
  log?: (message: string) => void;
  out?: (message: string) => void;
  setExitCode?: (code: number) => void;
}

/**
 * Sync das luas dos planetas (GU-701): le mv_repo_moons (ClickHouse), computa
 * o delta de issues/PRs abertos NO TS (regra #2) e atualiza
 * repos.issues_open/prs_open por pagina (convergente, sem stage). Clamp de
 * delta negativo e log ALTO + contagem — nunca silencioso. Roda dentro do
 * sync-universe (orgs -> repos -> moons -> metrics); standalone para re-runs.
 */
export async function runSyncMoonsCli(argv: readonly string[], deps: RunSyncMoonsDeps): Promise<void> {
  const args = parseSyncDevsArgs(argv);
  const log = deps.log ?? ((message: string): void => console.log(`[sync-moons] ${message}`));
  const out = deps.out ?? ((message: string): void => console.log(message));
  const setExitCode = deps.setExitCode ?? ((code: number): void => { process.exitCode = code; });
  const { clickhouse, pool } = deps;
  try {
    log(`iniciando (page-size ${args.pageSize})`);
    let result;
    try {
      result = await syncMoons({ clickhouse, pool, pageSize: args.pageSize, log });
    } catch (error) {
      log(`falha ao sincronizar luas: ${error instanceof Error ? error.message : String(error)}`);
      setExitCode(1);
      return;
    }
    out(
      `sync de luas concluido: ${result.lidos} lidos, ${result.atualizados} atualizados, ` +
        `${result.unresolved} unresolved, ${result.clamps} clamps de delta negativo ` +
        `(anomalia de janela parcial — GH Archive comeca em 2011-02-12; janela local e parcial ` +
        `enquanto o gate GU-108 nao liberar o backfill completo)`,
    );
  } finally {
    await pool.end();
    clickhouse.close();
  }
}

// ---------------------------------------------------------------------------
// GU-701: build-dev-shards (shards de detalhe — L7-01)
// ---------------------------------------------------------------------------

/** Args parseados do build-dev-shards. */
export interface ParsedBuildDevShardsArgs {
  /** Versao do path (`devs/{version}/`). Default: instante do build (ISO). */
  version: string;
  /** Grava os MESMOS bytes brotli em disco (sem S3) — testes/inspecao. */
  outDir?: string;
}

/**
 * Parse puro do build-dev-shards: `--version` (ISO com Z obrigatorio) e
 * `--out <dir>` (grava brotli em disco em vez de subir ao S3). Sem `--out` o
 * default e upload via S3 (tileWriterConfigFromEnv). Desconhecido -> RangeError.
 */
export function parseBuildDevShardsArgs(argv: readonly string[]): ParsedBuildDevShardsArgs {
  const args: ParsedBuildDevShardsArgs = { version: new Date().toISOString() };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const value = argv[i + 1];
    switch (arg) {
      case '--version': {
        if (value === undefined || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value)) {
          throw new RangeError(
            `--version deve ser ISO 8601 UTC com milissegundos (ex.: 2026-08-18T12:00:00.000Z), recebido: ${JSON.stringify(value)}`,
          );
        }
        args.version = value;
        i += 1;
        break;
      }
      case '--out': {
        if (value === undefined || value.trim() === '') {
          throw new RangeError('--out exige um diretorio');
        }
        args.outDir = value;
        i += 1;
        break;
      }
      default:
        throw new RangeError(`argumento desconhecido: ${JSON.stringify(arg)}`);
    }
  }
  return args;
}

/**
 * Dependencias injetaveis do CLI de shards (mesmo contrato dos demais runs).
 */
export interface RunBuildDevShardsDeps {
  pool: Pool;
  s3?: TileWriterS3Options;
  log?: (message: string) => void;
  out?: (message: string) => void;
  setExitCode?: (code: number) => void;
}

/**
 * Constroi e publica os shards de detalhe (GU-701, L7-01): keyset sobre a
 * fatia limpa (in_universe=true, opt-out ja aplicado por GU-404), 3 queries
 * por shard (planetas com luas, orgs, historico), validacao Zod na fronteira,
 * brotli q11 + Cache-Control immutable (mesmo padrao dos tiles). Sem `--out`,
 * sobe ao S3 com retry/backoff explicito; `--out` grava os MESMOS bytes em
 * disco (testes e inspecao).
 */
export async function runBuildDevShardsCli(
  argv: readonly string[],
  deps: RunBuildDevShardsDeps,
): Promise<void> {
  const args = parseBuildDevShardsArgs(argv);
  const log = deps.log ?? ((message: string): void => console.log(`[build-dev-shards] ${message}`));
  const out = deps.out ?? ((message: string): void => console.log(message));
  const setExitCode = deps.setExitCode ?? ((code: number): void => { process.exitCode = code; });
  const { pool } = deps;
  try {
    log(
      `iniciando (version ${args.version}${args.outDir !== undefined ? `, --out ${args.outDir}` : ', upload S3'})`,
    );
    let result: BuildDevShardsResult;
    try {
      result = await buildDevShards({
        pool,
        s3: deps.s3,
        outDir: args.outDir,
        version: args.version,
        log,
      });
    } catch (error) {
      log(`falha ao construir shards: ${error instanceof Error ? error.message : String(error)}`);
      setExitCode(1);
      return;
    }
    out(formatDevShardsReport(result));
  } finally {
    await pool.end();
  }
}

// ---------------------------------------------------------------------------
// GU-702: build-search-index (indice de busca estatico — L7-02)
// ---------------------------------------------------------------------------

/** Args parseados do build-search-index. */
export interface ParsedBuildSearchIndexArgs {
  /** Versao do path (`search/{version}/`). Default: instante do build (ISO). */
  version: string;
  /** Grava os MESMOS bytes brotli em disco (sem S3) — testes/inspecao. */
  outDir?: string;
}

/**
 * Parse puro do build-search-index: mesmo contrato de args do build-dev-shards
 * (`--version` ISO com Z obrigatorio, `--out <dir>`). Sem `--out` o default e upload via
 * S3 (tileWriterConfigFromEnv). Desconhecido -> RangeError.
 */
export function parseBuildSearchIndexArgs(argv: readonly string[]): ParsedBuildSearchIndexArgs {
  const args: ParsedBuildSearchIndexArgs = { version: new Date().toISOString() };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const value = argv[i + 1];
    switch (arg) {
      case '--version': {
        if (value === undefined || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value)) {
          throw new RangeError(
            `--version deve ser ISO 8601 UTC com milissegundos (ex.: 2026-08-18T12:00:00.000Z), recebido: ${JSON.stringify(value)}`,
          );
        }
        args.version = value;
        i += 1;
        break;
      }
      case '--out': {
        if (value === undefined || value.trim() === '') {
          throw new RangeError('--out exige um diretorio');
        }
        args.outDir = value;
        i += 1;
        break;
      }
      default:
        throw new RangeError(`argumento desconhecido: ${JSON.stringify(arg)}`);
    }
  }
  return args;
}

/**
 * Dependencias injetaveis do CLI do indice de busca (mesmo contrato do dev-shards).
 */
export interface RunBuildSearchIndexDeps {
  pool: Pool;
  s3?: TileWriterS3Options;
  log?: (message: string) => void;
  out?: (message: string) => void;
  setExitCode?: (code: number) => void;
}

/**
 * Constroi e publica o indice de busca (GU-702, L7-02): keyset sobre a fatia limpa
 * posicionada (mesma fonte do octree), particao por `lower(login).slice(0, 2)`, entradas
 * com login/dev_id/position/galaxy_id (fly-to sem segundo request), brotli q11 +
 * Cache-Control immutable, manifest Zod publicado DEPOIS dos shards (nunca versao com
 * shard faltando). Sem `--out`, sobe ao S3 com retry/backoff explicito; `--out` grava os
 * MESMOS bytes em disco (testes e inspecao).
 */
export async function runBuildSearchIndexCli(
  argv: readonly string[],
  deps: RunBuildSearchIndexDeps,
): Promise<void> {
  const args = parseBuildSearchIndexArgs(argv);
  const log = deps.log ?? ((message: string): void => console.log(`[build-search-index] ${message}`));
  const out = deps.out ?? ((message: string): void => console.log(message));
  const setExitCode = deps.setExitCode ?? ((code: number): void => { process.exitCode = code; });
  const { pool } = deps;
  try {
    log(
      `iniciando (version ${args.version}${args.outDir !== undefined ? `, --out ${args.outDir}` : ', upload S3'})`,
    );
    let result: BuildSearchIndexResult;
    try {
      result = await buildSearchIndex({
        pool,
        s3: deps.s3,
        outDir: args.outDir,
        version: args.version,
        log,
      });
    } catch (error) {
      log(`falha ao construir indice de busca: ${error instanceof Error ? error.message : String(error)}`);
      setExitCode(1);
      return;
    }
    out(formatSearchIndexReport(result));
  } finally {
    await pool.end();
  }
}

/**
 * Reconciliacao automatica ao fim de um sync (GU-305, aceite #4). Por default,
 * nunca opt-in; divergencia registra + loga (alerta alto) e NUNCA derruba o
 * run — o caminho de aborto e o `reconcile --gate` (GU-1201).
 */
async function reconcileAfterSyncs(
  clickhouse: ClickHouseClient,
  pool: Pool,
  log: (message: string) => void,
): Promise<void> {
  try {
    const result = await runReconcile({
      clickhouse,
      pool,
      log: (message) => log(`reconcile: ${message}`),
    });
    for (const line of formatReconcileReport(result).split('\n')) {
      log(line);
    }
    if (!result.passed) {
      log(
        `ALERTA: reconciliacao DIVERGENTE detectada (run ${result.recordedRunId}) — ` +
          `devs divergentes registrados em reconcile_divergences para diagnostico`,
      );
    }
  } catch (error) {
    // Reconciliar e um teste no fim do run: falha de infra do proprio teste
    // (store caida entre a medicao e o registro) e logada alto mas nao
    // derruba o build que ja sincronizou — o proximo run reconcilia.
    log(`reconcile nao executado: ${error instanceof Error ? error.message : String(error)}`);
  }
}

// ---------------------------------------------------------------------------
// GU-305: reconcile standalone (--gate para abortar, padrao do coverage)
// ---------------------------------------------------------------------------

export interface ParsedReconcileArgs {
  gate: boolean;
  sampleSize: number;
  threshold: number;
}

/** Parse puro de reconcile (unit-testavel sem spawn). */
export function parseReconcileArgs(argv: readonly string[]): ParsedReconcileArgs {
  const args: ParsedReconcileArgs = {
    gate: false,
    sampleSize: reconcileSampleSizeFromEnv(),
    threshold: reconcileThresholdFromEnv(),
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const value = argv[i + 1];
    switch (arg) {
      case '--gate':
        args.gate = true;
        break;
      case '--sample-size': {
        args.sampleSize = parsePositiveInt('--sample-size', value);
        i += 1;
        break;
      }
      case '--threshold': {
        if (value === undefined) {
          throw new RangeError('--threshold exige um valor (0..1)');
        }
        const parsed = Number(value);
        // Limiar e razao de divergencia (0 = so tolera valores identicos);
        // > 1 nao faz sentido num teste de paridade entre stores.
        if (!Number.isFinite(parsed) || parsed < 0 || parsed > 1) {
          throw new RangeError(`--threshold deve ser 0..1, recebido: ${JSON.stringify(value)}`);
        }
        args.threshold = parsed;
        i += 1;
        break;
      }
      default:
        throw new RangeError(`argumento desconhecido: ${JSON.stringify(arg)}`);
    }
  }
  return args;
}

/**
 * Reconciliacao ClickHouse vs Postgres (GU-305, L3-05 — o teste exigido pelo
 * ADR-divisao-de-armazenamento). Mede, registra e loga; com --gate, exit 1 na
 * divergencia (mesmo contrato do coverage --gate — o caminho do build-universe
 * GU-1201 verifica a reconciliacao e aborta se > 0,1%).
 *
 * Dependencias injetaveis: `clickhouse`/`pool` fakes nos testes do CLI;
 * `setExitCode` captura o exit code sem tocar `process.exitCode`.
 */
export interface RunReconcileDeps {
  clickhouse: ClickHouseClient;
  pool: Pool;
  log?: (message: string) => void;
  out?: (message: string) => void;
  err?: (message: string) => void;
  setExitCode?: (code: number) => void;
}

export async function runReconcileCli(argv: readonly string[], deps: RunReconcileDeps): Promise<void> {
  const args = parseReconcileArgs(argv);
  const log = deps.log ?? ((message: string): void => console.log(`[reconcile] ${message}`));
  const out = deps.out ?? ((message: string): void => console.log(message));
  const err = deps.err ?? ((message: string): void => console.error(message));
  const setExitCode = deps.setExitCode ?? ((code: number): void => { process.exitCode = code; });
  const { clickhouse, pool } = deps;
  try {
    log(`iniciando (amostra ${args.sampleSize}, limiar ${args.threshold}${args.gate ? ', gate' : ''})`);
    let result;
    try {
      result = await runReconcile({
        clickhouse,
        pool,
        sampleSize: args.sampleSize,
        threshold: args.threshold,
        log,
      });
    } catch (error) {
      log(`falha ao reconciliar: ${error instanceof Error ? error.message : String(error)}`);
      setExitCode(1);
      return;
    }
    out(formatReconcileReport(result));
    if (args.gate) {
      if (result.passed) {
        out(`gate PASS: divergencias dentro do limiar ${args.threshold}`);
      } else {
        err(`gate REPROVADO: divergencia relativa > ${args.threshold} (run ${result.recordedRunId})`);
        setExitCode(1);
      }
    }
  } finally {
    await pool.end();
    clickhouse.close();
  }
}

// ---------------------------------------------------------------------------
// GU-401: classify-stars (classificacao em massa — L4-01)
// ---------------------------------------------------------------------------

/**
 * Dependencias injetaveis do CLI: `pool` fake nos testes do caminho inteiro;
 * `setExitCode` captura o exit code sem tocar `process.exitCode` (mesmo
 * contrato do reconcile/coverage).
 */
export interface RunClassifyStarsDeps {
  pool: Pool;
  log?: (message: string) => void;
  out?: (message: string) => void;
  setExitCode?: (code: number) => void;
}

/**
 * Classificacao em massa de cor e brilho (GU-401): aplica colorClass()/
 * brightnessClass() de @gu/schema sobre toda a fatia `devs`, grava o delta em
 * devs.color_class/brightness_class e imprime o relatorio de distribuicao
 * (aceite #5). Idempotente e retomavel pelo cursor persistido (decisao do
 * header de classify/stars.ts).
 */
export async function runClassifyStars(argv: readonly string[], deps: RunClassifyStarsDeps): Promise<void> {
  // Contrato de args identico ao sync-devs: so --page-size (GU-304 registrou
  // que os syncs reusam parseSyncDevsArgs — classify-stars faz o mesmo).
  const args = parseSyncDevsArgs(argv);
  const log = deps.log ?? ((message: string): void => console.log(`[classify-stars] ${message}`));
  const out = deps.out ?? ((message: string): void => console.log(message));
  const setExitCode = deps.setExitCode ?? ((code: number): void => { process.exitCode = code; });
  const { pool } = deps;
  try {
    log(`iniciando (page-size ${args.pageSize})`);
    let result;
    try {
      result = await classifyStars({ pool, pageSize: args.pageSize, log });
    } catch (error) {
      log(`falha ao classificar: ${error instanceof Error ? error.message : String(error)}`);
      setExitCode(1);
      return;
    }
    out(formatClassifyReport(result));
  } finally {
    await pool.end();
  }
}

// ---------------------------------------------------------------------------
// GU-402: classify-galaxies (atribuicao de galaxia — L4-02)
// ---------------------------------------------------------------------------

/**
 * Dependencias injetaveis do CLI: `clickhouse`/`pool` fakes nos testes do
 * caminho inteiro; `setExitCode` captura o exit code sem tocar
 * `process.exitCode` (mesmo contrato do classify-stars/reconcile/coverage).
 */
export interface RunClassifyGalaxiesDeps {
  clickhouse: ClickHouseClient;
  pool: Pool;
  log?: (message: string) => void;
  out?: (message: string) => void;
  setExitCode?: (code: number) => void;
}

/**
 * Atribuicao de galaxia (GU-402): junta mv_dev_language_monthly com
 * repo_languages, aplica a regra do ADR-atribuicao-de-linguagem por dev e
 * grava devs.galaxy_id + devs.languages_percentages. Imprime o relatorio de
 * distribuicao por galaxia (aceite #7). Idempotente e retomavel pelo cursor
 * persistido (decisoes do header de classify/galaxy.ts).
 */
export async function runClassifyGalaxies(
  argv: readonly string[],
  deps: RunClassifyGalaxiesDeps,
): Promise<void> {
  const args = parseSyncDevsArgs(argv);
  const log = deps.log ?? ((message: string): void => console.log(`[classify-galaxies] ${message}`));
  const out = deps.out ?? ((message: string): void => console.log(message));
  const setExitCode = deps.setExitCode ?? ((code: number): void => { process.exitCode = code; });
  const { clickhouse, pool } = deps;
  try {
    log(`iniciando (page-size ${args.pageSize})`);
    let result;
    try {
      result = await classifyGalaxies({ clickhouse, pool, pageSize: args.pageSize, log });
    } catch (error) {
      log(`falha ao classificar galaxias: ${error instanceof Error ? error.message : String(error)}`);
      setExitCode(1);
      return;
    }
    out(formatGalaxyReport(result));
  } finally {
    await pool.end();
    clickhouse.close();
  }
}

// ---------------------------------------------------------------------------
// GU-403: classify-black-holes (deteccao de buracos negros — L4-03)
// ---------------------------------------------------------------------------

/**
 * Dependencias injetaveis do CLI: `clickhouse`/`pool` fakes nos testes do
 * caminho inteiro; `setExitCode` captura o exit code sem tocar
 * `process.exitCode` (mesmo contrato do classify-stars/galaxies).
 */
export interface RunClassifyBlackHolesDeps {
  clickhouse: ClickHouseClient;
  pool: Pool;
  log?: (message: string) => void;
  out?: (message: string) => void;
  setExitCode?: (code: number) => void;
}

/**
 * Deteccao de buracos negros (GU-403): classifica o tres estados temporais
 * (star / black-hole / out) a partir do ultimo evento de cada dev em
 * events_raw, grava devs.is_black_hole + devs.last_event_at +
 * devs.in_universe e imprime o relatorio. Idempotente (decisoes do header de
 * classify/black-holes.ts).
 */
export async function runClassifyBlackHoles(
  argv: readonly string[],
  deps: RunClassifyBlackHolesDeps,
): Promise<void> {
  const args = parseSyncDevsArgs(argv);
  const log = deps.log ?? ((message: string): void => console.log(`[classify-black-holes] ${message}`));
  const out = deps.out ?? ((message: string): void => console.log(message));
  const setExitCode = deps.setExitCode ?? ((code: number): void => { process.exitCode = code; });
  const { clickhouse, pool } = deps;
  try {
    log(`iniciando (page-size ${args.pageSize})`);
    let result;
    try {
      result = await classifyBlackHoles({ clickhouse, pool, pageSize: args.pageSize, log });
    } catch (error) {
      log(`falha ao classificar buracos negros: ${error instanceof Error ? error.message : String(error)}`);
      setExitCode(1);
      return;
    }
    out(formatBlackHoleReport(result));
  } finally {
    await pool.end();
    clickhouse.close();
  }
}

// ---------------------------------------------------------------------------
// GU-405: classify-nebulas (derivacao de nebulosas — L4-05)
// ---------------------------------------------------------------------------

/**
 * Dependencias injetaveis do CLI: `clickhouse`/`pool` fakes nos testes do
 * caminho inteiro; `setExitCode` captura o exit code sem tocar
 * `process.exitCode` (mesmo contrato dos demais runs).
 */
export interface RunClassifyNebulasDeps {
  clickhouse: ClickHouseClient;
  pool: Pool;
  log?: (message: string) => void;
  out?: (message: string) => void;
  setExitCode?: (code: number) => void;
}

/** Args parseados do classify-nebulas. */
export interface ParsedNebulasArgs {
  pageSize: number;
  topN: number;
  minRepos: number;
  /** Blocklist do --blocklist (substitui a default). vazio = default. */
  blocklist: ReadonlySet<string>;
}

/**
 * Parse puro do classify-nebulas: page-size (padrao), top-n, min-repos e
 * blocklist (lista separada por virgula que SUBSTITUI a default do modulo).
 */
export function parseNebulasArgs(argv: readonly string[]): ParsedNebulasArgs {
  const args: ParsedNebulasArgs = {
    pageSize: CLASSIFY_NEBULAS_PAGE_SIZE,
    topN: NEBULA_TOP_N_DEFAULT,
    minRepos: NEBULA_MIN_REPOS_DEFAULT,
    blocklist: new Set(NEBULA_BLOCKLIST_DEFAULT),
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const value = argv[i + 1];
    switch (arg) {
      case '--page-size': {
        args.pageSize = parsePositiveInt('--page-size', value);
        i += 1;
        break;
      }
      case '--top-n': {
        args.topN = parsePositiveInt('--top-n', value);
        i += 1;
        break;
      }
      case '--min-repos': {
        args.minRepos = parsePositiveInt('--min-repos', value);
        i += 1;
        break;
      }
      case '--blocklist': {
        if (typeof value !== 'string' || value.trim() === '') {
          throw new RangeError('--blocklist exige uma lista separada por virgula');
        }
        args.blocklist = new Set(value.split(',').map((item) => item.trim()).filter((item) => item !== ''));
        i += 1;
        break;
      }
      default:
        throw new RangeError(`argumento desconhecido: ${JSON.stringify(arg)}`);
    }
  }
  return args;
}

/**
 * Derivacao de nebulosas (GU-405): agrupa repos por topic dentro de cada
 * galaxia, aplica blocklist/massa minima/top-N, calcula centroide/raio/
 * densidade e persiste em `nebulas` (migration 012). Imprime o relatorio com
 * TODAS as contagens de corte (regra 6). Idempotente (substituicao atomica).
 */
export async function runClassifyNebulas(
  argv: readonly string[],
  deps: RunClassifyNebulasDeps,
): Promise<void> {
  const args = parseNebulasArgs(argv);
  const log = deps.log ?? ((message: string): void => console.log(`[classify-nebulas] ${message}`));
  const out = deps.out ?? ((message: string): void => console.log(message));
  const setExitCode = deps.setExitCode ?? ((code: number): void => { process.exitCode = code; });
  const { clickhouse, pool } = deps;
  try {
    log(
      `iniciando (page-size ${args.pageSize}, top-n ${args.topN}, ` +
        `min-repos ${args.minRepos}, blocklist ${[...args.blocklist].sort().join(',') || '(default)'})`,
    );
    let result;
    try {
      result = await classifyNebulas({
        clickhouse,
        pool,
        pageSize: args.pageSize,
        topN: args.topN,
        minRepos: args.minRepos,
        blocklist: args.blocklist,
        log,
      });
    } catch (error) {
      log(`falha ao classificar nebulosas: ${error instanceof Error ? error.message : String(error)}`);
      setExitCode(1);
      return;
    }
    out(formatNebulaReport(result));
  } finally {
    await pool.end();
    clickhouse.close();
  }
}

// ---------------------------------------------------------------------------
// GU-406: classify-constellations (agregacao de constelacoes — L4-06)
// ---------------------------------------------------------------------------

/**
 * Dependencias injetaveis do CLI: `clickhouse`/`pool` fakes nos testes do
 * caminho inteiro; `setExitCode` captura o exit code sem tocar
 * `process.exitCode` (mesmo contrato dos demais runs).
 */
export interface RunClassifyConstellationsDeps {
  clickhouse: ClickHouseClient;
  pool: Pool;
  log?: (message: string) => void;
  out?: (message: string) => void;
  setExitCode?: (code: number) => void;
}

/** Args parseados do classify-constellations. */
export interface ParsedConstellationsArgs {
  pageSize: number;
  topN: number;
}

/**
 * Parse puro do classify-constellations: page-size e top-n (padroes do
 * modulo). Desconhecido -> RangeError (exit 1 no main).
 */
export function parseConstellationsArgs(argv: readonly string[]): ParsedConstellationsArgs {
  const args: ParsedConstellationsArgs = {
    pageSize: CLASSIFY_CONSTELLATIONS_PAGE_SIZE,
    topN: CONSTELLATION_TOP_N_DEFAULT,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const value = argv[i + 1];
    switch (arg) {
      case '--page-size': {
        args.pageSize = parsePositiveInt('--page-size', value);
        i += 1;
        break;
      }
      case '--top-n': {
        args.topN = parsePositiveInt('--top-n', value);
        i += 1;
        break;
      }
      default:
        throw new RangeError(`argumento desconhecido: ${JSON.stringify(arg)}`);
    }
  }
  return args;
}

/**
 * Agregacao de constelacoes (GU-406): ranking das orgs por soma de commits
 * dos membros, recorte explicito nas top N (default 2000), centroide e no
 * central por org, e persistencia em `constellations` (migration 013).
 * Imprime o relatorio com TODAS as contagens de corte (regra 6). Idempotente
 * (substituicao atomica).
 */
export async function runClassifyConstellations(
  argv: readonly string[],
  deps: RunClassifyConstellationsDeps,
): Promise<void> {
  const args = parseConstellationsArgs(argv);
  const log = deps.log ?? ((message: string): void => console.log(`[classify-constellations] ${message}`));
  const out = deps.out ?? ((message: string): void => console.log(message));
  const setExitCode = deps.setExitCode ?? ((code: number): void => { process.exitCode = code; });
  const { clickhouse, pool } = deps;
  try {
    log(`iniciando (page-size ${args.pageSize}, top-n ${args.topN})`);
    let result;
    try {
      result = await classifyConstellations({
        clickhouse,
        pool,
        pageSize: args.pageSize,
        topN: args.topN,
        log,
      });
    } catch (error) {
      log(`falha ao classificar constelacoes: ${error instanceof Error ? error.message : String(error)}`);
      setExitCode(1);
      return;
    }
    out(formatConstellationReport(result));
  } finally {
    await pool.end();
    clickhouse.close();
  }
}

// ---------------------------------------------------------------------------
// GU-404: apply-opt-out (lista de exclusao — L4-06)
// ---------------------------------------------------------------------------

/**
 * Dependencias injetaveis do CLI: `pool` fake nos testes do caminho inteiro;
 * `setExitCode` captura o exit code sem tocar `process.exitCode` (mesmo
 * contrato dos demais runs).
 */
export interface RunApplyOptOutDeps {
  pool: Pool;
  log?: (message: string) => void;
  out?: (message: string) => void;
  setExitCode?: (code: number) => void;
}

/**
 * Aplica a lista de opt-out (GU-404): resolve login -> dev/org, exclui em
 * ordem FK-safe (repos, vinculos, central, org, dev) e imprime o relatorio
 * com TODAS as contagens (regra 6). Rodar ANTES da espacializacao (L5).
 * Nenhum argumento — a lista mora na tabela opt_outs (migration 011).
 */
export async function runApplyOptOut(argv: readonly string[], deps: RunApplyOptOutDeps): Promise<void> {
  if (argv.length > 0) {
    throw new RangeError(
      `argumento desconhecido: ${JSON.stringify(argv[0])} (apply-opt-out nao recebe argumentos — a lista mora em opt_outs)`,
    );
  }
  const log = deps.log ?? ((message: string): void => console.log(`[apply-opt-out] ${message}`));
  const out = deps.out ?? ((message: string): void => console.log(message));
  const setExitCode = deps.setExitCode ?? ((code: number): void => { process.exitCode = code; });
  const { pool } = deps;
  try {
    log('iniciando');
    let result;
    try {
      result = await applyOptOut({ pool, log });
    } catch (error) {
      log(`falha ao aplicar opt-out: ${error instanceof Error ? error.message : String(error)}`);
      setExitCode(1);
      return;
    }
    out(formatOptOutReport(result));
  } finally {
    await pool.end();
  }
}

// ---------------------------------------------------------------------------
// GU-501: spatialize-galaxies (posicionamento das galaxias — L5-01)
// ---------------------------------------------------------------------------

/**
 * Dependencias injetaveis do CLI: `pool` fake nos testes do caminho inteiro;
 * `setExitCode` captura o exit code sem tocar `process.exitCode` (mesmo
 * contrato dos demais runs).
 */
export interface RunSpatializeGalaxiesDeps {
  pool: Pool;
  log?: (message: string) => void;
  out?: (message: string) => void;
  setExitCode?: (code: number) => void;
}

/** Args parseados do spatialize-galaxies. */
export interface ParsedSpatializeGalaxiesArgs {
  /** Escala do raio (default GALAXY_RADIUS_SCALE). */
  radiusScale: number;
  /** Margem da resolucao de colisoes (default GALAXY_OVERLAP_MARGIN). */
  margin: number;
}

/**
 * Parse puro do spatialize-galaxies: --radius-scale (decimal > 0) e --margin
 * (decimal >= 0), defaults do modulo. Desconhecido/invalido -> RangeError
 * (exit 1 no main). A geometria em si nunca vaza para SQL (regra inviolavel
 * #2) — as flags apenas sobrescrevem os defaults do TS.
 */
export function parseSpatializeGalaxiesArgs(argv: readonly string[]): ParsedSpatializeGalaxiesArgs {
  const args: ParsedSpatializeGalaxiesArgs = {
    radiusScale: GALAXY_RADIUS_SCALE,
    margin: GALAXY_OVERLAP_MARGIN,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const value = argv[i + 1];
    switch (arg) {
      case '--radius-scale': {
        args.radiusScale = parsePositiveNumber('--radius-scale', value);
        i += 1;
        break;
      }
      case '--margin': {
        args.margin = parsePositiveNumber('--margin', value, { allowZero: true });
        i += 1;
        break;
      }
      default:
        throw new RangeError(`argumento desconhecido: ${JSON.stringify(arg)}`);
    }
  }
  return args;
}

function parsePositiveNumber(
  flag: string,
  value: string | undefined,
  options: { allowZero?: boolean } = {},
): number {
  if (value === undefined) {
    throw new RangeError(`${flag} exige um valor numerico`);
  }
  const parsed = Number(value);
  const minimum = options.allowZero === true ? 0 : Number.EPSILON;
  if (!Number.isFinite(parsed) || parsed < minimum) {
    throw new RangeError(
      `${flag} deve ser numerico ${options.allowZero === true ? '>= 0' : '> 0'}, recebido: ${JSON.stringify(value)}`,
    );
  }
  return parsed;
}

/**
 * Posicionamento das galaxias (GU-501): um GROUP BY sobre devs.galaxy_id,
 * layout deterministico em espiral logaritmica (id -> ponto via FNV-1a) e
 * substituicao atomica em `galaxies` (migration 014). Imprime o relatorio com
 * TODAS as contagens (regra 6). Idempotente — o re-run nao duplica nem
 * desloca galaxia nenhuma.
 */
export async function runSpatializeGalaxies(
  argv: readonly string[],
  deps: RunSpatializeGalaxiesDeps,
): Promise<void> {
  const args = parseSpatializeGalaxiesArgs(argv);
  const log = deps.log ?? ((message: string): void => console.log(`[spatialize-galaxies] ${message}`));
  const out = deps.out ?? ((message: string): void => console.log(message));
  const setExitCode = deps.setExitCode ?? ((code: number): void => { process.exitCode = code; });
  const { pool } = deps;
  try {
    log(`iniciando (radius-scale ${args.radiusScale}, margin ${args.margin})`);
    let result;
    try {
      result = await spatializeGalaxies({
        pool,
        radiusScale: args.radiusScale,
        margin: args.margin,
        log,
      });
    } catch (error) {
      log(`falha ao posicionar galaxias: ${error instanceof Error ? error.message : String(error)}`);
      setExitCode(1);
      return;
    }
    out(formatGalaxiesReport(result));
  } finally {
    await pool.end();
  }
}

// ---------------------------------------------------------------------------
// GU-503: spatialize-stars (simulacao de forcas das estrelas — L5-03)
// ---------------------------------------------------------------------------

/** Dependencias injetaveis do CLI (mesmo contrato do spatialize-galaxies). */
export interface RunSpatializeStarsDeps {
  pool: Pool;
  log?: (message: string) => void;
  out?: (message: string) => void;
  setExitCode?: (code: number) => void;
}

/** Args parseados do spatialize-stars. */
export interface ParsedSpatializeStarsArgs {
  /** Patch das constantes de forca (defaults de config.ts; valido e lança se invalido). */
  patch: ForceConfigPatch;
  /** Tamanho da pagina do keyset por galaxia (default SPATIALIZE_STARS_PAGE_SIZE). */
  pageSize: number;
  /** Modo de execucao: 'parallel' (default, GU-504) | 'serial' (opt-out explicito). */
  mode: 'parallel' | 'serial';
  /** Tamanho do pool de workers (parallel; default defaultWorkerCount() = cpus - 1). */
  workers?: number;
}

/**
 * Parse puro do spatialize-stars: --seed, --k1..--k5, --max-iterations,
 * --convergence-frac, --page-size, --workers e --serial, com defaults de
 * config.ts. A faixa fina de cada constante e validada por resolveForceConfig
 * (o parse so garante numero/forma) — calibracao corrompida lança na
 * fronteira, nunca entra em silencio no build (aceite #3). O default e
 * PARALELO (GU-504); `--serial` opta pela execucao do GU-503.
 */
export function parseSpatializeStarsArgs(argv: readonly string[]): ParsedSpatializeStarsArgs {
  const patch: ForceConfigPatch = {};
  let pageSize = SPATIALIZE_STARS_PAGE_SIZE;
  let mode: 'parallel' | 'serial' = 'parallel';
  let workers: number | undefined;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const value = argv[i + 1];
    switch (arg) {
      case '--k1':
      case '--k2':
      case '--k3':
      case '--k4':
      case '--k5': {
        const key = arg.slice(2) as 'k1' | 'k2' | 'k3' | 'k4' | 'k5';
        patch[key] = parsePositiveNumber(arg, value, { allowZero: true });
        i += 1;
        break;
      }
      case '--seed': {
        patch.seed = parseU32(arg, value);
        i += 1;
        break;
      }
      case '--max-iterations': {
        patch.maxIterations = parsePositiveInteger(arg, value);
        i += 1;
        break;
      }
      case '--convergence-frac': {
        patch.convergenceFrac = parsePositiveNumber(arg, value);
        i += 1;
        break;
      }
      case '--page-size': {
        pageSize = parsePositiveInteger(arg, value);
        i += 1;
        break;
      }
      case '--workers': {
        workers = parsePositiveInteger(arg, value);
        i += 1;
        break;
      }
      case '--serial': {
        mode = 'serial';
        break;
      }
      default:
        throw new RangeError(`argumento desconhecido: ${JSON.stringify(arg)}`);
    }
  }
  return { patch, pageSize, mode, workers };
}

function parsePositiveInteger(flag: string, value: string | undefined): number {
  if (value === undefined) {
    throw new RangeError(`${flag} exige um valor inteiro`);
  }
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 1) {
    throw new RangeError(`${flag} deve ser inteiro >= 1, recebido: ${JSON.stringify(value)}`);
  }
  return parsed;
}

function parseU32(flag: string, value: string | undefined): number {
  if (value === undefined) {
    throw new RangeError(`${flag} exige um valor inteiro`);
  }
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 0 || parsed > 0xffff_ffff) {
    throw new RangeError(
      `${flag} deve ser inteiro em 0..4294967295, recebido: ${JSON.stringify(value)}`,
    );
  }
  return parsed;
}

/**
 * Simulacao de forcas das estrelas (GU-503/GU-504): uma galaxia por vez em
 * memoria (a maior tem ~7M devs), angulo dourado + Perlin + Barnes-Hut do
 * GU-502. DEFAULT PARALELO (GU-504): galaxias concorrentes em worker_threads
 * com memoria compartilhada, pool de cpus - 1 (--workers ajusta); `--serial`
 * roda o caminho do GU-503 bit a bit. Precedencia de config: CLI > env
 * (GU_FORCE_*) > defaults de config.ts (aceite #3). Imprime o relatorio com
 * TODAS as contagens (regra 6). Idempotente por sobrescrita.
 */
export async function runSpatializeStars(
  argv: readonly string[],
  deps: RunSpatializeStarsDeps,
): Promise<void> {
  const args = parseSpatializeStarsArgs(argv);
  const log = deps.log ?? ((message: string): void => console.log(`[spatialize-stars] ${message}`));
  const out = deps.out ?? ((message: string): void => console.log(message));
  const setExitCode = deps.setExitCode ?? ((code: number): void => { process.exitCode = code; });
  const { pool } = deps;
  try {
    const config = resolveForceConfig({ ...forceConfigFromEnv(), ...args.patch });
    log(
      `iniciando (${args.mode}${args.workers !== undefined ? `, ${args.workers} worker(s)` : ''} — ` +
        `seed ${config.seed}, k1..k5 ${config.k1}/${config.k2}/${config.k3}/${config.k4}/${config.k5}, ` +
        `max-iterations ${config.maxIterations}, convergence-frac ${config.convergenceFrac}, page-size ${args.pageSize})`,
    );
    let result;
    try {
      if (args.mode === 'serial') {
        result = await spatializeStars({
          pool,
          config,
          pageSize: args.pageSize,
          log,
        });
      } else {
        result = await spatializeStarsParallel({
          pool,
          config,
          pageSize: args.pageSize,
          workers: args.workers,
          log,
        });
      }
    } catch (error) {
      log(`falha ao posicionar estrelas: ${error instanceof Error ? error.message : String(error)}`);
      setExitCode(1);
      return;
    }
    out(formatStarsReport(result));
  } finally {
    await pool.end();
  }
}

const isMain = resolve(process.argv[1] ?? '') === fileURLToPath(import.meta.url);if (isMain) {
  void runCli(process.argv.slice(2)).catch((error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    if (error instanceof RangeError) {
      // Validacao de argumento: mensagem sem o prefixo de falha de runtime.
      console.error(`erro: ${message}`);
    } else {
      console.error(`erro fatal: ${message}`);
    }
    process.exitCode = 1;
  });
}