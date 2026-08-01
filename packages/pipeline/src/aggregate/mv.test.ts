// Testes da mv_dev_commits_monthly e da compensacao do reparo do loader
// (GU-105).
//
// Parte 1 — unit com client ClickHouse fake (sem rede): monthKey e o shape
//   das queries da compensacao (DELETE dos grupos afetados + re-INSERT do
//   agregado real), incluindo os casos MV ausente e hora sem eventos.
// Parte 2 — integracao contra ClickHouse + Postgres locais (skipIf probe de
//   2s): MV == agregacao direta (oraculo), atualizacao incremental a cada
//   INSERT, login mais recente por grupo (rename), query de actor conhecido
//   em < 1s, e o fluxo real de reparo do loader com compensacao automatica.

import { createClient, type ClickHouseClient } from '@clickhouse/client';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { defaultMigrationsDir, pgConfigFromEnv, runMigrations } from '../db/migrate.js';
import { upsertCheckpoint } from '../ingest/checkpoint.js';
import { clickhouseConfigFromEnv, hourTarget, loadHourFile } from '../ingest/loader.js';
import type { EventRow } from '../ingest/parser.js';
import { compensateRepairedHour, monthKey, MV_DEV_COMMITS_MONTHLY } from './mv.js';

const REPO_ROOT = fileURLToPath(new URL('../../../../', import.meta.url));
const SCHEMA_SQL_PATH = join(REPO_ROOT, 'infra/clickhouse/schema.sql');
const MV_SQL_PATH = join(REPO_ROOT, 'infra/clickhouse/mv_dev_commits_monthly.sql');

// Banco proprio para este arquivo (padrao dos testes de integracao de L1):
// o vitest roda arquivos em paralelo e os outros usam nomes compartilhados.
const TEST_DATABASE = 'universe_test_mv';
const TEST_HOUR = new Date('2026-07-30T14:00:00Z');
const TEST_HOUR_TARGET = hourTarget(TEST_HOUR);
const TEST_HOUR_SQL = '2026-07-30 14:00:00';
const LONG_TIMEOUT_MS = 60_000;

// ---------------------------------------------------------------------------
// Parte 1 — unit (client fake, sem rede)
// ---------------------------------------------------------------------------

/** Client ClickHouse fake: responde system.tables e actors da hora. */
class FakeClickHouse {
  tablesCount = 0;
  actorsInHour: number[] = [];
  queries: string[] = [];
  commands: string[] = [];
  commandParams: Array<Record<string, unknown>> = [];

  async query(params: {
    query: string;
    query_params?: Record<string, unknown>;
    format?: string;
  }): Promise<{ json: <T>() => Promise<T> }> {
    this.queries.push(params.query);
    if (params.query.includes('system.tables')) {
      return { json: async <T>() => [{ c: String(this.tablesCount) }] as T };
    }
    return {
      json: async <T>() => this.actorsInHour.map((id) => ({ actor_id: String(id) })) as T,
    };
  }

  async command(params: {
    query: string;
    query_params?: Record<string, unknown>;
  }): Promise<void> {
    this.commands.push(params.query);
    this.commandParams.push(params.query_params ?? {});
  }
}

describe('monthKey — chave de mes no formato toYYYYMM', () => {
  it('converte datas em yyyy*100 + mm (UTC)', () => {
    expect(monthKey(new Date('2025-06-15T00:00:00Z'))).toBe(202506);
    expect(monthKey(new Date('2026-01-01T23:59:00Z'))).toBe(202601);
    expect(monthKey(new Date('2011-12-31T23:00:00Z'))).toBe(201112);
    expect(monthKey(new Date('2026-07-30T14:30:00Z'))).toBe(202607);
  });
});

