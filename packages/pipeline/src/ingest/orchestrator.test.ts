// Testes do orquestrador de ingestao (GU-104).
//
// Parte 1 — unit com fakes (sem rede):
//   hoursInRange (inclusivo, truncamento, janela vazia, data invalida);
//   ingestWindow: skip por checkpoint done (downloader NUNCA chamado), fluxo
//   download+load, gap (404), erro de download, erro de load, dry-run sem
//   efeitos colaterais, lock ocupado, soma do relatorio, progress/ETA;
//   ingestWindowFromEnv com GU_ENV dev/staging/prod (set/unset + restauracao);
//   parseIngestArgs (CLI, unit sem spawn).
// Parte 2 — integracao ClickHouse + Postgres locais (skipIf probe de 2s):
//   janela de 3 horas numa data antiga (2015-01-01T00Z..02Z — isola das horas
//   reais do events_raw e limpa por toStartOfHour), downloader fake gravando
//   .json.gz real; idempotencia (2a execucao: processadas viram skipped);
//   lock concorrente no mesmo pool real (advisory lock por sessao).

import { createClient, type ClickHouseClient } from '@clickhouse/client';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { Pool } from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { parseIngestArgs } from '../cli.js';
import { defaultMigrationsDir, pgConfigFromEnv, runMigrations } from '../db/migrate.js';
import { getCheckpoint } from './checkpoint.js';
import type { DownloadResult } from './downloader.js';
import { clickhouseConfigFromEnv, hourTarget } from './loader.js';
import {
  hoursInRange,
  ingestWindow,
  ingestWindowFromEnv,
  lastIngestTarget,
  type IngestOptions,
  type ProgressUpdate,
} from './orchestrator.js';

const FROM = new Date('2026-07-30T14:00:00Z');
const TO = new Date('2026-07-30T15:00:00Z');
const LONG_TIMEOUT_MS = 60_000;

// ---------------------------------------------------------------------------
// Fakes
// ---------------------------------------------------------------------------

interface FakeInsertCall {
  table: string;
  values: unknown[];
  format: string;
}

/** Client ClickHouse fake: registra inserts/commands/queries e falha 1x sob demanda. */
class FakeClickHouse {
  insertCalls: FakeInsertCall[] = [];
  commands: string[] = [];
  queries: string[] = [];
  countResult = 0;
  /** Indice do insert que deve falhar UMA vez (-1 = nunca). */
  failOnInsertIndex = -1;

  async insert(params: { table: string; values: unknown[]; format: string }): Promise<void> {
    if (this.failOnInsertIndex >= 0 && this.insertCalls.length === this.failOnInsertIndex) {
      this.failOnInsertIndex = -1; // falha so uma vez: o run continua nas horas seguintes
      throw new Error('falha simulada no insert do ClickHouse');
    }
    this.insertCalls.push({ table: params.table, values: [...params.values], format: params.format });
  }

  async command(params: { query: string }): Promise<void> {
    this.commands.push(params.query);
  }

  async query(_params: { query: string }): Promise<{ json: <T>() => Promise<T> }> {
    this.queries.push(_params.query);
    const row = { c: String(this.countResult) };
    return { json: async <T>() => row as unknown as T };
  }
}

interface FakeCheckpointState {
  run_id: number;
  stage: string;
  target: string;
  status: string;
  rows: number;
  started_at: Date;
  finished_at: Date | null;
  error: string | null;
  pushes_total: number;
  pushes_without_count: number;
}

/**
 * Pool fake: implementa o SQL do checkpoint (get/upsert), o advisory lock
 * (pg_try_advisory_lock/pg_advisory_unlock) e connect()/release() — o
 * orquestrador segura o lock numa conexao dedicada.
 */
class FakePool {
  checkpoints = new Map<string, FakeCheckpointState>();
  lockResult = true;
  lockQueries: string[] = [];
  upsertCalls: Array<{ stage: string; target: string; status: string; rows: number }> = [];
  connectCalls = 0;
  releaseCalls = 0;
  private nextRunId = 1;

