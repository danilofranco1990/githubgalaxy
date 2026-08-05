// Testes do loader de hora (GU-103).
//
// Parte 1 — unit com client ClickHouse fake e pool fake (sem rede):
//   skipped, batch >= 100k por INSERT, malformed nao aborta (com .gz real em
//   disco), dedup por event_id intra-arquivo, erro no meio grava checkpoint
//   'error' com rows parciais e relanca, batchSize invalido -> RangeError.
// Parte 2 — integracao contra o ClickHouse local (skipIf probe de 2s):
//   fluxo completo com idempotencia (segunda rodada skipped) e reparo de hora
//   apos falha parcial. O Postgres local tambem e necessario (checkpoint);
//   se qualquer um dos dois estiver fora, o bloco inteiro pula.

import { createClient, type ClickHouseClient } from '@clickhouse/client';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { Pool } from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { defaultMigrationsDir, pgConfigFromEnv, runMigrations } from '../db/migrate.js';
import { getCheckpoint, upsertCheckpoint } from './checkpoint.js';
import { clickhouseConfigFromEnv, hourTarget, loadHourFile } from './loader.js';
import { parseEventLine, type EventRow } from './parser.js';

const TEST_HOUR = new Date('2026-07-30T14:00:00Z');
const TEST_HOUR_TARGET = hourTarget(TEST_HOUR);
const TEST_HOUR_SQL = '2026-07-30 14:00:00';
// Banco proprio para este arquivo: o vitest roda arquivos em paralelo e
// migrate.test.ts / checkpoint.test.ts usam universe_test (nome compartilhado
// causaria corrida de DROP/CREATE).
const TEST_DATABASE = 'universe_test_loader';
const LONG_TIMEOUT_MS = 60_000;

// ---------------------------------------------------------------------------
// Fakes
// ---------------------------------------------------------------------------

interface FakeInsertCall {
  table: string;
  values: EventRow[];
  format: string;
}

/** Client ClickHouse fake: registra inserts/commands/queries e falha sob demanda. */
class FakeClickHouse {
  insertCalls: FakeInsertCall[] = [];
  commands: string[] = [];
  queries: string[] = [];
  countResult = 0;
  /** Indice do insert que deve falhar (-1 = nunca). */
  failOnInsertIndex = -1;

