// Testes das materialized views derivadas de events_raw e da compensacao do
// reparo do loader (GU-105 + GU-106 + GU-201).
//
// Parte 1 — unit com client ClickHouse fake (sem rede): monthKey, o shape das
//   queries da compensacao (DELETE dos grupos afetados + re-INSERT do agregado
//   real) para as quatro MVs — commits, language, stars e repo_commits —
//   incluindo os casos MV ausente e hora sem eventos.
// Parte 2 — integracao contra ClickHouse + Postgres locais (skipIf probe de
//   2s): MV == agregacao direta (oraculo) para as quatro MVs, atualizacao
//   incremental a cada INSERT, login mais recente por grupo (rename), query
//   de actor conhecido em < 1s, e o fluxo real de reparo do loader com
//   compensacao automatica (incluindo o adversarial de stars duplicadas).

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
import {
  chunkCompensationIds,
  compensateRepairedHour,
  COMPENSATION_IDS_BUDGET_BYTES,
  monthKey,
  MV_DEV_COMMITS_MONTHLY,
  MV_DEV_LANGUAGE_MONTHLY,
  MV_REPO_COMMITS_MONTHLY,
  MV_REPO_MOONS,
  MV_REPO_STARS,
  REPAIRABLE_MVS,
} from './mv.js';

const REPO_ROOT = fileURLToPath(new URL('../../../../', import.meta.url));
const SCHEMA_SQL_PATH = join(REPO_ROOT, 'infra/clickhouse/schema.sql');
const MV_SQL_PATH = join(REPO_ROOT, 'infra/clickhouse/mv_dev_commits_monthly.sql');
const MV_LANGUAGE_SQL_PATH = join(REPO_ROOT, 'infra/clickhouse/mv_dev_language_monthly.sql');
const MV_STARS_SQL_PATH = join(REPO_ROOT, 'infra/clickhouse/mv_repo_stars.sql');
const MV_REPO_COMMITS_SQL_PATH = join(REPO_ROOT, 'infra/clickhouse/mv_repo_commits_monthly.sql');
const MV_REPO_MOONS_SQL_PATH = join(REPO_ROOT, 'infra/clickhouse/mv_repo_moons.sql');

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