  async query(
    sql: string,
    params: unknown[] = [],
  ): Promise<{ rows: Array<Record<string, unknown>> }> {
    if (sql.includes('advisory')) {
      this.lockQueries.push(sql);
      return { rows: [{ locked: this.lockResult, unlocked: true }] };
    }
    if (sql.includes('FROM pipeline_runs')) {
      const [stage, target] = params as [string, string];
      const row = this.checkpoints.get(`${stage}:${target}`);
      return { rows: row === undefined ? [] : [row as unknown as Record<string, unknown>] };
    }
    const [stage, target, status, rows, startedAt, finishedAt, error, pushesTotal, pushesWithoutCount] =
      params as [
        string,
        string,
        string,
        number,
        Date,
        Date | null,
        string | null,
        number,
        number,
      ];
    const key = `${stage}:${target}`;
    const existing = this.checkpoints.get(key);
    this.checkpoints.set(key, {
      run_id: existing?.run_id ?? this.nextRunId,
      stage,
      target,
      status,
      rows,
      started_at: existing?.started_at ?? startedAt,
      finished_at: finishedAt,
      error,
      pushes_total: pushesTotal ?? 0,
      pushes_without_count: pushesWithoutCount ?? 0,
    });
    this.upsertCalls.push({ stage, target, status, rows });
    return { rows: [] };
  }

  /** A conexao "dedicada" do lock e o proprio pool fake. */
  async connect(): Promise<unknown> {
    this.connectCalls += 1;
    return this;
  }

  release(): void {
    this.releaseCalls += 1;
  }
}

/**
 * Downloader fake: registra chamadas, devolve resultado por target (default
 * 'downloaded') e, quando 'downloaded', GRAVA um .json.gz real no destino —
 * o loadHourFile (real, GU-103) abre o arquivo.
 */
class FakeDownloader {
  calls: Array<{ url: string; destination: string }> = [];
  results = new Map<string, DownloadResult>();

  async download(url: string, destination: string): Promise<DownloadResult> {
    this.calls.push({ url, destination });
    const target = basename(destination, '.json.gz');
    const result = this.results.get(target) ?? downloadedResult(url, destination);
    if (result.status === 'downloaded') {
      const lines = defaultLinesForHour(target);
      await writeFile(destination, gzipSync(Buffer.from(`${lines.join('\n')}\n`, 'utf8')));
    }
    return result;
  }
}

function downloadedResult(url: string, destination: string): DownloadResult {
  return { url, destination, status: 'downloaded', bytes: 0, resumed: false, attempts: 1, mirror: 'skipped' };
}

function gapResult(url: string, destination: string): DownloadResult {
  return { url, destination, status: 'gap', attempts: 1 };
}

function errorResult(url: string, destination: string, message: string): DownloadResult {
  return { url, destination, status: 'error', attempts: 3, error: { code: 'HTTP', message } };
}

// ---------------------------------------------------------------------------
// Helpers de fixture
// ---------------------------------------------------------------------------

let nextEventId = 9_000_000_000;

function eventLine(id: number, type: string, createdAt: string): string {
  const payload = type === 'PushEvent' ? { distinct_size: 1, size: 1 } : { ref: 'refs/heads/main' };
  return JSON.stringify({
    id: String(id),
    type,
    actor: { id, login: `dev_${id}` },
    repo: { id, name: `owner/repo_${id}` },
    payload,
    created_at: createdAt,
  });
}

/** 3 eventos dentro da hora do target ('YYYY-MM-DD-HH'), com ids unicos. */
function defaultLinesForHour(target: string): string[] {
  const parts = target.split('-').map((part) => Number(part));
  const year = parts[0] ?? 0;
  const month = parts[1] ?? 0;
  const day = parts[2] ?? 0;
  const hour = parts[3] ?? 0;
  const pad = (n: number): string => String(n).padStart(2, '0');
  const createdAt = (minute: number): string =>
    `${year}-${pad(month)}-${pad(day)}T${pad(hour)}:${pad(minute)}:00Z`;
  return [
    eventLine(nextEventId++, 'PushEvent', createdAt(5)),
    eventLine(nextEventId++, 'WatchEvent', createdAt(6)),
    eventLine(nextEventId++, 'CreateEvent', createdAt(7)),
  ];
}

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'gu-104-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

function silentLog(): (message: string) => void {
  return () => undefined;
}

function ingestOpts(
  fake: FakeClickHouse,
  pool: FakePool,
  downloader: FakeDownloader,
  from: Date,
  to: Date,
  extra?: Partial<IngestOptions>,
): IngestOptions {
  return {
    clickhouse: fake as unknown as ClickHouseClient,
    pool: pool as unknown as Pool,
    downloader,
    from,
    to,
    dataDir: '',
    log: silentLog(),
    ...extra,
  };
}

function doneCheckpoint(target: string, rows: number): FakeCheckpointState {
  return {
    run_id: 7,
    stage: 'ingest',
    target,
    status: 'done',
    rows,
    started_at: FROM,
    finished_at: FROM,
    error: null,
    pushes_total: 0,
    pushes_without_count: 0,
  };
}