  async insert(params: { table: string; values: EventRow[]; format: string }): Promise<void> {
    if (this.failOnInsertIndex >= 0 && this.insertCalls.length === this.failOnInsertIndex) {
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

/** Pool fake: implementa so o SQL do checkpoint (get/upsert). */
class FakePool {
  checkpoints = new Map<string, FakeCheckpointState>();
  private nextRunId = 1;

  async query(
    sql: string,
    params: unknown[] = [],
  ): Promise<{ rows: Array<Record<string, unknown>> }> {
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
    return { rows: [] };
  }
}

// ---------------------------------------------------------------------------
// Helpers de fixture
// ---------------------------------------------------------------------------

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

function createdAtWithinHour(index: number): string {
  const minute = String(Math.floor(index / 60) % 60).padStart(2, '0');
  const second = String(index % 60).padStart(2, '0');
  return `2026-07-30T14:${minute}:${second}Z`;
}

async function writeGzipLines(dir: string, name: string, lines: string[]): Promise<string> {
  const path = join(dir, name);
  await writeFile(path, gzipSync(Buffer.from(`${lines.join('\n')}\n`, 'utf8')));
  return path;
}

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'gu-103-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

function silentLog(): (message: string) => void {
  return () => undefined;
}

function loadOpts(fake: FakeClickHouse, pool: FakePool, log?: (message: string) => void) {
  return {
    clickhouse: fake as unknown as ClickHouseClient,
    pool: pool as unknown as Pool,
    log: log ?? silentLog(),
  };
}

// ---------------------------------------------------------------------------
// Parte 1 — unit
// ---------------------------------------------------------------------------

describe('loadHourFile — unit (client fake)', () => {
  it('hora com checkpoint done nao le o arquivo e retorna skipped', async () => {
    const fake = new FakeClickHouse();
    const pool = new FakePool();
    pool.checkpoints.set(`ingest:${TEST_HOUR_TARGET}`, {
      run_id: 7,
      stage: 'ingest',
      target: TEST_HOUR_TARGET,
      status: 'done',
      rows: 123,
      started_at: new Date('2026-07-30T14:10:00Z'),
      finished_at: new Date('2026-07-30T14:11:00Z'),
      error: null,
      pushes_total: 90,
      pushes_without_count: 90,
    });
    // Caminho inexistente de proposito: se o loader tentasse abrir o arquivo,
    // o teste falharia com ENOENT.
    const result = await loadHourFile(
      join(await makeTempDir(), 'nao-existe.json.gz'),
      TEST_HOUR,
      loadOpts(fake, pool),
    );
    expect(result.skipped).toBe(true);
    expect(result.inserted).toBe(0);
    expect(fake.insertCalls).toHaveLength(0);
    expect(fake.queries).toHaveLength(0);
    // Skip nao reescreve cobertura: os valores vieram do run original.
    const checkpoint = await getCheckpoint(pool as unknown as Pool, 'ingest', TEST_HOUR_TARGET);
    expect(checkpoint?.pushes_total).toBe(90);
    expect(checkpoint?.pushes_without_count).toBe(90);
  });

  it('cobertura: PushEvents do formato novo contam sem contagem e logam warning', async () => {
    const dir = await makeTempDir();
    // 3 PushEvents formato novo (sem distinct_size), 1 PushEvent antigo (com),
    // 2 nao-PushEvent — os nao-PushEvent nao entram nos contadores de cobertura.
    const lines = [
      JSON.stringify({
        id: '10001', type: 'PushEvent',
        actor: { id: 1, login: 'a' }, repo: { id: 1, name: 'a/b' },
        payload: { push_id: 1, ref: 'refs/heads/main' },
        created_at: '2026-07-30T14:00:00Z',
      }),
      JSON.stringify({
        id: '10002', type: 'PushEvent',
        actor: { id: 1, login: 'a' }, repo: { id: 1, name: 'a/b' },
        payload: { push_id: 2, ref: 'refs/heads/main' },
        created_at: '2026-07-30T14:01:00Z',
      }),
      eventLine(1003, 'PushEvent', createdAtWithinHour(2)), // com distinct_size=1
      JSON.stringify({
        id: '10004', type: 'PushEvent',
        actor: { id: 1, login: 'a' }, repo: { id: 1, name: 'a/b' },
        payload: { push_id: 4, ref: 'refs/heads/main' },
        created_at: '2026-07-30T14:03:00Z',
      }),
      eventLine(1005, 'WatchEvent', createdAtWithinHour(4)),
      eventLine(1006, 'CreateEvent', createdAtWithinHour(5)),
    ];
    const filePath = await writeGzipLines(dir, 'cobertura.json.gz', lines);
    const fake = new FakeClickHouse();
    const pool = new FakePool();
    const logged: string[] = [];
    const result = await loadHourFile(filePath, TEST_HOUR, loadOpts(fake, pool, (m) => logged.push(m)));
    expect(result.pushesTotal).toBe(4);
    expect(result.pushesWithoutCount).toBe(3);
    const checkpoint = await getCheckpoint(pool as unknown as Pool, 'ingest', TEST_HOUR_TARGET);
    expect(checkpoint?.pushes_total).toBe(4);
    expect(checkpoint?.pushes_without_count).toBe(3);
    const warning = logged.find((message) => message.includes('sem payload.distinct_size'));
    expect(warning).toBeDefined();
    expect(warning ?? '').toContain('hora 2026-07-30-14');
    expect(warning ?? '').toContain('3 PushEvents sem payload.distinct_size');
    expect(warning ?? '').toContain('ADR-20260802, regra 7');
  });

  it('cobertura: hora 100% formato antigo tem without 0 e NAO loga warning', async () => {
    const dir = await makeTempDir();
    const lines = [1, 2, 3].map((n) => eventLine(9_200_000_000 + n, 'PushEvent', createdAtWithinHour(n)));
    const filePath = await writeGzipLines(dir, 'antigo.json.gz', lines);
    const fake = new FakeClickHouse();
    const pool = new FakePool();
    const logged: string[] = [];
    const result = await loadHourFile(filePath, TEST_HOUR, loadOpts(fake, pool, (m) => logged.push(m)));
    expect(result.pushesTotal).toBe(3);
    expect(result.pushesWithoutCount).toBe(0);
    expect(logged.some((message) => message.includes('sem payload.distinct_size'))).toBe(false);
    const checkpoint = await getCheckpoint(pool as unknown as Pool, 'ingest', TEST_HOUR_TARGET);
    expect(checkpoint?.pushes_without_count).toBe(0);
  });

  it(
    'insere em batches de >= 100k linhas por INSERT (ultimo batch e o resto)',
    async () => {
      const dir = await makeTempDir();
      const lines = new Array<string>(210_000);
      for (let i = 0; i < lines.length; i += 1) {
        lines[i] = eventLine(9_000_000_000 + i, 'PushEvent', createdAtWithinHour(i));
      }
      const filePath = await writeGzipLines(dir, 'grande.json.gz', lines);
      const fake = new FakeClickHouse();
      const pool = new FakePool();
      const result = await loadHourFile(filePath, TEST_HOUR, loadOpts(fake, pool));
      expect(result.skipped).toBe(false);
      expect(result.inserted).toBe(210_000);
      expect(result.batches).toBe(3);
      expect(fake.insertCalls).toHaveLength(3);
      expect(fake.insertCalls.map((call) => call.values.length)).toEqual([100_000, 100_000, 10_000]);
      expect(fake.insertCalls.every((call) => call.table === 'events_raw')).toBe(true);
      expect(fake.insertCalls.every((call) => call.format === 'JSONEachRow')).toBe(true);
      const checkpoint = await getCheckpoint(pool as unknown as Pool, 'ingest', TEST_HOUR_TARGET);
      expect(checkpoint?.status).toBe('done');
      expect(checkpoint?.rows).toBe(210_000);
    },
    LONG_TIMEOUT_MS,
  );

  it('arquivo .gz real com linhas boas e ruins: boas inseridas, malformadas contadas', async () => {
    const dir = await makeTempDir();
    const lines = [
      eventLine(1001, 'PushEvent', createdAtWithinHour(0)),
      '{quebrada no meio',
      eventLine(1002, 'WatchEvent', createdAtWithinHour(1)),
      'linha solta sem json',
      eventLine(1003, 'PullRequestEvent', createdAtWithinHour(2)),
      '{"id":"abc","type":"PushEvent","actor":{"id":1,"login":"x"},"repo":{"id":1,"name":"a/b"},"created_at":"2026-07-30T14:00:00Z"}',
      eventLine(1004, 'IssuesEvent', createdAtWithinHour(3)),
      '{"id":"5","type":"PushEvent"}',
      eventLine(1005, 'MemberEvent', createdAtWithinHour(4)),
      '{"id":"6","type":"PullRequestReviewEvent","actor":{"id":1,"login":"x"},"repo":{"id":1,"name":"a/b"},"created_at":"2026-07-30T14:00:00Z"}',
      eventLine(1006, 'CreateEvent', createdAtWithinHour(5)),
      '{"id":"7","type":"DeleteEvent","actor":{"id":1,"login":"x"},"repo":{"id":1,"name":"a/b"},"created_at":"2026-07-30T14:00:00Z"}',
    ];
    const filePath = await writeGzipLines(dir, 'misturado.json.gz', lines);
    const fake = new FakeClickHouse();
    const pool = new FakePool();
    const result = await loadHourFile(filePath, TEST_HOUR, loadOpts(fake, pool));
    expect(result.lines).toBe(12);
    expect(result.parsed).toBe(6);
    expect(result.filtered).toBe(2);
    expect(result.malformed).toBe(4);
    expect(result.inserted).toBe(6);
    expect(fake.insertCalls).toHaveLength(1);
    expect(fake.insertCalls[0]?.values.map((row) => row.event_id)).toEqual([1001, 1002, 1003, 1004, 1005, 1006]);
    const checkpoint = await getCheckpoint(pool as unknown as Pool, 'ingest', TEST_HOUR_TARGET);
    expect(checkpoint?.status).toBe('done');
    expect(checkpoint?.rows).toBe(6);
  });

  it('event_id repetido dentro do arquivo: 1 inserido, 1 contado e logado', async () => {
    const dir = await makeTempDir();
    const lines = [1, 2, 3, 4, 2, 5, 6, 3, 7, 8].map((n) =>
      eventLine(9_000_000_000 + n, 'PushEvent', createdAtWithinHour(n)),
    );
    const filePath = await writeGzipLines(dir, 'duplicado.json.gz', lines);
    const fake = new FakeClickHouse();
    const pool = new FakePool();
    const logged: string[] = [];
    const result = await loadHourFile(filePath, TEST_HOUR, loadOpts(fake, pool, (m) => logged.push(m)));
    expect(result.parsed).toBe(10);
    expect(result.duplicateIds).toBe(2);
    expect(result.inserted).toBe(8);
    expect(logged.some((message) => message.includes('duplicado'))).toBe(true);
    const inserted = fake.insertCalls.flatMap((call) => call.values);
    expect(new Set(inserted.map((row) => row.event_id)).size).toBe(8);
  });

  it('erro no meio do arquivo: checkpoint error com rows parciais e relanca', async () => {
    const dir = await makeTempDir();
    const lines = new Array<string>(210_000);
    for (let i = 0; i < lines.length; i += 1) {
      lines[i] = eventLine(9_100_000_000 + i, 'PushEvent', createdAtWithinHour(i));
    }
    const filePath = await writeGzipLines(dir, 'falha.json.gz', lines);
    const fake = new FakeClickHouse();
    fake.failOnInsertIndex = 1; // 2o insert falha; o 1o (100k) ja foi inserido
    const pool = new FakePool();
    const logged: string[] = [];
    await expect(
      loadHourFile(filePath, TEST_HOUR, loadOpts(fake, pool, (m) => logged.push(m))),
    ).rejects.toThrow('falha simulada');
    expect(fake.insertCalls).toHaveLength(1);
    const checkpoint = await getCheckpoint(pool as unknown as Pool, 'ingest', TEST_HOUR_TARGET);
    expect(checkpoint?.status).toBe('error');
    expect(checkpoint?.rows).toBe(100_000);
    expect(checkpoint?.error).toContain('falha simulada');
    expect(logged.some((message) => message.includes('retomada vai reparar e reprocessar'))).toBe(true);
  });

  it('rejeita batchSize abaixo de 100_000 com RangeError', async () => {
    const fake = new FakeClickHouse();
    const pool = new FakePool();
    await expect(
      loadHourFile('qualquer.json.gz', TEST_HOUR, {
        ...loadOpts(fake, pool),
        batchSize: 99_999,
      }),
    ).rejects.toThrow(RangeError);
    expect(fake.insertCalls).toHaveLength(0);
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

describe.skipIf(!localServicesAvailable)('loadHourFile — integracao ClickHouse local', () => {
  let adminPool: Pool;
  let pool: Pool;
  let ch: ClickHouseClient;
  let tempDir = '';

  // GU-105/106/201: este teste roda no ClickHouse DEFAULT (createClient sem
  // database) e os inserts disparam as MVs derivadas de events_raw. O DELETE
  // leve nao propaga para elas (medido no 24.8) — sem limpar as MVs, cada run
  // acumula grupos orfaos no dev. Rodar ANTES do cleanup de events_raw (o
  // subselect precisa ver os dados). Uma MV por dimensao de chave: commits/
  // language por actor_id, stars por repo_id, repo_commits por repo_id. O
  // DELETE por repo_id cobre o grupo (repo_id, month) da MV mensal — a hora e
  // contida em um unico mes, entao e projecao segura (superset).
  const CLEANUP_MV_SQL: string[] = [
    `ALTER TABLE mv_dev_commits_monthly DELETE WHERE ` +
      `actor_id IN (SELECT DISTINCT actor_id FROM events_raw WHERE ` +
      `toStartOfHour(created_at) = toDateTime('${TEST_HOUR_SQL}', 'UTC')) ` +
      `SETTINGS mutations_sync = 2`,
    `ALTER TABLE mv_dev_language_monthly DELETE WHERE ` +
      `actor_id IN (SELECT DISTINCT actor_id FROM events_raw WHERE ` +
      `toStartOfHour(created_at) = toDateTime('${TEST_HOUR_SQL}', 'UTC')) ` +
      `SETTINGS mutations_sync = 2`,
    `ALTER TABLE mv_repo_stars DELETE WHERE ` +
      `repo_id IN (SELECT DISTINCT repo_id FROM events_raw WHERE ` +
      `toStartOfHour(created_at) = toDateTime('${TEST_HOUR_SQL}', 'UTC')) ` +
      `SETTINGS mutations_sync = 2`,
    `ALTER TABLE mv_repo_commits_monthly DELETE WHERE ` +
      `repo_id IN (SELECT DISTINCT repo_id FROM events_raw WHERE ` +
      `toStartOfHour(created_at) = toDateTime('${TEST_HOUR_SQL}', 'UTC')) ` +
      `SETTINGS mutations_sync = 2`,
  ];

  beforeAll(async () => {
    // Sem clickhouse_settings.timezone: a setting `timezone` e server-level no
    // ClickHouse (nao aceita SET/sessao). O container do compose roda TZ=UTC —
    // premissa documentada no loader.ts para toStartOfHour(created_at).
    ch = createClient(clickhouseConfigFromEnv());
    adminPool = new Pool({ ...pgConfigFromEnv(), database: 'postgres', max: 1 });
    await adminPool.query('DROP DATABASE IF EXISTS universe_test_loader WITH (FORCE)');
    await adminPool.query('CREATE DATABASE universe_test_loader');
    pool = new Pool({ ...pgConfigFromEnv(), database: TEST_DATABASE, max: 2 });
    await runMigrations(pool, defaultMigrationsDir(import.meta.url));
    tempDir = await mkdtemp(join(tmpdir(), 'gu-103-int-'));
    // Higiene: garante que a hora do teste comeca vazia (GU-101 deixou aviso
    // para nunca deixar lixo na tabela). MVs primeiro — este teste roda no
    // ClickHouse DEFAULT e seus inserts disparam as MVs derivadas de
    // events_raw (GU-105/106); o DELETE leve nao propaga para elas, entao sem
    // esse cleanup cada run acumula grupos orfaos no dev (medido: 6 linhas).
    for (const sql of CLEANUP_MV_SQL) {
      await ch.command({ query: sql });
    }
    await ch.command({
      query: `ALTER TABLE events_raw DELETE WHERE toStartOfHour(created_at) = toDateTime('${TEST_HOUR_SQL}', 'UTC') SETTINGS mutations_sync = 2`,
    });
  }, LONG_TIMEOUT_MS);

  afterAll(async () => {
    for (const sql of CLEANUP_MV_SQL) {
      await ch.command({ query: sql });
    }
    await ch.command({
      query: `ALTER TABLE events_raw DELETE WHERE toStartOfHour(created_at) = toDateTime('${TEST_HOUR_SQL}', 'UTC') SETTINGS mutations_sync = 2`,
    });
    await ch.close();
    await pool.end();
    await adminPool.query('DROP DATABASE IF EXISTS universe_test_loader WITH (FORCE)');
    await adminPool.end();
    if (tempDir !== '') {
      await rm(tempDir, { recursive: true, force: true });
    }
  }, LONG_TIMEOUT_MS);

  async function countInClickHouse(): Promise<number> {
    const result = await ch.query({
      query: `SELECT count() AS c FROM events_raw WHERE toStartOfHour(created_at) = toDateTime('${TEST_HOUR_SQL}', 'UTC')`,
      format: 'JSONEachRow',
    });
    const rows = await result.json<{ c: string }>();
    return Number(rows[0]?.c ?? '0');
  }

  it(
    'fluxo completo: insere, segunda rodada skipped, falha parcial repara sem duplicar',
    async () => {
      const types = [
        'PushEvent',
        'CreateEvent',
        'WatchEvent',
        'ForkEvent',
        'IssuesEvent',
        'PullRequestEvent',
        'MemberEvent',
      ];
      const lines = Array.from({ length: 50 }, (_, i) =>
        eventLine(9_000_000_000 + i, types[i % types.length] ?? 'PushEvent', createdAtWithinHour(i)),
      );
      const filePath = await writeGzipLines(tempDir, 'hora.json.gz', lines);

      // 1a execucao: hora limpa, sem checkpoint -> insere tudo sem reparo.
      const first = await loadHourFile(filePath, TEST_HOUR, {
        clickhouse: ch,
        pool,
        log: silentLog(),
      });
      expect(first.skipped).toBe(false);
      expect(first.repaired).toBe(false);
      expect(first.inserted).toBe(50);
      expect(await countInClickHouse()).toBe(50);

      // Idempotencia: rodar de novo nao le nem insere nada.
      const second = await loadHourFile(filePath, TEST_HOUR, {
        clickhouse: ch,
        pool,
        log: silentLog(),
      });
      expect(second.skipped).toBe(true);
      expect(await countInClickHouse()).toBe(50);

      // Um evento especifico existe exatamente uma vez.
      const byId = await ch.query({
        query: 'SELECT count() AS c FROM events_raw WHERE event_id = 9000000000',
        format: 'JSONEachRow',
      });
      const byIdRows = await byId.json<{ c: string }>();
      expect(Number(byIdRows[0]?.c ?? '0')).toBe(1);

      // Simula falha no meio: 25 linhas ja estao no ClickHouse e o checkpoint
      // ficou 'running' (processo morreu antes de gravar 'done' ou 'error').
      // As linhas entram ja normalizadas pelo parser (created_at
      // 'YYYY-MM-DD HH:MM:SS' — ISO cru com Z nao e aceito pelo DateTime).
      const partialRows = lines
        .slice(0, 25)
        .map((line) => parseEventLine(line))
        .map((parsed) => parsed.kind === 'event' && parsed.row)
        .filter((row): row is EventRow => row !== false);
      expect(partialRows).toHaveLength(25);
      await ch.insert({ table: 'events_raw', values: partialRows, format: 'JSONEachRow' });
      await upsertCheckpoint(pool, {
        stage: 'ingest',
        target: TEST_HOUR_TARGET,
        status: 'running',
        rows: 0,
      });

      // Retomada: ve linhas da hora no ClickHouse -> repara e reprocessa tudo.
      const resumed = await loadHourFile(filePath, TEST_HOUR, {
        clickhouse: ch,
        pool,
        log: silentLog(),
      });
      expect(resumed.skipped).toBe(false);
      expect(resumed.repaired).toBe(true);
      expect(resumed.inserted).toBe(50);
      expect(await countInClickHouse()).toBe(50);

      // Simula checkpoint de erro com rows > 0 (e ClickHouse sem linhas da
      // hora): o reparo tambem dispara pelo checkpoint, count nao muda.
      await upsertCheckpoint(pool, {
        stage: 'ingest',
        target: TEST_HOUR_TARGET,
        status: 'error',
        rows: 7,
        error: 'falha simulada antes de inserir',
      });
      const repairedByCheckpoint = await loadHourFile(filePath, TEST_HOUR, {
        clickhouse: ch,
        pool,
        log: silentLog(),
      });
      expect(repairedByCheckpoint.repaired).toBe(true);
      expect(await countInClickHouse()).toBe(50);

      // Integridade final: count == uniqExact(event_id) == 50.
      const integrity = await ch.query({
        query: `SELECT count() AS c, uniqExact(event_id) AS u FROM events_raw WHERE toStartOfHour(created_at) = toDateTime('${TEST_HOUR_SQL}', 'UTC')`,
        format: 'JSONEachRow',
      });
      const integrityRows = await integrity.json<{ c: string; u: string }>();
      expect(Number(integrityRows[0]?.c ?? '0')).toBe(50);
      expect(Number(integrityRows[0]?.u ?? '0')).toBe(50);

      const checkpoint = await getCheckpoint(pool, 'ingest', TEST_HOUR_TARGET);
      expect(checkpoint?.status).toBe('done');
      expect(checkpoint?.rows).toBe(50);
      expect(checkpoint?.finished_at).toBeInstanceOf(Date);
      expect(checkpoint?.error).toBeNull();
    },
    LONG_TIMEOUT_MS,
  );
});