/** Client ClickHouse fake: responde system.tables e as chaves distintas da hora. */
class FakeClickHouse {
  existingTables: string[] = [];
  keysInHour: { actor_id: number[]; repo_id: number[] } = { actor_id: [], repo_id: [] };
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
      return {
        json: async <T>() => this.existingTables.map((name) => ({ name })) as T,
      };
    }
    const keyColumn = params.query.includes('DISTINCT repo_id') ? 'repo_id' : 'actor_id';
    return {
      json: async <T>() =>
        this.keysInHour[keyColumn].map((id) => ({ [keyColumn]: String(id) })) as T,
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

  it('nenhuma MV no banco: nada compensado, nota honesta no log', async () => {
    const fake = new FakeClickHouse();
    fake.existingTables = [];
    fake.keysInHour = { actor_id: [101], repo_id: [50] };
    const logged: string[] = [];
    const result = await compensateRepairedHour(
      fake as unknown as ClickHouseClient,
      TEST_HOUR,
      (m) => logged.push(m),
    );
    expect(result).toEqual({ groupsByMv: {}, mvsFound: [] });
    expect(fake.queries).toHaveLength(1);
    expect(fake.queries[0]).toContain('system.tables');
    expect(fake.commands).toHaveLength(0);
    expect(logged.some((m) => m.includes('nenhuma MV'))).toBe(true);
  });

  it('hora sem eventos: sem DELETE nem re-INSERT', async () => {
    const fake = new FakeClickHouse();
    fake.existingTables = [MV_DEV_COMMITS_MONTHLY, MV_REPO_STARS];
    fake.keysInHour = { actor_id: [], repo_id: [] };
    const logged: string[] = [];
    const result = await compensateRepairedHour(
      fake as unknown as ClickHouseClient,
      TEST_HOUR,
      (m) => logged.push(m),
    );
    expect(result).toEqual({ groupsByMv: {}, mvsFound: [MV_DEV_COMMITS_MONTHLY, MV_REPO_STARS] });
    expect(fake.queries).toHaveLength(3);
    expect(fake.commands).toHaveLength(0);
    expect(logged.some((m) => m.includes('sem eventos'))).toBe(true);
  });

  it('so mv_dev_commits_monthly: DELETE dos grupos + re-INSERT com params (regressao GU-105)', async () => {
    const fake = new FakeClickHouse();
    fake.existingTables = [MV_DEV_COMMITS_MONTHLY];
    fake.keysInHour = { actor_id: [101, 102], repo_id: [50] };
    const result = await compensateRepairedHour(
      fake as unknown as ClickHouseClient,
      TEST_HOUR,
      silentLog(),
    );
    expect(result).toEqual({
      groupsByMv: { [MV_DEV_COMMITS_MONTHLY]: 2 },
      mvsFound: [MV_DEV_COMMITS_MONTHLY],
    });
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
    // O re-INSERT espelha o WHERE da definicao da MV: sem o filtro de
    // event_type, actor com so WatchEvents ganharia linha falsa de commits 0.
    expect(insertSql).toContain("event_type = 'PushEvent'");

    // A hora do teste (2026-07-30) pertence ao mes 202607; os ids sao os
    // actors da hora, na ordem em que vieram do SELECT DISTINCT.
    expect(fake.commandParams[0]).toEqual({ ids: [101, 102], month: 202607 });
    expect(fake.commandParams[1]).toEqual({ ids: [101, 102], month: 202607 });
  });

  it('so mv_dev_language_monthly: grupos (actor_id, repo_id, month)', async () => {
    const fake = new FakeClickHouse();
    fake.existingTables = [MV_DEV_LANGUAGE_MONTHLY];
    fake.keysInHour = { actor_id: [101, 102], repo_id: [50] };
    const result = await compensateRepairedHour(
      fake as unknown as ClickHouseClient,
      TEST_HOUR,
      silentLog(),
    );
    expect(result).toEqual({
      groupsByMv: { [MV_DEV_LANGUAGE_MONTHLY]: 2 },
      mvsFound: [MV_DEV_LANGUAGE_MONTHLY],
    });
    expect(fake.commands).toHaveLength(2);

    const [deleteSql, insertSql] = fake.commands;
    expect(deleteSql).toContain(`ALTER TABLE ${MV_DEV_LANGUAGE_MONTHLY} DELETE`);
    expect(deleteSql).toContain('actor_id IN ({ids:Array(UInt32)})');
    expect(deleteSql).toContain('month = {month:UInt32}');
    expect(insertSql).toContain(`INSERT INTO ${MV_DEV_LANGUAGE_MONTHLY}`);
    expect(insertSql).toContain('sum(push_distinct_size) AS commits');
    expect(insertSql).toContain('GROUP BY actor_id, repo_id, month');
    expect(insertSql).toContain("event_type = 'PushEvent'");
    expect(fake.commandParams[0]).toEqual({ ids: [101, 102], month: 202607 });
    expect(fake.commandParams[1]).toEqual({ ids: [101, 102], month: 202607 });
  });

  it('so mv_repo_stars: grupos repo_id, sem dimensao de mes', async () => {
    const fake = new FakeClickHouse();
    fake.existingTables = [MV_REPO_STARS];
    fake.keysInHour = { actor_id: [101], repo_id: [50, 60] };
    const result = await compensateRepairedHour(
      fake as unknown as ClickHouseClient,
      TEST_HOUR,
      silentLog(),
    );
    expect(result).toEqual({
      groupsByMv: { [MV_REPO_STARS]: 2 },
      mvsFound: [MV_REPO_STARS],
    });
    expect(fake.commands).toHaveLength(2);

    const [deleteSql, insertSql] = fake.commands;
    expect(deleteSql).toContain(`ALTER TABLE ${MV_REPO_STARS} DELETE`);
    expect(deleteSql).toContain('repo_id IN ({ids:Array(UInt32)})');
    expect(deleteSql).not.toContain('month');
    expect(insertSql).toContain(`INSERT INTO ${MV_REPO_STARS}`);
    expect(insertSql).toContain("countIf(event_type = 'WatchEvent') AS stars");
    expect(insertSql).toContain("countIf(event_type = 'ForkEvent') AS forks");
    expect(insertSql).toContain('GROUP BY repo_id');
    expect(insertSql).toContain("event_type IN ('WatchEvent', 'ForkEvent')");
    expect(fake.commandParams[0]).toEqual({ ids: [50, 60] });
    expect(fake.commandParams[1]).toEqual({ ids: [50, 60] });
  });

  it('so mv_repo_commits_monthly: grupos (repo_id, month), espelha o WHERE da MV', async () => {
    const fake = new FakeClickHouse();
    fake.existingTables = [MV_REPO_COMMITS_MONTHLY];
    fake.keysInHour = { actor_id: [101], repo_id: [50, 60] };
    const result = await compensateRepairedHour(
      fake as unknown as ClickHouseClient,
      TEST_HOUR,
      silentLog(),
    );
    expect(result).toEqual({
      groupsByMv: { [MV_REPO_COMMITS_MONTHLY]: 2 },
      mvsFound: [MV_REPO_COMMITS_MONTHLY],
    });
    expect(fake.commands).toHaveLength(2);

    const [deleteSql, insertSql] = fake.commands;
    // DELETE do grupo (repo_id, month) com mutations_sync = 2.
    expect(deleteSql).toContain(`ALTER TABLE ${MV_REPO_COMMITS_MONTHLY} DELETE`);
    expect(deleteSql).toContain('repo_id IN ({ids:Array(UInt32)})');
    expect(deleteSql).toContain('month = {month:UInt32}');
    expect(deleteSql).toContain('mutations_sync = 2');
    // Re-INSERT de MES INTEIRO (o DELETE apaga o grupo e o re-INSERT recompoe
    // do events_raw completo do mes — idempotente).
    expect(insertSql).toContain(`INSERT INTO ${MV_REPO_COMMITS_MONTHLY}`);
    expect(insertSql).toContain('sum(push_distinct_size) AS commits');
    expect(insertSql).toContain('count() AS pushes');
    expect(insertSql).toContain('argMaxState(repo_name, created_at) AS repo_name_state');
    expect(insertSql).toContain('FROM events_raw');
    expect(insertSql).toContain('GROUP BY repo_id, month');
    // O re-INSERT espelha o WHERE da definicao da MV (event_type = 'PushEvent'
    // — contrato GU-105/106): sem o filtro, repo so com WatchEvents ganharia
    // linha falsa de commits 0.
    expect(insertSql).toContain("event_type = 'PushEvent'");
    expect(fake.commandParams[0]).toEqual({ ids: [50, 60], month: 202607 });
    expect(fake.commandParams[1]).toEqual({ ids: [50, 60], month: 202607 });
  });

  it('todas as MVs: 10 comandos na ordem de REPAIRABLE_MVS, params por MV', async () => {
    const fake = new FakeClickHouse();
    fake.existingTables = [...REPAIRABLE_MVS];
    fake.keysInHour = { actor_id: [101], repo_id: [50] };
    const result = await compensateRepairedHour(
      fake as unknown as ClickHouseClient,
      TEST_HOUR,
      silentLog(),
    );
    expect(result).toEqual({
      groupsByMv: {
        [MV_DEV_COMMITS_MONTHLY]: 1,
        [MV_DEV_LANGUAGE_MONTHLY]: 1,
        [MV_REPO_STARS]: 1,
        [MV_REPO_COMMITS_MONTHLY]: 1,
        [MV_REPO_MOONS]: 1,
      },
      mvsFound: [...REPAIRABLE_MVS],
    });
    expect(fake.commands).toHaveLength(10);
    expect(fake.commandParams).toEqual([
      { ids: [101], month: 202607 },
      { ids: [101], month: 202607 },
      { ids: [101], month: 202607 },
      { ids: [101], month: 202607 },
      { ids: [50] },
      { ids: [50] },
      { ids: [50], month: 202607 },
      { ids: [50], month: 202607 },
      { ids: [50] },
      { ids: [50] },
    ]);
  });

  it('hora sem push (so Watch/Fork): stars, repo_commits e moons compensadas, commits e language inalteradas', async () => {
    const fake = new FakeClickHouse();
    fake.existingTables = [...REPAIRABLE_MVS];
    fake.keysInHour = { actor_id: [], repo_id: [50] };
    const logged: string[] = [];
    const result = await compensateRepairedHour(
      fake as unknown as ClickHouseClient,
      TEST_HOUR,
      (m) => logged.push(m),
    );
    expect(result).toEqual({
      groupsByMv: {
        [MV_DEV_COMMITS_MONTHLY]: 0,
        [MV_DEV_LANGUAGE_MONTHLY]: 0,
        [MV_REPO_STARS]: 1,
        [MV_REPO_COMMITS_MONTHLY]: 1,
        [MV_REPO_MOONS]: 1,
      },
      mvsFound: [...REPAIRABLE_MVS],
    });
    // repo_commits compensa pela chave da hora (repo 50) mesmo sem PushEvent
    // na hora: o DELETE apaga o grupo (repo, month) e o re-INSERT recompoe o
    // MES INTEIRO de events_raw (so PushEvent) — idempotente. moons faz o
    // MESMO com o repo inteiro (sem dimensao de mes, como stars): o DELETE
    // apaga as linhas do repo e o re-INSERT recompoe a HISTORIA inteira.
    expect(fake.commands).toHaveLength(6);
    expect(fake.commands[0]).toContain(`ALTER TABLE ${MV_REPO_STARS} DELETE`);
    expect(fake.commandParams[0]).toEqual({ ids: [50] });
    expect(fake.commands[2]).toContain(`ALTER TABLE ${MV_REPO_COMMITS_MONTHLY} DELETE`);
    expect(fake.commandParams[2]).toEqual({ ids: [50], month: 202607 });
    expect(fake.commands[4]).toContain(`ALTER TABLE ${MV_REPO_MOONS} DELETE`);
    expect(fake.commandParams[4]).toEqual({ ids: [50] });
    expect(fake.commands[5]).toContain(`INSERT INTO ${MV_REPO_MOONS}`);
    expect(fake.commandParams[5]).toEqual({ ids: [50] });
    expect(logged.some((m) => m.includes('sem eventos de push'))).toBe(true);
  });

  it('hora real (~30k ids): comandos em chunks com param sob o orcamento (regressao Field value too long)', async () => {
    const fake = new FakeClickHouse();
    fake.existingTables = [MV_DEV_COMMITS_MONTHLY];
    // Magnitude realista de ids do GitHub (10 digitos): hora 2026-08-02 14:00
    // UTC tem 23095 actors; 23095 x 11 bytes ~= 254 KB > 128 KB (default de
    // http_max_field_value_size no 24.8).
    const actorIds = Array.from({ length: 23095 }, (_, i) => 2_100_000_000 + i);
    fake.keysInHour = { actor_id: actorIds, repo_id: [] };
    const result = await compensateRepairedHour(
      fake as unknown as ClickHouseClient,
      TEST_HOUR,
      silentLog(),
    );
    expect(result.groupsByMv[MV_DEV_COMMITS_MONTHLY]).toBe(23095);
    expect(fake.commands.length).toBeGreaterThanOrEqual(4);
    expect(fake.commands.length % 2).toBe(0);
    for (let i = 0; i < fake.commands.length; i += 2) {
      expect(fake.commands[i]).toContain(`ALTER TABLE ${MV_DEV_COMMITS_MONTHLY} DELETE`);
      expect(fake.commands[i + 1]).toContain(`INSERT INTO ${MV_DEV_COMMITS_MONTHLY}`);
      const ids = fake.commandParams[i]!.ids as number[];
      const idsJson = JSON.stringify(ids);
      // Folga para o percent-encoding de [ , ] do clickhouse-js na URL.
      expect(idsJson.length).toBeLessThanOrEqual(COMPENSATION_IDS_BUDGET_BYTES);
      expect(fake.commandParams[i]).toEqual(fake.commandParams[i + 1]);
      expect(fake.commandParams[i]!.month).toBe(202607);
    }
    const totalIds = fake.commandParams.reduce(
      (acc, p, i) => acc + (i % 2 === 1 ? (p.ids as number[]).length : 0),
      0,
    );
    expect(totalIds).toBe(23095);
  });
});