// ---------------------------------------------------------------------------
// Parte 1 — unit
// ---------------------------------------------------------------------------

describe('hoursInRange', () => {
  it('cobre from..to inclusive, truncando minutos/segundos para a hora UTC', () => {
    const hours = hoursInRange(new Date('2026-07-30T14:37:12Z'), new Date('2026-07-30T15:11:00Z'));
    expect(hours).toHaveLength(2);
    expect(hours.map((hour) => hourTarget(hour))).toEqual(['2026-07-30-14', '2026-07-30-15']);
    expect(hours[0]?.getUTCMinutes()).toBe(0);
    expect(hours[1]?.getUTCSeconds()).toBe(0);
  });

  it('from == to -> 1 hora; from > to -> [] (janela vazia, nao erro)', () => {
    expect(hoursInRange(FROM, FROM)).toHaveLength(1);
    expect(hoursInRange(TO, FROM)).toEqual([]);
  });

  it('data invalida -> RangeError', () => {
    expect(() => hoursInRange(new Date('lixo'), FROM)).toThrow(RangeError);
    expect(() => hoursInRange(FROM, new Date(Number.NaN))).toThrow(RangeError);
  });
});

describe('ingestWindow — unit (fakes)', () => {
  it('hora com checkpoint done pula SEM chamar o downloader; hora limpa baixa e carrega', async () => {
    const dir = await makeTempDir();
    const fake = new FakeClickHouse();
    const pool = new FakePool();
    pool.checkpoints.set('ingest:2026-07-30-15', doneCheckpoint('2026-07-30-15', 9));
    const downloader = new FakeDownloader();

    const report = await ingestWindow(
      ingestOpts(fake, pool, downloader, FROM, TO, { dataDir: dir }),
    );

    // Hora 14: download + load (3 eventos). Hora 15: checkpoint done -> skip.
    expect(downloader.calls.map((call) => basename(call.destination))).toEqual([
      '2026-07-30-14.json.gz',
    ]);
    expect(report).toMatchObject({
      hoursPlanned: 2,
      hoursProcessed: 1,
      hoursSkipped: 1,
      hoursGap: 0,
      hoursFailed: 0,
      linesInserted: 3,
      locked: true,
      lockHeldByOther: false,
      dryRun: false,
    });
    expect(report.durationMs).toBeGreaterThanOrEqual(0);
    expect(report.windowFrom).toBe('2026-07-30T14:00:00.000Z');
    expect(report.windowTo).toBe('2026-07-30T15:00:00.000Z');

    // Checkpoint da hora processada gravado pelo loader.
    expect(pool.checkpoints.get('ingest:2026-07-30-14')?.status).toBe('done');
    expect(pool.checkpoints.get('ingest:2026-07-30-14')?.rows).toBe(3);
    // Checkpoint pre-existente nao foi reescrito.
    expect(pool.checkpoints.get('ingest:2026-07-30-15')?.rows).toBe(9);

    // Lock: adquirido e liberado na MESMA conexao dedicada.
    expect(pool.connectCalls).toBe(1);
    expect(pool.lockQueries).toHaveLength(2);
    expect(pool.lockQueries[0]).toContain('pg_try_advisory_lock');
    expect(pool.lockQueries[1]).toContain('pg_advisory_unlock');
    expect(pool.releaseCalls).toBe(1);
  });

  it('progress a cada hora com ETA e taxa; sem progress, loga linha por hora', async () => {
    const dir = await makeTempDir();
    const fake = new FakeClickHouse();
    const pool = new FakePool();
    pool.checkpoints.set('ingest:2026-07-30-15', doneCheckpoint('2026-07-30-15', 9));
    const downloader = new FakeDownloader();
    const updates: ProgressUpdate[] = [];

    const report = await ingestWindow(
      ingestOpts(fake, pool, downloader, FROM, TO, {
        dataDir: dir,
        progress: (update) => updates.push(update),
      }),
    );

    expect(updates).toHaveLength(2);
    expect(updates[0]).toMatchObject({
      hourTarget: '2026-07-30-14',
      status: 'downloaded',
      doneHours: 1,
      totalHours: 2,
      inserted: 3,
    });
    expect(updates[1]).toMatchObject({
      hourTarget: '2026-07-30-15',
      status: 'skipped',
      doneHours: 2,
      totalHours: 2,
      inserted: 3,
      etaMs: 0, // nada restante
    });
    expect(updates[1]?.elapsedMs).toBeGreaterThanOrEqual(0);
    expect(report.hoursProcessed).toBe(1);

    // Sem progress injetado: uma linha de log por hora. O filtro usa
    // 'concluidas' — o loader (GU-103) tambem loga linhas que comecam com
    // 'hora ' (as dele mostram "linhas em N batches").
    const logged: string[] = [];
    const pool2 = new FakePool();
    const downloader2 = new FakeDownloader();
    await ingestWindow(
      ingestOpts(fake, pool2, downloader2, FROM, TO, {
        dataDir: dir,
        log: (message) => logged.push(message),
      }),
    );
    expect(logged.filter((message) => message.includes('concluidas'))).toHaveLength(2);
  });

  it('download 404 (gap) conta hoursGap, nao grava checkpoint e segue', async () => {
    const dir = await makeTempDir();
    const fake = new FakeClickHouse();
    const pool = new FakePool();
    const downloader = new FakeDownloader();
    downloader.results.set('2026-07-30-14', gapResult('', ''));

    const report = await ingestWindow(
      ingestOpts(fake, pool, downloader, FROM, TO, { dataDir: dir }),
    );

    expect(report.hoursGap).toBe(1);
    expect(report.hoursProcessed).toBe(1); // hora 15 seguiu normalmente
    expect(report.hoursFailed).toBe(0);
    // Lacuna nao grava checkpoint (re-run re-testa a hora).
    expect(pool.checkpoints.has('ingest:2026-07-30-14')).toBe(false);
    expect(pool.upsertCalls.map((call) => call.target)).not.toContain('2026-07-30-14');
    expect(pool.checkpoints.get('ingest:2026-07-30-15')?.status).toBe('done');
    expect(report.linesInserted).toBe(3);
  });

  it('erro de download conta hoursFailed com a mensagem no log e segue', async () => {
    const dir = await makeTempDir();
    const fake = new FakeClickHouse();
    const pool = new FakePool();
    const downloader = new FakeDownloader();
    downloader.results.set('2026-07-30-14', errorResult('', '', 'network error: boom'));
    const logged: string[] = [];

    const report = await ingestWindow(
      ingestOpts(fake, pool, downloader, FROM, TO, {
        dataDir: dir,
        log: (message) => logged.push(message),
      }),
    );

    expect(report.hoursFailed).toBe(1);
    expect(report.hoursProcessed).toBe(1);
    expect(report.linesInserted).toBe(3);
    expect(logged.some((message) => message.includes('network error: boom'))).toBe(true);
    expect(logged.some((message) => message.includes('hoursFailed'))).toBe(true);
  });

  it('erro do loader (loadHourFile) conta hoursFailed e nao derruba o run', async () => {
    const dir = await makeTempDir();
    const fake = new FakeClickHouse();
    fake.failOnInsertIndex = 0; // 1o insert da hora 14 falha uma vez
    const pool = new FakePool();
    const downloader = new FakeDownloader();
    const logged: string[] = [];

    const report = await ingestWindow(
      ingestOpts(fake, pool, downloader, FROM, TO, {
        dataDir: dir,
        log: (message) => logged.push(message),
      }),
    );

    expect(report.hoursFailed).toBe(1);
    expect(report.hoursProcessed).toBe(1); // hora 15 OK (falha foi unica)
    expect(report.linesInserted).toBe(3);
    expect(logged.some((message) => message.includes('falhou ao carregar'))).toBe(true);
    // O loader gravou checkpoint 'error' para a hora 14 — retomada reprocessa.
    expect(pool.checkpoints.get('ingest:2026-07-30-14')?.status).toBe('error');
  });

  it('dry-run: sem lock, sem download, sem insert, sem checkpoint — so relatorio', async () => {
    const dir = await makeTempDir();
    const fake = new FakeClickHouse();
    const pool = new FakePool();
    pool.checkpoints.set('ingest:2026-07-30-15', doneCheckpoint('2026-07-30-15', 9));
    const downloader = new FakeDownloader();
    const logged: string[] = [];

    const report = await ingestWindow(
      ingestOpts(fake, pool, downloader, FROM, TO, {
        dataDir: dir,
        dryRun: true,
        log: (message) => logged.push(message),
      }),
    );

    expect(downloader.calls).toHaveLength(0);
    expect(fake.insertCalls).toHaveLength(0);
    expect(fake.commands).toHaveLength(0);
    expect(pool.upsertCalls).toHaveLength(0);
    expect(pool.connectCalls).toBe(0); // dry-run nao adquire advisory lock
    expect(pool.lockQueries).toHaveLength(0);
    expect(report).toMatchObject({
      dryRun: true,
      locked: false,
      lockHeldByOther: false,
      hoursPlanned: 2,
      hoursSkipped: 1, // a hora com checkpoint done seria pulada
      hoursProcessed: 0,
      hoursGap: 0,
      hoursFailed: 0,
      linesInserted: 0,
    });
    expect(logged.some((message) => message.includes('seriam baixadas e processadas'))).toBe(true);
  });

  it('lock ocupado: lockHeldByOther true, nenhum download, relatorio normal (exit 0)', async () => {
    const dir = await makeTempDir();
    const fake = new FakeClickHouse();
    const pool = new FakePool();
    pool.lockResult = false; // pg_try_advisory_lock -> false
    const downloader = new FakeDownloader();
    const logged: string[] = [];

    const report = await ingestWindow(
      ingestOpts(fake, pool, downloader, FROM, TO, {
        dataDir: dir,
        log: (message) => logged.push(message),
      }),
    );

    expect(report.lockHeldByOther).toBe(true);
    expect(report.locked).toBe(false);
    expect(report.hoursPlanned).toBe(2);
    expect(report.hoursProcessed).toBe(0);
    expect(downloader.calls).toHaveLength(0);
    expect(fake.insertCalls).toHaveLength(0);
    expect(pool.upsertCalls).toHaveLength(0);
    expect(logged.some((message) => message.includes('outro run de ingestao esta ativo'))).toBe(true);
    // So o try_lock (nada adquirido -> nada a liberar); conexao devolvida.
    expect(pool.lockQueries).toHaveLength(1);
    expect(pool.lockQueries[0]).toContain('pg_try_advisory_lock');
    expect(pool.releaseCalls).toBe(1);
  });
});

