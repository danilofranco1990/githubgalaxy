// Testes do sync de dev_metrics_monthly a partir de mv_dev_commits_monthly
// (GU-304): janela rolante de 13 meses (12 + corrente), upsert convergente e
// rotacao de particoes ao fim do sync.
//
// Parte 1 — unit (client ClickHouse fake + pool fake, sem rede): aritmetica da
//   janela; normalizacao/validacao de dominio; shape das queries; fluxo de
//   paginas (keyset 2-colunas avanca com tupla); contagens; rotacao chamada ao
//   fim com a referencia do mes corrente.
// Parte 2 — integracao contra ClickHouse + Postgres locais (skipIf probe de
//   2s, bancos proprios): pushes em 14 meses -> sync da janela (mes mais antigo
//   NAO entra), rotacao com DROP PARTITION do 14o mes, upsert idempotente no
//   rerun, contagens em pipeline_runs.

import { createClient, type ClickHouseClient } from '@clickhouse/client';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Pool, type PoolClient } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { defaultMigrationsDir, pgConfigFromEnv, runMigrations } from '../db/migrate.js';
import { clickhouseConfigFromEnv } from '../ingest/loader.js';
import type { EventRow } from '../ingest/parser.js';
import {
  COUNT_EXISTING_METRICS_SQL,
  METRICS_PAGE_SQL,
  ROTATE_SQL,
  SYNC_METRICS_STAGE,
  SYNC_METRICS_TARGET,
  UPSERT_METRICS_SQL,
  METRICS_WINDOW_MONTHS,
  metricsWindowStartMonth,
  monthKeyToFirstDay,
  normalizeMetricsRow,
  syncMetrics,
  type MetricsRowRaw,
} from './sync-metrics.js';

// ---------------------------------------------------------------------------
// Parte 1 — unit (sem rede)
// ---------------------------------------------------------------------------

describe('janela de metricas (12 meses rolantes + corrente)', () => {
  it('metricsWindowStartMonth: ref - 12 meses com aritmetica de meses REAL', () => {
    expect(metricsWindowStartMonth(202607)).toBe(202507);
    expect(metricsWindowStartMonth(202604)).toBe(202504);
    expect(metricsWindowStartMonth(202601)).toBe(202501);
    expect(metricsWindowStartMonth(202512)).toBe(202412);
    expect(metricsWindowStartMonth(202502)).toBe(202402);
  });

  it('rejeita refMonth invalido', () => {
    expect(() => metricsWindowStartMonth(0)).toThrow(RangeError);
    expect(() => metricsWindowStartMonth(202613)).toThrow(RangeError);
    expect(() => metricsWindowStartMonth(202600)).toThrow(RangeError);
  });

  it('monthKeyToFirstDay: YYYYMM -> primeiro dia do mes (formato DATE)', () => {
    expect(monthKeyToFirstDay(202607)).toBe('2026-07-01');
    expect(monthKeyToFirstDay(202502)).toBe('2025-02-01');
  });

  it('janela tem METRICS_WINDOW_MONTHS + 1 = 13 meses (12 rolantes + corrente)', () => {
    expect(METRICS_WINDOW_MONTHS).toBe(12);
  });
});

describe('normalizeMetricsRow — fronteira de dominio', () => {
  it('linha valida vira o par tipado do upsert', () => {
    expect(normalizeMetricsRow({ actor_id: 101, month: 202607, commits: 42 })).toEqual({
      dev_id: 101,
      monthKey: 202607,
      commits: 42,
    });
  });

  it('UInt64 como string e aceito', () => {
    expect(normalizeMetricsRow({ actor_id: '101', month: '202607', commits: '42' })).toEqual({
      dev_id: 101,
      monthKey: 202607,
      commits: 42,
    });
  });

  it('corrompido lanca com contexto (nunca mes inventado)', () => {
    expect(() => normalizeMetricsRow({ actor_id: NaN, month: 202607, commits: 1 })).toThrow(
      TypeError,
    );
    expect(() => normalizeMetricsRow({ actor_id: 101, month: 0, commits: 1 })).toThrow(TypeError);
    expect(() => normalizeMetricsRow({ actor_id: 101, month: 202607, commits: -1 })).toThrow(
      TypeError,
    );
    expect(() =>
      normalizeMetricsRow({ actor_id: 101, month: 202607, commits: 2_147_483_648 }),
    ).toThrow(TypeError);
  });
});