describe('chunkCompensationIds — divisao por orcamento de bytes', () => {
  it('ids pequenos cabem em um chunk (vazio -> vazio)', () => {
    expect(chunkCompensationIds([])).toEqual([]);
    expect(chunkCompensationIds([1, 2, 3])).toEqual([[1, 2, 3]]);
    expect(chunkCompensationIds([1, 2, 3], 1024)).toEqual([[1, 2, 3]]);
  });

  it('chunk fecha no meio quando o custo passa do orcamento', () => {
    // Cada id custa 2 bytes (1 digito + virgula); orcamento 9 => 4 ids por chunk.
    expect(chunkCompensationIds([1, 2, 3, 4, 5, 6, 7], 9)).toEqual([
      [1, 2, 3, 4],
      [5, 6, 7],
    ]);
  });

  it('nenhum chunk tem JSON (na representacao da URL) acima do orcamento', () => {
    const ids = Array.from({ length: 100_000 }, (_, i) => 2_100_000_000 + i);
    const chunks = chunkCompensationIds(ids, 64 * 1024);
    expect(chunks.length).toBeGreaterThan(10);
    for (const chunk of chunks) {
      const json = `[${chunk.join(',')}]`;
      expect(json.length).toBeLessThanOrEqual(64 * 1024);
    }
    const flattened = chunks.flat();
    expect(flattened).toEqual(ids);
  });

  it('id unico maior que o orcamento vira chunk proprio (nunca quebra em vao)', () => {
    const big = 9_999_999_999;
    expect(chunkCompensationIds([big], 4)).toEqual([[big]]);
    expect(chunkCompensationIds([1, big, 2], 4)).toEqual([[1], [big], [2]]);
  });

  it('orcamento invalido: RangeError', () => {
    expect(() => chunkCompensationIds([1], 0)).toThrow(RangeError);
    expect(() => chunkCompensationIds([1], 1.5)).toThrow(RangeError);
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

/** Le a MV de commits consolidada: sum(commits) + argMaxMerge(last_login). */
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

interface StarsRow {
  repo_id: string | number;
  stars: string | number;
  forks: string | number;
}

interface NormalizedStars {
  repo_id: number;
  stars: number;
  forks: number;
}

/** MV de stars consolidada (sum no merge) e o oraculo equivalente (countIf). */
const MV_STARS_SQL =
  `SELECT repo_id, sum(stars) AS stars, sum(forks) AS forks ` +
  `FROM mv_repo_stars GROUP BY repo_id ORDER BY repo_id`;

const ORACLE_STARS_SQL =
  `SELECT repo_id, ` +
  `countIf(event_type = 'WatchEvent') AS stars, countIf(event_type = 'ForkEvent') AS forks ` +
  `FROM events_raw WHERE event_type IN ('WatchEvent', 'ForkEvent') ` +
  `GROUP BY repo_id ORDER BY repo_id`;

async function queryStars(ch: ClickHouseClient, sql: string): Promise<NormalizedStars[]> {
  const result = await ch.query({ query: sql, format: 'JSONEachRow' });
  const rows = await result.json<StarsRow>();
  return rows.map((row) => ({
    repo_id: Number(row.repo_id),
    stars: Number(row.stars),
    forks: Number(row.forks),
  }));
}

interface LanguageRow {
  actor_id: string | number;
  repo_id: string | number;
  month: string | number;
  commits: string | number;
}

interface NormalizedLanguage {
  actor_id: number;
  repo_id: number;
  month: number;
  commits: number;
}

/** MV de linguagem consolidada (sum no merge) e o oraculo equivalente. */
const MV_LANGUAGE_SQL =
  `SELECT actor_id, repo_id, month, sum(commits) AS commits ` +
  `FROM mv_dev_language_monthly GROUP BY actor_id, repo_id, month ` +
  `ORDER BY actor_id, repo_id, month`;

const ORACLE_LANGUAGE_SQL =
  `SELECT actor_id, repo_id, toYYYYMM(created_at) AS month, ` +
  `sum(push_distinct_size) AS commits ` +
  `FROM events_raw WHERE event_type = 'PushEvent' ` +
  `GROUP BY actor_id, repo_id, month ORDER BY actor_id, repo_id, month`;

async function queryLanguage(ch: ClickHouseClient, sql: string): Promise<NormalizedLanguage[]> {
  const result = await ch.query({ query: sql, format: 'JSONEachRow' });
  const rows = await result.json<LanguageRow>();
  return rows.map((row) => ({
    actor_id: Number(row.actor_id),
    repo_id: Number(row.repo_id),
    month: Number(row.month),
    commits: Number(row.commits),
  }));
}

interface RepoCommitsRow {
  repo_id: string | number;
  month: string | number;
  commits: string | number;
  pushes: string | number;
  repo_name: string;
}

interface NormalizedRepoCommits {
  repo_id: number;
  month: number;
  commits: number;
  pushes: number;
  repo_name: string;
}

/** MV de commits por repo consolidada (sum no merge) — a fila de GU-201. */
const MV_REPO_COMMITS_SQL =
  `SELECT repo_id, month, sum(commits) AS commits, sum(pushes) AS pushes, ` +
  `argMaxMerge(repo_name_state) AS repo_name ` +
  `FROM mv_repo_commits_monthly GROUP BY repo_id, month ORDER BY repo_id, month`;

/** Oráculo: agregacao direta sobre events_raw (a fonte da verdade). */
const ORACLE_REPO_COMMITS_SQL =
  `SELECT repo_id, toYYYYMM(created_at) AS month, ` +
  `sum(push_distinct_size) AS commits, count() AS pushes, ` +
  `argMax(repo_name, created_at) AS repo_name ` +
  `FROM events_raw WHERE event_type = 'PushEvent' ` +
  `GROUP BY repo_id, month ORDER BY repo_id, month`;

async function queryRepoCommits(
  ch: ClickHouseClient,
  sql: string,
): Promise<NormalizedRepoCommits[]> {
  const result = await ch.query({ query: sql, format: 'JSONEachRow' });
  const rows = await result.json<RepoCommitsRow>();
  return rows.map((row) => ({
    repo_id: Number(row.repo_id),
    month: Number(row.month),
    commits: Number(row.commits),
    pushes: Number(row.pushes),
    repo_name: row.repo_name,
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
    action: '',
  };
}

/** Igual a eventRow, mas com repo_id explicito (o id do evento nem sempre e o do repo). */
function eventRowWithRepo(
  id: number,
  type: string,
  actorId: number,
  login: string,
  createdAt: string,
  distinct: number,
  repoId: number,
): EventRow {
  return {
    ...eventRow(id, type, actorId, login, createdAt, distinct),
    repo_id: repoId,
    repo_name: `owner/repo_${repoId}`,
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

describe.skipIf(!localServicesAvailable)('MVs derivadas de events_raw — integracao ClickHouse local', () => {
  let adminPool: Pool;
  let pool: Pool;
  let ch: ClickHouseClient;
  let tempDir = '';

  beforeAll(async () => {
    // Postgres (checkpoint do loader, fluxo de reparo) + ClickHouse (MVs) em
    // banco proprio. Os DDLs versionados (schema.sql + os 4 arquivos de MV)
    // sao lidos do repositorio e aplicados — isso tambem valida que os
    // arquivos aplicam limpos, do jeito que o compose roda.
    adminPool = new Pool({ ...pgConfigFromEnv(), database: 'postgres', max: 1 });
    await adminPool.query('DROP DATABASE IF EXISTS universe_test_mv WITH (FORCE)');
    await adminPool.query('CREATE DATABASE universe_test_mv');
    pool = new Pool({ ...pgConfigFromEnv(), database: TEST_DATABASE, max: 2 });
    await runMigrations(pool, defaultMigrationsDir(import.meta.url));

    const schemaSql = await readFile(SCHEMA_SQL_PATH, 'utf8');
    const mvSql = await readFile(MV_SQL_PATH, 'utf8');
    const mvLanguageSql = await readFile(MV_LANGUAGE_SQL_PATH, 'utf8');
    const mvStarsSql = await readFile(MV_STARS_SQL_PATH, 'utf8');
    const mvRepoCommitsSql = await readFile(MV_REPO_COMMITS_SQL_PATH, 'utf8');
    const mvRepoMoonsSql = await readFile(MV_REPO_MOONS_SQL_PATH, 'utf8');
    const admin = createClient(clickhouseConfigFromEnv());
    await admin.command({ query: 'DROP DATABASE IF EXISTS universe_test_mv' });
    await admin.command({ query: 'CREATE DATABASE universe_test_mv' });
    await admin.close();

    ch = createClient({ ...clickhouseConfigFromEnv(), database: TEST_DATABASE });
    await ch.command({ query: schemaSql });
    await ch.command({ query: mvSql });
    await ch.command({ query: mvLanguageSql });
    await ch.command({ query: mvStarsSql });
    await ch.command({ query: mvRepoCommitsSql });
    await ch.command({ query: mvRepoMoonsSql });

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
    'MV de commits == agregacao direta: PushEvent por (actor_id, month), so distinct_size, sem nao-Push',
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
    'reparo sem compensacao duplica; compensateRepairedHour deixa MV de commits == oraculo',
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
      // A hora 2026-06-10-10 tem o actor 101 (push) e o repo 1 — as cinco
      // MVs existem no banco de teste, entao as cinco sao tocadas.
      expect(result).toEqual({
        groupsByMv: {
          [MV_DEV_COMMITS_MONTHLY]: 1,
          [MV_DEV_LANGUAGE_MONTHLY]: 1,
          [MV_REPO_STARS]: 1,
          [MV_REPO_COMMITS_MONTHLY]: 1,
          [MV_REPO_MOONS]: 1,
        },
        mvsFound: [...REPAIRABLE_MVS],
      });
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
      // entraram no ClickHouse — as MVs ja contaram essas 25.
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
      // automatica das MVs no final do loader.
      const logged: string[] = [];
      const resumed = await loadHourFile(filePath, TEST_HOUR, {
        clickhouse: ch,
        pool,
        log: (m) => logged.push(m),
      });
      expect(resumed.skipped).toBe(false);
      expect(resumed.repaired).toBe(true);
      expect(resumed.inserted).toBe(50);
      // O loader compensou as MVs apos o reparo (nota honesta no log).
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

  // -------------------------------------------------------------------------
  // GU-106 — mv_repo_stars e mv_dev_language_monthly
  //
  // Dados com atores 2xx/3xx, repos 10-55 e meses 202605/202606 — sem colidir
  // com as assercoes exatas de GU-105 (atores 101/102/999/4M+, meses 202606/
  // 202607). A tabela de teste e descartada no afterAll; o padrao e os testes
  // acumularem estado propositalmente.
  // -------------------------------------------------------------------------

  it(
    'mv_repo_stars == agregacao direta: Watch/ForkEvent por repo, sem PushEvent',
    async () => {
      await ch.insert({
        table: 'events_raw',
        values: [
          // repo 10: 2 WatchEvents + 1 ForkEvent
          eventRowWithRepo(10, 'WatchEvent', 301, 'watcher1', '2026-05-10 08:00:00', 0, 10),
          eventRowWithRepo(11, 'WatchEvent', 302, 'watcher2', '2026-05-10 09:00:00', 0, 10),
          eventRowWithRepo(12, 'ForkEvent', 303, 'forker1', '2026-05-11 09:00:00', 0, 10),
          // repo 20: 1 WatchEvent
          eventRowWithRepo(20, 'WatchEvent', 304, 'watcher4', '2026-05-12 08:00:00', 0, 20),
          // repo 30: 1 ForkEvent
          eventRowWithRepo(30, 'ForkEvent', 305, 'forker2', '2026-05-14 09:00:00', 0, 30),
          // repo 40: PushEvent — nao entra na MV de stars
          eventRowWithRepo(40, 'PushEvent', 306, 'pusher6', '2026-05-15 10:00:00', 3, 40),
        ],
        format: 'JSONEachRow',
      });

      const mv = await queryStars(ch, MV_STARS_SQL);
      const oracle = await queryStars(ch, ORACLE_STARS_SQL);
      expect(mv).toEqual(oracle);
      // A MV acumula repos de outros testes do arquivo (ex.: repo 5, WatchEvent
      // do GU-105) — assercao por subconjunto dos repos deste teste.
      const mine = mv.filter((row) => [10, 20, 30].includes(row.repo_id));
      expect(mine).toEqual([
        { repo_id: 10, stars: 2, forks: 1 },
        { repo_id: 20, stars: 1, forks: 0 },
        { repo_id: 30, stars: 0, forks: 1 },
      ]);
      // O PushEvent do repo 40 nao gera linha na MV de stars.
      expect(mv.some((row) => row.repo_id === 40)).toBe(false);
    },
    LONG_TIMEOUT_MS,
  );

  it(
    'mv_dev_language_monthly == agregacao direta: (actor_id, repo_id, month), so distinct_size',
    async () => {
      await ch.insert({
        table: 'events_raw',
        values: [
          // (201, repo 50, 202605) = 3 + 2 = 5 (dois dias, mesmo grupo)
          eventRowWithRepo(50, 'PushEvent', 201, 'carla', '2026-05-02 10:00:00', 3, 50),
          eventRowWithRepo(52, 'PushEvent', 201, 'carla', '2026-05-03 09:00:00', 2, 50),
          // (201, repo 51, 202605) = 5
          eventRowWithRepo(51, 'PushEvent', 201, 'carla', '2026-05-20 12:00:00', 5, 51),
          // (202, repo 53, 202605) = 7
          eventRowWithRepo(53, 'PushEvent', 202, 'davi', '2026-05-15 08:00:00', 7, 53),
          // (202, repo 54, 202606) = 4 — virada de mes
          eventRowWithRepo(54, 'PushEvent', 202, 'davi', '2026-06-05 08:00:00', 4, 54),
          // WatchEvent da carla no repo 55 — nao entra na MV de linguagem
          eventRowWithRepo(55, 'WatchEvent', 201, 'carla', '2026-05-03 09:30:00', 0, 55),
        ],
        format: 'JSONEachRow',
      });

      const mv = await queryLanguage(ch, MV_LANGUAGE_SQL);
      const oracle = await queryLanguage(ch, ORACLE_LANGUAGE_SQL);
      expect(mv).toEqual(oracle);
      // A MV acumula grupos de outros testes do arquivo (GU-105: atores 101/102
      // e 4M+) — assercao por subconjunto dos grupos deste teste.
      const mine = mv.filter((row) => [201, 202].includes(row.actor_id));
      expect(mine).toEqual([
        { actor_id: 201, repo_id: 50, month: 202605, commits: 5 },
        { actor_id: 201, repo_id: 51, month: 202605, commits: 5 },
        { actor_id: 202, repo_id: 53, month: 202605, commits: 7 },
        { actor_id: 202, repo_id: 54, month: 202606, commits: 4 },
      ]);
      // O WatchEvent do repo 55 nao gera grupo.
      expect(mv.some((row) => row.repo_id === 55)).toBe(false);
    },
    LONG_TIMEOUT_MS,
  );

  it(
    'mv_repo_commits_monthly == agregacao direta: (repo_id, month), so PushEvent, nome via argMax',
    async () => {
      // Rename dentro do mes: o evento mais recente do repo 60 carrega outro
      // nome — argMax(repo_name, created_at) deve vencer no grupo.
      const renamedRow = {
        ...eventRowWithRepo(61, 'PushEvent', 201, 'carla_rn', '2026-05-03 09:00:00', 2, 60),
        repo_name: 'org/renamed-60',
      };
      await ch.insert({
        table: 'events_raw',
        values: [
          // (repo 60, 202605) = 3 + 2 = 5 commits, 2 pushes
          eventRowWithRepo(60, 'PushEvent', 201, 'carla', '2026-05-02 10:00:00', 3, 60),
          renamedRow,
          // (repo 61, 202605) = 7 commits, 1 push
          eventRowWithRepo(62, 'PushEvent', 202, 'davi', '2026-05-15 08:00:00', 7, 61),
          // (repo 62, 202606) = 4 commits, 1 push — virada de mes
          eventRowWithRepo(63, 'PushEvent', 202, 'davi', '2026-06-05 08:00:00', 4, 62),
          // WatchEvent no repo 63 — nao entra na MV (filtro event_type)
          eventRowWithRepo(64, 'WatchEvent', 301, 'watcher', '2026-05-03 09:30:00', 0, 63),
        ],
        format: 'JSONEachRow',
      });

      const mv = await queryRepoCommits(ch, MV_REPO_COMMITS_SQL);
      const oracle = await queryRepoCommits(ch, ORACLE_REPO_COMMITS_SQL);
      expect(mv).toEqual(oracle);
      // A MV acumula repos de outros testes do arquivo (GU-105: repos 1 e 6;
      // GU-106: repos 10-56) — assercao por subconjunto dos repos deste teste.
      const mine = mv.filter((row) => [60, 61, 62].includes(row.repo_id));
      expect(mine).toEqual([
        { repo_id: 60, month: 202605, commits: 5, pushes: 2, repo_name: 'org/renamed-60' },
        { repo_id: 61, month: 202605, commits: 7, pushes: 1, repo_name: 'owner/repo_61' },
        { repo_id: 62, month: 202606, commits: 4, pushes: 1, repo_name: 'owner/repo_62' },
      ]);
      // O WatchEvent do repo 63 nao gera grupo.
      expect(mv.some((row) => row.repo_id === 63)).toBe(false);
    },
    LONG_TIMEOUT_MS,
  );

  it(
    'incremental a cada INSERT: stars e linguagem refletem sem operacao manual',
    async () => {
      await ch.insert({
        table: 'events_raw',
        values: [
          // Mais um star no repo 20 (o 2o WatchEvent dele).
          eventRowWithRepo(21, 'WatchEvent', 304, 'watcher4', '2026-05-13 08:00:00', 0, 20),
          // Mais um push da carla no repo 51.
          eventRowWithRepo(56, 'PushEvent', 201, 'carla', '2026-05-25 08:00:00', 1, 51),
        ],
        format: 'JSONEachRow',
      });

      const stars = await queryStars(ch, MV_STARS_SQL);
      const starsOracle = await queryStars(ch, ORACLE_STARS_SQL);
      expect(stars).toEqual(starsOracle);
      expect(stars.find((row) => row.repo_id === 20)).toEqual({ repo_id: 20, stars: 2, forks: 0 });

      const language = await queryLanguage(ch, MV_LANGUAGE_SQL);
      const languageOracle = await queryLanguage(ch, ORACLE_LANGUAGE_SQL);
      expect(language).toEqual(languageOracle);
      expect(language.find((row) => row.actor_id === 201 && row.repo_id === 51)).toEqual({
        actor_id: 201,
        repo_id: 51,
        month: 202605,
        commits: 6,
      });
    },
    LONG_TIMEOUT_MS,
  );

  it(
    'reparo sem compensacao duplica stars; compensacao deixa MV == oraculo',
    async () => {
      const starsOracleBefore = await queryStars(ch, ORACLE_STARS_SQL);

      // Hora 2026-05-10-08: contem apenas o WatchEvent do repo 10 (evento 10).
      // Reparo SEM compensacao: DELETE leve na fonte (as MVs nao enxergam) +
      // re-INSERT do mesmo evento.
      await ch.command({
        query:
          `ALTER TABLE events_raw DELETE ` +
          `WHERE toStartOfHour(created_at) = toDateTime('2026-05-10 08:00:00', 'UTC') ` +
          `SETTINGS mutations_sync = 2`,
      });
      await ch.insert({
        table: 'events_raw',
        values: [eventRowWithRepo(10, 'WatchEvent', 301, 'watcher1', '2026-05-10 08:00:00', 0, 10)],
        format: 'JSONEachRow',
      });

      // A MV de stars contou o evento 10 duas vezes (2 + 1 = 3 em vez de 2).
      const before = await queryStars(ch, MV_STARS_SQL);
      const repo10Before = before.find((row) => row.repo_id === 10);
      expect(repo10Before?.stars).toBe(3);
      expect(repo10Before?.stars).not.toBe(
        starsOracleBefore.find((r) => r.repo_id === 10)?.stars,
      );

      // Compensacao: recompoe os grupos da hora nas cinco MVs presentes.
      const logged: string[] = [];
      const result = await compensateRepairedHour(
        ch,
        new Date('2026-05-10T08:00:00Z'),
        (m) => logged.push(m),
      );
      // A hora tem o actor 301 e o repo 10; so o repo tem WatchEvent, mas a
      // reposicao de grupos e por chave da hora (actor + repo), nao por evento.
      expect(result).toEqual({
        groupsByMv: {
          [MV_DEV_COMMITS_MONTHLY]: 1,
          [MV_DEV_LANGUAGE_MONTHLY]: 1,
          [MV_REPO_STARS]: 1,
          [MV_REPO_COMMITS_MONTHLY]: 1,
          [MV_REPO_MOONS]: 1,
        },
        mvsFound: [...REPAIRABLE_MVS],
      });
      expect(logged.some((m) => m.includes('recompostos'))).toBe(true);

      const after = await queryStars(ch, MV_STARS_SQL);
      const starsOracleAfter = await queryStars(ch, ORACLE_STARS_SQL);
      expect(after).toEqual(starsOracleAfter);
      expect(after.find((row) => row.repo_id === 10)).toEqual({ repo_id: 10, stars: 2, forks: 1 });

      // Consistencia ampla: as quatro MVs batem com o oraculo apos a reposicao.
      const language = await queryLanguage(ch, MV_LANGUAGE_SQL);
      expect(language).toEqual(await queryLanguage(ch, ORACLE_LANGUAGE_SQL));
      const groups = await queryGroups(ch, MV_GROUPS_SQL);
      expect(groups).toEqual(await queryGroups(ch, ORACLE_GROUPS_SQL));
      const repoCommits = await queryRepoCommits(ch, MV_REPO_COMMITS_SQL);
      expect(repoCommits).toEqual(await queryRepoCommits(ch, ORACLE_REPO_COMMITS_SQL));
    },
    LONG_TIMEOUT_MS,
  );
});