describe('ingestWindowFromEnv', () => {
  const originalEnv = process.env.GU_ENV;

  afterEach(() => {
    if (originalEnv === undefined) {
      delete process.env.GU_ENV;
    } else {
      process.env.GU_ENV = originalEnv;
    }
  });

  it('dev: ultimas 24h (janela de 25 arquivos horarios, from e to inclusos)', () => {
    process.env.GU_ENV = 'dev';
    const { from, to } = ingestWindowFromEnv();
    expect(to.getUTCMinutes()).toBe(0);
    expect(from.getTime()).toBe(to.getTime() - 24 * 3600_000);
    expect(hoursInRange(from, to)).toHaveLength(25);
  });

  it('staging: ultimos 30 dias', () => {
    process.env.GU_ENV = 'staging';
    const { from, to } = ingestWindowFromEnv();
    expect(to.getTime() - from.getTime()).toBe(30 * 24 * 3600_000);
    expect(hoursInRange(from, to)).toHaveLength(30 * 24 + 1);
  });

  it('prod: de 2011-02-12T00:00:00Z ate agora (range completo, ~135k horas)', () => {
    process.env.GU_ENV = 'prod';
    const { from, to } = ingestWindowFromEnv();
    expect(from.toISOString()).toBe('2011-02-12T00:00:00.000Z');
    expect(hoursInRange(from, from)).toHaveLength(1);
    expect(hoursInRange(from, to)).toHaveLength(Math.round((to.getTime() - from.getTime()) / 3600_000) + 1);
  });

  it('GU_ENV ausente -> dev; GU_ENV invalido -> RangeError', () => {
    delete process.env.GU_ENV;
    expect(ingestWindowFromEnv().from.getTime()).toBeGreaterThan(0);
    process.env.GU_ENV = 'lixo';
    expect(() => ingestWindowFromEnv()).toThrow(RangeError);
  });
});