describe('compensateRepairedHour — unit (client fake)', () => {
  function silentLog(): (message: string) => void {
    return () => undefined;
  }

  it('MV ausente: nada compensado, nota honesta no log', async () => {
    const fake = new FakeClickHouse();
    fake.tablesCount = 0;
    const logged: string[] = [];
    const result = await compensateRepairedHour(
      fake as unknown as ClickHouseClient,
      TEST_HOUR,
      (m) => logged.push(m),
    );
    expect(result).toEqual({ groups: 0, mvExists: false });
    expect(fake.queries).toHaveLength(1);
    expect(fake.queries[0]).toContain('system.tables');
    expect(fake.commands).toHaveLength(0);
    expect(logged.some((m) => m.includes('ausente'))).toBe(true);
  });

  it('hora sem eventos: sem DELETE nem re-INSERT', async () => {
    const fake = new FakeClickHouse();
    fake.tablesCount = 1;
    fake.actorsInHour = [];
    const logged: string[] = [];
    const result = await compensateRepairedHour(
      fake as unknown as ClickHouseClient,
      TEST_HOUR,
      (m) => logged.push(m),
    );
    expect(result).toEqual({ groups: 0, mvExists: true });
    expect(fake.commands).toHaveLength(0);
    expect(logged.some((m) => m.includes('sem eventos'))).toBe(true);
  });

  it('DELETE dos grupos afetados + re-INSERT do agregado real com params', async () => {
    const fake = new FakeClickHouse();
    fake.tablesCount = 1;
    fake.actorsInHour = [101, 102];
    const result = await compensateRepairedHour(
      fake as unknown as ClickHouseClient,
      TEST_HOUR,
      silentLog(),
    );
    expect(result).toEqual({ groups: 2, mvExists: true });
    expect(fake.commands).toHaveLength(2);

    const [deleteSql, insertSql] = fake.commands;
    expect(deleteSql).toContain(`ALTER TABLE ${MV_DEV_COMMITS_MONTHLY} DELETE`);
    expect(deleteSql).toContain('actor_id IN ({ids:Array(UInt32)})');
    expect(deleteSql).toContain('month = {month:UInt32}');
    expect(deleteSql).toContain('mutations_sync = 2');
    expect(insertSql).toContain(`INSERT INTO ${MV_DEV_COMMITS_MONTHLY}`);
    expect(insertSql).toContain('sum(push_distinct_size) AS commits');
    expect(insertSql).toContain('argMaxState(actor_login, created_at) AS last_login');
    expect(insertSql).toContain('FROM events_raw');
    expect(insertSql).toContain('GROUP BY actor_id, month');

    // A hora do teste (2026-07-30) pertence ao mes 202607; os ids sao os
    // actors da hora, na ordem em que vieram do SELECT DISTINCT.
    expect(fake.commandParams[0]).toEqual({ ids: [101, 102], month: 202607 });
    expect(fake.commandParams[1]).toEqual({ ids: [101, 102], month: 202607 });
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

interface GroupRow {
  actor_id: string | number;
  month: string | number;
  commits: string | number;
  login: string;
}

interface NormalizedGroup {
  actor_id: number;
  month: number;
  commits: number;
  login: string;
}

/** Le a MV consolidada: sum(commits) + argMaxMerge(last_login) por grupo. */
const MV_GROUPS_SQL =
  `SELECT actor_id, month, sum(commits) AS commits, argMaxMerge(last_login) AS login ` +
  `FROM mv_dev_commits_monthly GROUP BY actor_id, month ORDER BY actor_id, month`;

/** Oráculo: agregacao direta sobre events_raw (a fonte da verdade). */
const ORACLE_GROUPS_SQL =
  `SELECT actor_id, toYYYYMM(created_at) AS month, ` +
  `sum(push_distinct_size) AS commits, argMax(actor_login, created_at) AS login ` +
  `FROM events_raw WHERE event_type = 'PushEvent' ` +
  `GROUP BY actor_id, month ORDER BY actor_id, month`;

async function queryGroups(ch: ClickHouseClient, sql: string): Promise<NormalizedGroup[]> {
  const result = await ch.query({ query: sql, format: 'JSONEachRow' });
  const rows = await result.json<GroupRow>();
  return rows.map((row) => ({
    actor_id: Number(row.actor_id),
    month: Number(row.month),
    commits: Number(row.commits),
    login: row.login,
  }));
}

function eventRow(
  id: number,
  type: string,
  actorId: number,
  login: string,
  createdAt: string,
  distinct: number,
): EventRow {
  return {
    event_id: id,
    event_type: type,
    actor_id: actorId,
    actor_login: login,
    repo_id: id,
    repo_name: `owner/repo_${id}`,
    org_id: null,
    // Direto no INSERT (sem parser): o formato do DateTime do ClickHouse.
    created_at: createdAt,
    push_distinct_size: distinct,
    push_size: distinct,
    ref: 'refs/heads/main',
  };
}

function eventLine(id: number, type: string, actorId: number, login: string, createdAt: string): string {
  const payload =
    type === 'PushEvent'
      ? { distinct_size: 1, size: 1, ref: 'refs/heads/main' }
      : { ref: 'refs/heads/main' };
  return JSON.stringify({
    id: String(id),
    type,
    actor: { id: actorId, login },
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

describe.skipIf(!localServicesAvailable)('mv_dev_commits_monthly — integracao ClickHouse local', () => {
  let adminPool: Pool;
  let pool: Pool;
  let ch: ClickHouseClient;
  let tempDir = '';

  beforeAll(async () => {
    // Postgres (checkpoint do loader, fluxo de reparo) + ClickHouse (MV) em
    // banco proprio. Os DDLs versionados (schema.sql + mv file) sao lidos do
    // repositorio e aplicados — isso tambem valida que os arquivos aplicam
    // limpos, do jeito que o compose roda.
    adminPool = new Pool({ ...pgConfigFromEnv(), database: 'postgres', max: 1 });
    await adminPool.query('DROP DATABASE IF EXISTS universe_test_mv WITH (FORCE)');
    await adminPool.query('CREATE DATABASE universe_test_mv');
    pool = new Pool({ ...pgConfigFromEnv(), database: TEST_DATABASE, max: 2 });
    await runMigrations(pool, defaultMigrationsDir(import.meta.url));

    const schemaSql = await readFile(SCHEMA_SQL_PATH, 'utf8');
    const mvSql = await readFile(MV_SQL_PATH, 'utf8');
    const admin = createClient(clickhouseConfigFromEnv());
    await admin.command({ query: 'DROP DATABASE IF EXISTS universe_test_mv' });
    await admin.command({ query: 'CREATE DATABASE universe_test_mv' });
    await admin.close();

    ch = createClient({ ...clickhouseConfigFromEnv(), database: TEST_DATABASE });
    await ch.command({ query: schemaSql });
    await ch.command({ query: mvSql });

    tempDir = await mkdtemp(join(tmpdir(), 'gu-105-'));
  }, LONG_TIMEOUT_MS);

  afterAll(async () => {
    if (ch) {
      await ch.command({
        query: `ALTER TABLE events_raw DELETE WHERE toStartOfHour(created_at) = toDateTime('${TEST_HOUR_SQL}', 'UTC') SETTINGS mutations_sync = 2`,
      });
      await ch.close();
    }
    await pool?.end();
    if (adminPool) {
      await adminPool.query('DROP DATABASE IF EXISTS universe_test_mv WITH (FORCE)');
      await adminPool.end();
    }
    if (tempDir !== '') {
      await rm(tempDir, { recursive: true, force: true });
    }
  }, LONG_TIMEOUT_MS);

  it(
    'MV == agregacao direta: PushEvent por (actor_id, month), so distinct_size, sem nao-Push',
    async () => {
      await ch.insert({
        table: 'events_raw',
        values: [
          eventRow(1, 'PushEvent', 101, 'alice', '2026-06-10 10:00:00', 3),
          eventRow(2, 'PushEvent', 101, 'alice', '2026-06-20 12:00:00', 5),
          eventRow(3, 'PushEvent', 101, 'alice_new', '2026-07-02 09:00:00', 2),
          eventRow(4, 'PushEvent', 102, 'bob', '2026-06-15 08:00:00', 7),
          eventRow(5, 'WatchEvent', 999, 'watcher', '2026-06-20 08:00:00', 0),
        ],
        format: 'JSONEachRow',
      });

      const mv = await queryGroups(ch, MV_GROUPS_SQL);
      const oracle = await queryGroups(ch, ORACLE_GROUPS_SQL);
      expect(mv).toEqual(oracle);
      expect(mv).toEqual([
        { actor_id: 101, month: 202606, commits: 8, login: 'alice' },
        { actor_id: 101, month: 202607, commits: 2, login: 'alice_new' },
        { actor_id: 102, month: 202606, commits: 7, login: 'bob' },
      ]);
      // WatchEvent do actor 999 nao entra na MV (filtro event_type).
      expect(mv.some((row) => row.actor_id === 999)).toBe(false);
    },
    LONG_TIMEOUT_MS,
  );

  it(
    'incremental a cada INSERT + login mais recente por grupo (rename dentro do mes)',
    async () => {
      await ch.insert({
        table: 'events_raw',
        values: [
          // Mesmo actor no mesmo mes, com login novo e created_at mais novo:
          // argMax(login, created_at) deve vencer dentro do grupo.
          eventRow(6, 'PushEvent', 101, 'alice_renamed', '2026-06-25 10:00:00', 4),
        ],
        format: 'JSONEachRow',
      });

      const mv = await queryGroups(ch, MV_GROUPS_SQL);
      const oracle = await queryGroups(ch, ORACLE_GROUPS_SQL);
      expect(mv).toEqual(oracle);
      const june = mv.find((row) => row.actor_id === 101 && row.month === 202606);
      expect(june).toEqual({ actor_id: 101, month: 202606, commits: 12, login: 'alice_renamed' });
    },
    LONG_TIMEOUT_MS,
  );

  it(
    'query de verificacao de actor conhecido em < 1s',
    async () => {
      const startedAt = performance.now();
      const result = await ch.query({
        query:
          `SELECT actor_id, month, sum(commits) AS commits, argMaxMerge(last_login) AS login ` +
          `FROM mv_dev_commits_monthly WHERE actor_id = 101 ` +
          `GROUP BY actor_id, month ORDER BY month`,
        format: 'JSONEachRow',
      });
      const elapsedMs = performance.now() - startedAt;
      const rows = await result.json<GroupRow>();
      expect(elapsedMs).toBeLessThan(1000);
      expect(rows.map((row) => ({ month: Number(row.month), commits: Number(row.commits) }))).toEqual([
        { month: 202606, commits: 12 },
        { month: 202607, commits: 2 },
      ]);
    },
    LONG_TIMEOUT_MS,
  );

  it(
    'reparo sem compensacao duplica; compensateRepairedHour deixa MV == oraculo',
    async () => {
      const hourOfEvent1 = new Date('2026-06-10T10:00:00Z');
      const oracleBefore = await queryGroups(ch, ORACLE_GROUPS_SQL);

      // Simula o reparo do loader (GU-103) SEM compensacao: DELETE leve na
      // fonte (a MV nao enxerga) + re-INSERT do mesmo evento.
      await ch.command({
        query:
          `ALTER TABLE events_raw DELETE ` +
          `WHERE toStartOfHour(created_at) = toDateTime('2026-06-10 10:00:00', 'UTC') ` +
          `SETTINGS mutations_sync = 2`,
      });
      await ch.insert({
        table: 'events_raw',
        values: [eventRow(1, 'PushEvent', 101, 'alice', '2026-06-10 10:00:00', 3)],
        format: 'JSONEachRow',
      });

      // A MV contou o evento 1 duas vezes (3+5+4+3 = 15 em vez de 12).
      const before = await queryGroups(ch, MV_GROUPS_SQL);
      const juneBefore = before.find((row) => row.actor_id === 101 && row.month === 202606);
      expect(juneBefore?.commits).toBe(15);
      expect(juneBefore?.commits).not.toBe(oracleBefore.find((r) => r.actor_id === 101 && r.month === 202606)?.commits);

      // Compensacao: apaga os grupos afetados e re-insere o agregado real.
      const logged: string[] = [];
      const result = await compensateRepairedHour(ch, hourOfEvent1, (m) => logged.push(m));
      expect(result).toEqual({ groups: 1, mvExists: true });
      expect(logged.some((m) => m.includes('recompostos'))).toBe(true);

      const after = await queryGroups(ch, MV_GROUPS_SQL);
      const oracleAfter = await queryGroups(ch, ORACLE_GROUPS_SQL);
      expect(after).toEqual(oracleAfter);
      const juneAfter = after.find((row) => row.actor_id === 101 && row.month === 202606);
      expect(juneAfter).toEqual({ actor_id: 101, month: 202606, commits: 12, login: 'alice_renamed' });
    },
    LONG_TIMEOUT_MS,
  );

  it(
    'fluxo real do loader: hora parcial -> reparo -> compensacao automatica (sem duplicar)',
    async () => {
      const lines = Array.from({ length: 50 }, (_, i) =>
        eventLine(4_000_000 + i, 'PushEvent', 4_000_000 + i, `dev_${i}`, createdAtWithinHour(i)),
      );
      const filePath = join(tempDir, 'hora.json.gz');
      await writeFile(filePath, gzipSync(Buffer.from(`${lines.join('\n')}\n`, 'utf8')));

      // Run interrompido (crash real, padrao do loader.test.ts): o checkpoint
      // ficou 'running' (0 rows, gravado no inicio do run) e 25 das 50 linhas
      // entraram no ClickHouse — a MV ja contou essas 25.
      const partialRows = lines
        .slice(0, 25)
        .map((line) => JSON.parse(line))
        .map((raw: { id: string; type: string; actor: { id: number; login: string }; repo: { id: number; name: string }; payload: { distinct_size: number }; created_at: string }) => ({
          event_id: Number(raw.id),
          event_type: raw.type,
          actor_id: raw.actor.id,
          actor_login: raw.actor.login,
          repo_id: raw.repo.id,
          repo_name: raw.repo.name,
          org_id: null,
          created_at: '2026-07-30 14:00:00',
          push_distinct_size: raw.payload.distinct_size,
          push_size: raw.payload.distinct_size,
          ref: 'refs/heads/main',
        }));
      await ch.insert({ table: 'events_raw', values: partialRows, format: 'JSONEachRow' });
      await upsertCheckpoint(pool, {
        stage: 'ingest',
        target: TEST_HOUR_TARGET,
        status: 'running',
        rows: 0,
      });

      // Retomada: reparo (apaga a hora e re-insere as 50) + compensacao
      // automatica da MV no final do loader.
      const logged: string[] = [];
      const resumed = await loadHourFile(filePath, TEST_HOUR, {
        clickhouse: ch,
        pool,
        log: (m) => logged.push(m),
      });
      expect(resumed.skipped).toBe(false);
      expect(resumed.repaired).toBe(true);
      expect(resumed.inserted).toBe(50);
      // O loader compensou a MV apos o reparo (nota honesta no log).
      expect(logged.some((m) => m.includes('recompostos'))).toBe(true);

      const mv = await queryGroups(ch, MV_GROUPS_SQL);
      const oracle = await queryGroups(ch, ORACLE_GROUPS_SQL);
      expect(mv).toEqual(oracle);
      // A hora reparada contribui exatamente uma vez: 50 commits no total.
      const hourContribution = mv
        .filter((row) => row.month === 202607 && row.actor_id >= 4_000_000)
        .reduce((sum, row) => sum + row.commits, 0);
      expect(hourContribution).toBe(50);
    },
    LONG_TIMEOUT_MS,
  );
});