describe('queries do sync de metricas — shape testavel', () => {
  it('METRICS_PAGE_SQL: consolidacao de SummingMergeTree + janela + keyset 2 colunas', () => {
    expect(METRICS_PAGE_SQL).toContain('FROM mv_dev_commits_monthly');
    expect(METRICS_PAGE_SQL).toContain('sum(commits) AS commits');
    expect(METRICS_PAGE_SQL).toContain('GROUP BY actor_id, month');
    expect(METRICS_PAGE_SQL).toContain('month >= {windowStart:UInt32}');
    expect(METRICS_PAGE_SQL).toContain('month <= {refMonth:UInt32}');
    expect(METRICS_PAGE_SQL).toContain('(actor_id, month) > ({cursorId:UInt32}, {cursorMonth:UInt32})');
  });

  it('upsert e reescrita por (dev_id, month) — convergente, nunca append', () => {
    expect(UPSERT_METRICS_SQL).toContain('INSERT INTO dev_metrics_monthly');
    expect(UPSERT_METRICS_SQL).toContain('ON CONFLICT (dev_id, month) DO UPDATE SET commits');
    expect(COUNT_EXISTING_METRICS_SQL).toContain('JOIN unnest');
  });

  it('rotacao ao fim usa a funcao da migration 005', () => {
    expect(ROTATE_SQL).toContain('rotate_dev_metrics_monthly');
  });
});

/** Client ClickHouse fake: serva paginas por keyset 2-colunas + refMonth. */
class FakeClickHouse {
  rows: Array<MetricsRowRaw & { cursorKey: [number, number] }> = [];
  refMonth = 202607;
  queries: string[] = [];

  async query(params: {
    query: string;
    query_params?: Record<string, unknown>;
    format?: string;
  }): Promise<{ json: <T>() => Promise<T> }> {
    this.queries.push(params.query);
    if (params.query.includes('toYYYYMM(now())')) {
      return { json: async <T>() => [{ ref: String(this.refMonth) }] as T };
    }
    const cursorId = Number(params.query_params?.['cursorId'] ?? 0);
    const cursorMonth = Number(params.query_params?.['cursorMonth'] ?? 0);
    const windowStart = Number(params.query_params?.['windowStart']);
    const ref = Number(params.query_params?.['refMonth']);
    const pageSize = Number(params.query_params?.['pageSize']);
    const page = this.rows
      .filter(
        (row) =>
          Number(row.month) >= windowStart &&
          Number(row.month) <= ref &&
          (row.cursorKey[0] > cursorId ||
            (row.cursorKey[0] === cursorId && row.cursorKey[1] > cursorMonth)),
      )
      .slice(0, pageSize)
      .map((row) => {
        const { cursorKey: _cursorKey, ...rest } = row;
        return rest;
      });
    return { json: async <T>() => page as T };
  }
}

/** Pool/Client fake: responde por conteudo da SQL. */
class FakePoolClient {
  sqls: string[] = [];
  existingPairs: Set<string> = new Set(); // "devId:YYYY-MM-01"
  rotate: { created: string[]; dropped: string[] } = { created: [], dropped: ['dev_metrics_monthly_202506'] };
  released = 0;

  release(): void {
    this.released += 1;
  }

  query(
    sql: string,
    params?: unknown[],
  ): { rows: unknown[]; rowCount?: number } {
    this.sqls.push(sql);
    if (sql.includes('FROM dev_metrics_monthly d')) {
      const devIds = (params?.[0] as number[] | undefined) ?? [];
      const dates = (params?.[1] as string[] | undefined) ?? [];
      const existing = devIds.filter((id, i) => this.existingPairs.has(`${id}:${dates[i]}`)).length;
      return { rows: [{ existing: String(existing) }] };
    }
    if (sql.includes('rotate_dev_metrics_monthly')) {
      return { rows: [{ created: this.rotate.created, dropped: this.rotate.dropped }] };
    }
    return { rows: [] };
  }
}