describe('parseIngestArgs (CLI)', () => {
  it('subcomando ingest sem opcoes', () => {
    expect(parseIngestArgs(['ingest'])).toEqual({
      from: undefined,
      to: undefined,
      window: undefined,
      sinceLast: false,
      dryRun: false,
    });
  });

  it('--window 24h --dry-run (comando do verify da task)', () => {
    expect(parseIngestArgs(['ingest', '--window', '24h', '--dry-run'])).toEqual({
      from: undefined,
      to: undefined,
      window: '24h',
      sinceLast: false,
      dryRun: true,
    });
  });

  it('--from/--to e --since-last', () => {
    const args = parseIngestArgs(['ingest', '--from', '2011-02-12', '--to', '2026-07-31', '--since-last']);
    expect(args.from).toBe('2011-02-12');
    expect(args.to).toBe('2026-07-31');
    expect(args.sinceLast).toBe(true);
    expect(args.window).toBeUndefined();
  });

  it('data invalida -> RangeError', () => {
    expect(() => parseIngestArgs(['ingest', '--from', '2026-02-30'])).toThrow(RangeError);
    expect(() => parseIngestArgs(['ingest', '--to', '13/07/2026'])).toThrow(RangeError);
    expect(() => parseIngestArgs(['ingest', '--from', 'abc'])).toThrow(RangeError);
  });

  it('--window invalido, argumento desconhecido, valor faltando, sem subcomando -> RangeError', () => {
    expect(() => parseIngestArgs(['ingest', '--window', '25h'])).toThrow(RangeError);
    expect(() => parseIngestArgs(['ingest', '--bogus'])).toThrow(RangeError);
    expect(() => parseIngestArgs(['ingest', '--from'])).toThrow(RangeError);
    expect(() => parseIngestArgs(['ingest', '--window'])).toThrow(RangeError);
    expect(() => parseIngestArgs([])).toThrow(RangeError);
  });
});

// ---------------------------------------------------------------------------
// Parte 2 — integracao ClickHouse + Postgres locais
// ---------------------------------------------------------------------------

async function probeClickHouse(): Promise<boolean> {
  const config = clickhouseConfigFromEnv();
  try {
    const response = await fetch(`${config.url}/ping`, { signal: AbortSignal.timeout(2000) });
    return response.ok;
  } catch {
    return false;
  }
}

async function probePostgres(): Promise<boolean> {
  const probe = new Pool({
    ...pgConfigFromEnv(),
    database: 'postgres',
    max: 1,
    connectionTimeoutMillis: 2000,
  });
  try {
    await probe.query('SELECT 1');
    return true;
  } catch {
    return false;
  } finally {
    await probe.end();
  }
}

const localServicesAvailable = (await probeClickHouse()) && (await probePostgres());

// Banco proprio deste arquivo: o vitest roda arquivos em paralelo e os outros
// testes usam universe_test / universe_test_checkpoint / universe_test_loader.
const TEST_DATABASE = 'universe_test_orchestrator';

// Data antiga de proposito: isola as horas do teste das horas reais do
// events_raw e permite limpeza facil por toStartOfHour. Dia 01 -> idempotencia
// + gap; dia 02 -> lock concorrente.
const DAY_1_FROM = new Date('2015-01-01T00:00:00Z');
const DAY_1_TO = new Date('2015-01-01T02:00:00Z');
const DAY_2_FROM = new Date('2015-01-02T00:00:00Z');
const DAY_2_TO = new Date('2015-01-02T02:00:00Z');

interface Deferred {
  promise: Promise<void>;
  resolve: () => void;
}