function fakePoolOf(client: FakePoolClient): { connect(): Promise<PoolClient> } {
  return { connect: async () => client as unknown as PoolClient };
}

describe('syncMetrics — unit (fluxo de paginas, contagens e rotacao)', () => {
  it('fluxo completo: janela filtrada, upsert, rotacao ao fim, contagens justas', async () => {
    const ch = new FakeClickHouse();
    ch.rows = [
      { actor_id: 101, month: 202507, commits: 10, cursorKey: [101, 202507] },
      { actor_id: 101, month: 202607, commits: 20, cursorKey: [101, 202607] },
      { actor_id: 102, month: 202607, commits: 5, cursorKey: [102, 202607] },
    ];
    const client = new FakePoolClient();
    client.existingPairs.add('101:2025-07-01'); // (101, 202507) ja existia

    const logged: string[] = [];
    const result = await syncMetrics({
      clickhouse: ch as unknown as ClickHouseClient,
      pool: fakePoolOf(client),
      pageSize: 2,
      log: (message) => logged.push(message),
    });

    expect(result).toEqual({
      lidos: 3,
      inseridos: 2,
      atualizados: 1,
      marcados: 0,
      semLogin: 0,
      unresolved: 0,
      refMonth: 202607,
      windowStart: 202507,
      windowEnd: 202607,
      elapsedMs: expect.any(Number),
    });
    // Upsert por pagina com data convertida (YYYY-MM-01).
    expect(client.sqls.filter((sql) => sql === UPSERT_METRICS_SQL)).toHaveLength(2);
    // Rotacao ao fim, com a referencia do mes corrente.
    expect(client.sqls.some((sql) => sql.includes('rotate_dev_metrics_monthly'))).toBe(true);
    expect(logged.some((message) => message.includes('dropadas dev_metrics_monthly_202506')))
      .toBe(true);
    expect(client.sqls.filter((sql) => sql.includes('INSERT INTO pipeline_runs'))).toHaveLength(2);
  });

  it('janela vazia: nada escrito, rotacao ainda roda', async () => {
    const ch = new FakeClickHouse();
    ch.rows = [];
    const client = new FakePoolClient();
    client.existingPairs.add('101:2026-05-01').add('101:2026-07-01').add('102:2026-07-01');

    const result = await syncMetrics({
      clickhouse: ch as unknown as ClickHouseClient,
      pool: fakePoolOf(client),
    });

    expect(result.lidos).toBe(0);
    expect(result.inseridos).toBe(0);
    expect(client.sqls.filter((sql) => sql === UPSERT_METRICS_SQL)).toHaveLength(0);
    expect(client.sqls.some((sql) => sql.includes('rotate_dev_metrics_monthly'))).toBe(true);
  });

  it('rejeita pageSize invalido', async () => {
    const ch = new FakeClickHouse();
    await expect(
      syncMetrics({ clickhouse: ch as unknown as ClickHouseClient, pool: fakePoolOf(new FakePoolClient()), pageSize: 0 }),
    ).rejects.toThrow(RangeError);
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

const clickHouseAvailable = await probeClickHouse();
const postgresAvailable = await probePostgres();

const REPO_ROOT = fileURLToPath(new URL('../../../../', import.meta.url));
const SCHEMA_SQL_PATH = join(REPO_ROOT, 'infra/clickhouse/schema.sql');
const MV_COMMITS_SQL_PATH = join(REPO_ROOT, 'infra/clickhouse/mv_dev_commits_monthly.sql');

const CH_TEST_DATABASE = 'universe_test_syncmetrics';
const PG_TEST_DATABASE = 'universe_test_syncmetrics_pg';
const TEST_TIMEOUT_MS = 60_000;

function pushRow(id: number, actorId: number, login: string, createdAt: string, distinct: number, repoId: number): EventRow {
  return {
    event_id: id,
    event_type: 'PushEvent',
    actor_id: actorId,
    actor_login: login,
    repo_id: repoId,
    repo_name: `owner/repo_${repoId}`,
    org_id: null,
    created_at: createdAt,
    push_distinct_size: distinct,
    push_size: distinct,
    ref: 'refs/heads/main',
    action: '',
  };
}

interface MonthRef {
  year: number;
  month: number;
}

function shift(ref: MonthRef, delta: number): MonthRef {
  const total = ref.year * 12 + (ref.month - 1) + delta;
  return { year: Math.floor(total / 12), month: (total % 12) + 1 };
}

function ymd(ref: MonthRef, day = 15): string {
  return `${ref.year}-${String(ref.month).padStart(2, '0')}-${String(day).padStart(2, '0')} 08:00:00`;
}

function monthKeyOf(ref: MonthRef): number {
  return ref.year * 100 + ref.month;
}

function partName(ref: MonthRef): string {
  return `dev_metrics_monthly_${ref.year}_${String(ref.month).padStart(2, '0')}`;
}

describe.skipIf(!clickHouseAvailable || !postgresAvailable)('syncMetrics — integracao ClickHouse + Postgres locais', () => {
  let ch: ClickHouseClient;
  let adminPg: Pool;
  let pool: Pool;
  let ref: MonthRef;

  beforeAll(async () => {
    const adminCh = createClient(clickhouseConfigFromEnv());
    await adminCh.command({ query: 'DROP DATABASE IF EXISTS universe_test_syncmetrics' });
    await adminCh.command({ query: 'CREATE DATABASE universe_test_syncmetrics' });
    await adminCh.close();
    ch = createClient({ ...clickhouseConfigFromEnv(), database: CH_TEST_DATABASE });
    await ch.command({ query: await readFile(SCHEMA_SQL_PATH, 'utf8') });
    await ch.command({ query: await readFile(MV_COMMITS_SQL_PATH, 'utf8') });

    adminPg = new Pool({ ...pgConfigFromEnv(), database: 'postgres', max: 1 });
    await adminPg.query(`DROP DATABASE IF EXISTS ${PG_TEST_DATABASE} WITH (FORCE)`);
    await adminPg.query(`CREATE DATABASE ${PG_TEST_DATABASE}`);
    pool = new Pool({ ...pgConfigFromEnv(), database: PG_TEST_DATABASE, max: 4 });
    await runMigrations(pool, defaultMigrationsDir(import.meta.url));

    const res = await pool.query(
      `SELECT to_char(date_trunc('month', CURRENT_DATE)::date, 'YYYY-MM') AS m`,
    );
    const parts = (res.rows[0] as { m: string }).m.split('-');
    ref = { year: Number(parts[0]), month: Number(parts[1]) };
  }, TEST_TIMEOUT_MS);

  afterAll(async () => {
    if (ch) await ch.close();
    const adminCh = createClient(clickhouseConfigFromEnv());
    await adminCh.command({ query: 'DROP DATABASE IF EXISTS universe_test_syncmetrics' });
    await adminCh.close();
    if (pool) await pool.end();
    await adminPg.query(`DROP DATABASE IF EXISTS ${PG_TEST_DATABASE} WITH (FORCE)`);
    await adminPg.end();
  }, TEST_TIMEOUT_MS);

  it(
    'janela sincronizada: so os 12 rolantes + corrente, e o 14o mes cai por DROP PARTITION',
    async () => {
      const oldest = shift(ref, -13); // 14o mes: fora da janela, sera dropado
      const windowStart = shift(ref, -12); // mais antigo que FICA
      const current = ref;

      // Simula no Postgres a particao do 14o mes com dado historico dentro.
      await pool.query(
        `CREATE TABLE ${partName(oldest)} PARTITION OF dev_metrics_monthly
         FOR VALUES FROM ('${ymd(oldest, 1)}') TO ('${ymd(shift(oldest, 1), 1)}')`,
      );

      // ClickHouse: eventos em 14 meses (alice commita em todos; bob so no corrente).
      const events: EventRow[] = [];
      let id = 1;
      for (let delta = -13; delta <= 0; delta += 1) {
        const m = shift(ref, delta);
        const repoId = 7000 + delta;
        events.push(pushRow(id++, 101, 'alice', ymd(m), 3, repoId));
      }
      // Bob: um push no mes corrente (id % 50 com 14 eventos nunca dispararia).
      events.push(pushRow(id++, 102, 'bob', ymd(current), 1, 7000));
      await ch.insert({ table: 'events_raw', values: events, format: 'JSONEachRow' });

      const result = await syncMetrics({ clickhouse: ch, pool, log: () => undefined });

      expect(result.windowStart).toBe(monthKeyOf(windowStart));
      expect(result.windowEnd).toBe(monthKeyOf(current));
      expect(result.lidos).toBeGreaterThan(0);

      // O mes mais antigo da janela e o 14o caiu: alice tem 13 linhas (os
      // meses da janela), bob so o corrente.
      const rows = await pool.query<{ dev_id: string; month: string; commits: string }>(
        `SELECT dev_id::text, to_char(month, 'YYYY-MM') AS month, commits::text
         FROM dev_metrics_monthly ORDER BY dev_id, month`,
      );
      expect(rows.rows).toHaveLength(14); // 13 da alice + 1 do bob
      expect(rows.rows[0]).toEqual({
        dev_id: '101',
        month: `${windowStart.year}-${String(windowStart.month).padStart(2, '0')}`,
        commits: '3',
      });
      expect(rows.rows[0]?.month).not.toBe(
        `${oldest.year}-${String(oldest.month).padStart(2, '0')}`,
      );
      const bob = rows.rows.find((row) => row.dev_id === '102');
      expect(bob?.month).toBe(`${current.year}-${String(current.month).padStart(2, '0')}`);

      // Rotacao dropou a particao do 14o mes; sobram 13 particoes.
      const parts = await pool.query<{ relname: string }>(
        `SELECT c.relname
         FROM pg_class c
         JOIN pg_inherits i ON i.inhrelid = c.oid
         JOIN pg_class p ON p.oid = i.inhparent
         WHERE p.relname = 'dev_metrics_monthly'
         ORDER BY c.relname`,
      );
      expect(parts.rows.map((row) => row.relname)).not.toContain(partName(oldest));
      expect(parts.rows).toHaveLength(13);

      const run = await pool.query<{ status: string; lidos: string; inseridos: string }>(
        `SELECT status, lidos::text, inseridos::text FROM pipeline_runs
         WHERE stage = $1 AND target = $2`,
        [SYNC_METRICS_STAGE, SYNC_METRICS_TARGET],
      );
      expect(run.rows[0]).toMatchObject({ status: 'done' });
      expect(Number(run.rows[0]?.lidos)).toBeGreaterThan(0);
    },
    TEST_TIMEOUT_MS,
  );

  it(
    'rerun: upsert convergente, valores identicos, atualizados = janela inteira',
    async () => {
      const before = await pool.query<{ dev_id: string; month: string; commits: string }>(
        `SELECT dev_id::text, to_char(month, 'YYYY-MM') AS month, commits::text
         FROM dev_metrics_monthly ORDER BY dev_id, month`,
      );
      const result = await syncMetrics({ clickhouse: ch, pool, log: () => undefined });

      expect(result.inseridos).toBe(0);
      expect(result.atualizados).toBe(result.lidos);
      const after = await pool.query<{ dev_id: string; month: string; commits: string }>(
        `SELECT dev_id::text, to_char(month, 'YYYY-MM') AS month, commits::text
         FROM dev_metrics_monthly ORDER BY dev_id, month`,
      );
      expect(after.rows).toEqual(before.rows);
      expect(after.rows).toHaveLength(14);
    },
    TEST_TIMEOUT_MS,
  );
});