function deferred(): Deferred {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

/** Downloader de integracao: grava .json.gz real; opcionalmente segura o 1o download. */
class IntegrationDownloader {
  readonly calls: Array<{ url: string; destination: string }> = [];
  readonly gapTargets: ReadonlySet<string>;
  private readonly entered: Deferred;
  private readonly hold: Deferred | null;
  private firstCallDone = false;

  constructor(options: { gapTargets?: Iterable<string>; holdFirstDownload?: Deferred | null } = {}) {
    this.gapTargets = new Set(options.gapTargets ?? []);
    this.entered = deferred();
    this.hold = options.holdFirstDownload ?? null;
  }

  /** Resolve quando o 1o download comecou (o lock do run ja foi adquirido). */
  whenEntered(): Promise<void> {
    return this.entered.promise;
  }

  async download(url: string, destination: string): Promise<DownloadResult> {
    this.calls.push({ url, destination });
    const target = basename(destination, '.json.gz');
    if (!this.firstCallDone) {
      this.firstCallDone = true;
      this.entered.resolve();
      if (this.hold !== null) {
        await this.hold.promise; // segura o run A ate o teste liberar
      }
    }
    if (this.gapTargets.has(target)) {
      return gapResult(url, destination);
    }
    const lines = defaultLinesForHour(target);
    await writeFile(destination, gzipSync(Buffer.from(`${lines.join('\n')}\n`, 'utf8')));
    return downloadedResult(url, destination);
  }
}

describe.skipIf(!localServicesAvailable)('ingestWindow — integracao ClickHouse + Postgres local', () => {
  let adminPool: Pool;
  let pool: Pool;
  let ch: ClickHouseClient;
  let tempDir = '';

  const CLEANUP_SQL =
    `ALTER TABLE events_raw DELETE WHERE ` +
    `toStartOfHour(created_at) >= toDateTime('2015-01-01 00:00:00', 'UTC') AND ` +
    `toStartOfHour(created_at) <= toDateTime('2015-01-02 02:00:00', 'UTC') ` +
    `SETTINGS mutations_sync = 2`;

  // GU-105/106/201: as MVs (default DB) nao enxergam DELETE leve — os inserts
  // do teste disparam as MVs e o CLEANUP_SQL so limpa events_raw. Sem isso,
  // cada run acumula grupos orfaos nas MVs do dev. Rodar ANTES do CLEANUP_SQL
  // (o SELECT precisa ver os dados que vao ser apagados). Uma MV por dimensao
  // de chave: commits/language por actor_id, stars/repo_commits por repo_id.
  // O DELETE por repo_id cobre o grupo (repo_id, month) da MV mensal (a hora e
  // contida em um unico mes — projecao segura, superset).
  const CLEANUP_MV_SQL: string[] = [
    `ALTER TABLE mv_dev_commits_monthly DELETE WHERE ` +
      `actor_id IN (SELECT DISTINCT actor_id FROM events_raw WHERE ` +
      `toStartOfHour(created_at) >= toDateTime('2015-01-01 00:00:00', 'UTC') AND ` +
      `toStartOfHour(created_at) <= toDateTime('2015-01-02 02:00:00', 'UTC')) ` +
      `SETTINGS mutations_sync = 2`,
    `ALTER TABLE mv_dev_language_monthly DELETE WHERE ` +
      `actor_id IN (SELECT DISTINCT actor_id FROM events_raw WHERE ` +
      `toStartOfHour(created_at) >= toDateTime('2015-01-01 00:00:00', 'UTC') AND ` +
      `toStartOfHour(created_at) <= toDateTime('2015-01-02 02:00:00', 'UTC')) ` +
      `SETTINGS mutations_sync = 2`,
    `ALTER TABLE mv_repo_stars DELETE WHERE ` +
      `repo_id IN (SELECT DISTINCT repo_id FROM events_raw WHERE ` +
      `toStartOfHour(created_at) >= toDateTime('2015-01-01 00:00:00', 'UTC') AND ` +
      `toStartOfHour(created_at) <= toDateTime('2015-01-02 02:00:00', 'UTC')) ` +
      `SETTINGS mutations_sync = 2`,
    `ALTER TABLE mv_repo_commits_monthly DELETE WHERE ` +
      `repo_id IN (SELECT DISTINCT repo_id FROM events_raw WHERE ` +
      `toStartOfHour(created_at) >= toDateTime('2015-01-01 00:00:00', 'UTC') AND ` +
      `toStartOfHour(created_at) <= toDateTime('2015-01-02 02:00:00', 'UTC')) ` +
      `SETTINGS mutations_sync = 2`,
  ];

  async function countInClickHouse(fromSql: string, toSql: string): Promise<number> {
    const result = await ch.query({
      query:
        `SELECT count() AS c FROM events_raw WHERE ` +
        `toStartOfHour(created_at) >= toDateTime('${fromSql}', 'UTC') AND ` +
        `toStartOfHour(created_at) <= toDateTime('${toSql}', 'UTC')`,
      format: 'JSONEachRow',
    });
    const rows = await result.json<{ c: string }>();
    return Number(rows[0]?.c ?? '0');
  }

  beforeAll(async () => {
    ch = createClient(clickhouseConfigFromEnv());
    adminPool = new Pool({ ...pgConfigFromEnv(), database: 'postgres', max: 1 });
    await adminPool.query('DROP DATABASE IF EXISTS universe_test_orchestrator WITH (FORCE)');
    await adminPool.query('CREATE DATABASE universe_test_orchestrator');
    pool = new Pool({ ...pgConfigFromEnv(), database: TEST_DATABASE, max: 5 });
    await runMigrations(pool, defaultMigrationsDir(import.meta.url));
    tempDir = await mkdtemp(join(tmpdir(), 'gu-104-int-'));
    // Higiene: garante que as horas do teste comecam vazias (MVs primeiro —
    // o CLEANUP_MV_SQL ve os dados antes do CLEANUP_SQL apagar events_raw).
    for (const sql of CLEANUP_MV_SQL) {
      await ch.command({ query: sql });
    }
    await ch.command({ query: CLEANUP_SQL });
  }, LONG_TIMEOUT_MS);

  afterAll(async () => {
    for (const sql of CLEANUP_MV_SQL) {
      await ch.command({ query: sql });
    }
    await ch.command({ query: CLEANUP_SQL });
    await ch.close();
    await pool.end();
    await adminPool.query('DROP DATABASE IF EXISTS universe_test_orchestrator WITH (FORCE)');
    await adminPool.end();
    if (tempDir !== '') {
      await rm(tempDir, { recursive: true, force: true });
    }
  }, LONG_TIMEOUT_MS);

  it(
    'fluxo completo real: 2 horas processadas + 1 lacuna; 2a execucao so re-testa a lacuna',
    async () => {
      const downloader = new IntegrationDownloader({ gapTargets: ['2015-01-01-01'] });

      const first = await ingestWindow({
        clickhouse: ch,
        pool,
        downloader,
        from: DAY_1_FROM,
        to: DAY_1_TO,
        dataDir: tempDir,
        log: silentLog(),
      });

      expect(first).toMatchObject({
        hoursPlanned: 3,
        hoursProcessed: 2,
        hoursSkipped: 0,
        hoursGap: 1,
        hoursFailed: 0,
        linesInserted: 6,
        locked: true,
        lockHeldByOther: false,
        dryRun: false,
      });
      expect(await countInClickHouse('2015-01-01 00:00:00', '2015-01-01 02:00:00')).toBe(6);

      // Checkpoints: horas processadas done (3 linhas); lacuna sem checkpoint.
      expect(await getCheckpoint(pool, 'ingest', '2015-01-01-00')).toMatchObject({
        status: 'done',
        rows: 3,
      });
      expect(await getCheckpoint(pool, 'ingest', '2015-01-01-02')).toMatchObject({
        status: 'done',
        rows: 3,
      });
      expect(await getCheckpoint(pool, 'ingest', '2015-01-01-01')).toBeNull();

      // Idempotencia: reprocessar nao duplica — horas done viram skipped e so
      // a lacuna (sem checkpoint) e re-testada.
      const downloader2 = new IntegrationDownloader({ gapTargets: ['2015-01-01-01'] });
      const second = await ingestWindow({
        clickhouse: ch,
        pool,
        downloader: downloader2,
        from: DAY_1_FROM,
        to: DAY_1_TO,
        dataDir: tempDir,
        log: silentLog(),
      });

      expect(second).toMatchObject({
        hoursPlanned: 3,
        hoursProcessed: 0,
        hoursSkipped: 2,
        hoursGap: 1,
        hoursFailed: 0,
        linesInserted: 0,
      });
      expect(downloader2.calls).toHaveLength(1);
      expect(basename(downloader2.calls[0]?.destination ?? '')).toBe('2015-01-01-01.json.gz');
      expect(await countInClickHouse('2015-01-01 00:00:00', '2015-01-01 02:00:00')).toBe(6);
    },
    LONG_TIMEOUT_MS,
  );

  it(
    'lock concorrente: segundo run no MESMO pool ve lockHeldByOther e nao ingere',
    async () => {
      const hold = deferred();
      const downloaderA = new IntegrationDownloader({ holdFirstDownload: hold });
      const runA = ingestWindow({
        clickhouse: ch,
        pool,
        downloader: downloaderA,
        from: DAY_2_FROM,
        to: DAY_2_TO,
        dataDir: tempDir,
        log: silentLog(),
      });
      // A chegou ao 1o download => lock adquirido (o lock vem antes do loop).
      await downloaderA.whenEntered();

      const reportB = await ingestWindow({
        clickhouse: ch,
        pool,
        downloader: new IntegrationDownloader(),
        from: DAY_2_FROM,
        to: DAY_2_TO,
        dataDir: tempDir,
        log: silentLog(),
      });
      expect(reportB.lockHeldByOther).toBe(true);
      expect(reportB.locked).toBe(false);
      expect(reportB.hoursProcessed).toBe(0);
      expect(reportB.linesInserted).toBe(0);

      hold.resolve();
      const reportA = await runA;
      expect(reportA.locked).toBe(true);
      expect(reportA.lockHeldByOther).toBe(false);
      expect(reportA.hoursProcessed).toBe(3);
      expect(reportA.hoursGap).toBe(0);
      expect(reportA.linesInserted).toBe(9);
      expect(await countInClickHouse('2015-01-02 00:00:00', '2015-01-02 02:00:00')).toBe(9);

      // O CLI usa lastIngestTarget para o --since-last: o MAX do stage deve
      // apontar para a ultima hora processada.
      expect(await lastIngestTarget(pool)).toBe('2015-01-02-02');
    },
    LONG_TIMEOUT_MS,
  );
});
