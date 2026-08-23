// Testes do sync mv_dev_totals (ClickHouse) -> devs (Postgres) — GU-303.
//
// Parte 1 — unit (client ClickHouse fake + pool fake, sem rede): normalizacao
//   e validacao de dominio na fronteira (fecha os follow-ups MEDIO de GU-003 e
//   BAIXO de GU-006: metrica corrompida LANCA com o dev_id, nunca vira
//   supergigante silenciosa); shape das queries do stage persistente; fluxo de
//   paginas (cursor avanca mesmo com pagina so de sem-login — regressao do
//   loop infinito); ciclo de scan (novo vs retomada; o scan novo ignora cursor
//   de run 'done' e a retomada acumula paginas no MESMO scan); persistencia do
//   cursor por pagina; contagens do run.
// Parte 2 — integracao contra ClickHouse + Postgres locais (skipIf probe de
//   2s, bancos proprios): fluxo real completo (events_raw -> MVs -> refresh ->
//   sync), login via argMaxMerge, sem-login honesto, upsert de atualizados,
//   marcados nao deletados, pipeline_runs com contagens, retomada por cursor.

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
  COUNT_INSERIDOS_SQL,
  INSERT_STAGE_SQL,
  INSERT_UNRESOLVED_SQL,
  LOGINS_SQL,
  MARK_MISSING_SQL,
  PAGE_SQL,
  SYNC_DEVS_STAGE,
  SYNC_DEVS_TARGET,
  UPSERT_SQL,
  getLastRunStatus,
  getSyncCursor,
  normalizeDevTotalsRow,
  setSyncCursor,
  syncDevs,
} from './sync-devs.js';
import { MV_DEV_TOTALS, refreshDevTotals } from './totals.js';

// ---------------------------------------------------------------------------
// Parte 1 — unit (sem rede)
// ---------------------------------------------------------------------------

describe('normalizeDevTotalsRow — fronteira de dominio (follow-ups GU-003/GU-006)', () => {
  const raw = (over: Partial<Record<string, string | number>> = {}, login = 'alice') =>
    normalizeDevTotalsRow(
      {
        actor_id: 101,
        commits_total: 12,
        commits_12m: 5,
        repos_count: 2,
        stars_received: 7,
        ...over,
      },
      login,
    );

  it('linha valida vira a linha tipada do sync', () => {
    expect(raw()).toEqual({
      dev_id: 101,
      login: 'alice',
      commits_total: 12,
      commits_12m: 5,
      repos_count: 2,
      stars_received: 7,
    });
  });

  it('UInt64 como string (JSONEachRow) e aceito', () => {
    expect(raw({ commits_total: '9000000000000' }).commits_total).toBe(9_000_000_000_000);
  });

  it('NaN/nao-numerico lanCa com contexto (colorClass(NaN) viraria supergigante)', () => {
    for (const corrupt of [NaN, 'NaN', 'abc', undefined]) {
      expect(() => raw({ commits_total: corrupt })).toThrow(TypeError);
    }
    expect(() => raw({ commits_total: NaN })).toThrow(/commits_total do dev 101/);
  });

  it('negativo e float lanCam (contagem de eventos nao pode ser nem um nem outro)', () => {
    expect(() => raw({ commits_12m: -1 })).toThrow(TypeError);
    expect(() => raw({ repos_count: 1.5 })).toThrow(TypeError);
    expect(() => raw({ stars_received: '-3' })).toThrow(TypeError);
    expect(() => raw({ actor_id: 0 })).toThrow(TypeError);
  });
});

describe('queries do stage persistente — shape testavel', () => {
  it('INSERT_STAGE_SQL: pagina -> devs_sync_stage chaveado por scan_id', () => {
    expect(INSERT_STAGE_SQL).toContain('INSERT INTO devs_sync_stage');
    expect(INSERT_STAGE_SQL).toContain('unnest($2::bigint[])');
    // Pagina relida apos crash entre paginas nao duplica (mesmo scan).
    expect(INSERT_STAGE_SQL).toContain('ON CONFLICT (scan_id, dev_id) DO NOTHING');
  });

  it('INSERT_UNRESOLVED_SQL: sem-login tambem e por scan', () => {
    expect(INSERT_UNRESOLVED_SQL).toContain('INSERT INTO devs_sync_unresolved');
    expect(INSERT_UNRESOLVED_SQL).toContain('ON CONFLICT (scan_id, dev_id) DO NOTHING');
  });

  it('upsert, contagem e mark sao escopados por scan_id (nunca leem scan alheio)', () => {
    expect(UPSERT_SQL).toContain('ON CONFLICT (dev_id) DO UPDATE');
    expect(UPSERT_SQL).toContain('WHERE scan_id = $1');
    expect(COUNT_INSERIDOS_SQL).toContain('WHERE s.scan_id = $1');
    expect(MARK_MISSING_SQL).toContain('UPDATE devs d');
    expect(MARK_MISSING_SQL).toContain('commits_12m = 0');
    expect(MARK_MISSING_SQL).toContain('s.scan_id = $1');
    expect(MARK_MISSING_SQL).toContain('u.scan_id = $1');
  });
});

describe('queries do sync — shape testavel', () => {
  it('PAGE_SQL: keyset sobre a PK de mv_dev_totals com LIMIT de pagina', () => {
    expect(PAGE_SQL).toContain(`FROM ${MV_DEV_TOTALS}`);
    expect(PAGE_SQL).toContain('WHERE actor_id > {cursor:UInt32}');
    expect(PAGE_SQL).toContain('ORDER BY actor_id');
    expect(PAGE_SQL).toContain('LIMIT {pageSize:UInt32}');
  });

  it('logins da pagina via argMaxMerge filtrado pelos ids', () => {
    expect(LOGINS_SQL).toContain('argMaxMerge(last_login) AS login');
    expect(LOGINS_SQL).toContain('actor_id IN ({ids:Array(UInt32)})');
    expect(LOGINS_SQL).toContain('GROUP BY actor_id');
  });

  it('upsert e mark usam dev_id (actor_id e a chave estavel; login nao)', () => {
    expect(UPSERT_SQL).toContain('ON CONFLICT (dev_id) DO UPDATE');
    expect(MARK_MISSING_SQL).toContain('UPDATE devs d');
    expect(MARK_MISSING_SQL).toContain('commits_12m = 0');
  });
});

describe('cursor persistido — sync_cursors (scan + retomada, aceite #6)', () => {
  class FakeClient {
    queries: string[] = [];
    rows: Array<Record<string, string | Date>> = [];
    async query(sql: string): Promise<{ rows: Array<Record<string, string | Date>> }> {
      this.queries.push(sql);
      return { rows: this.rows };
    }
  }

  it('getSyncCursor devolve null sem registro', async () => {
    const client = new FakeClient();
    expect(await getSyncCursor(client as unknown as PoolClient, SYNC_DEVS_STAGE)).toBeNull();
    expect(client.queries[0]).toContain('FROM sync_cursors WHERE stage = $1');
  });

  it('getSyncCursor normaliza cursor_value (int8 vem como string) e carrega scan_id', async () => {
    const client = new FakeClient();
    client.rows = [
      { stage: SYNC_DEVS_STAGE, cursor_value: '12345', scan_id: 'scan-abc', updated_at: new Date() },
    ];
    const result = await getSyncCursor(client as unknown as PoolClient, SYNC_DEVS_STAGE);
    expect(result).toEqual({
      stage: SYNC_DEVS_STAGE,
      cursorValue: 12345,
      scanId: 'scan-abc',
      updatedAt: expect.any(Date),
    });
  });

  it('setSyncCursor grava scan_id junto do cursor (ON CONFLICT reutiliza o stage)', async () => {
    const client = new FakeClient();
    await setSyncCursor(client as unknown as PoolClient, SYNC_DEVS_STAGE, 900, 'scan-abc');
    expect(client.queries[0]).toContain('INSERT INTO sync_cursors');
    expect(client.queries[0]).toContain('ON CONFLICT (stage) DO UPDATE');
    await expect(
      setSyncCursor(client as unknown as PoolClient, SYNC_DEVS_STAGE, -1, 'scan-abc'),
    ).rejects.toThrow(RangeError);
    await expect(
      setSyncCursor(client as unknown as PoolClient, SYNC_DEVS_STAGE, 1, ''),
    ).rejects.toThrow(RangeError);
  });

  it('getLastRunStatus devolve null sem run e o status quando existe', async () => {
    const client = new FakeClient();
    expect(
      await getLastRunStatus(client as unknown as PoolClient, SYNC_DEVS_STAGE, SYNC_DEVS_TARGET),
    ).toBeNull();
    client.rows = [{ status: 'running' }];
    expect(
      await getLastRunStatus(client as unknown as PoolClient, SYNC_DEVS_STAGE, SYNC_DEVS_TARGET),
    ).toBe('running');
  });
});

/** Client ClickHouse fake: serva paginas por keyset e logins por pagina. */
class FakeClickHouse {
  totals: Array<Record<string, string | number>> = [];
  loginByDev: Map<number, string> = new Map();
  queries: string[] = [];
  commandQueries: string[] = [];

  async query(params: {
    query: string;
    query_params?: Record<string, unknown>;
    format?: string;
  }): Promise<{ json: <T>() => Promise<T> }> {
    this.queries.push(params.query);
    if (params.query.includes('FROM mv_dev_totals')) {
      const cursor = Number(params.query_params?.['cursor'] ?? 0);
      const pageSize = Number(params.query_params?.['pageSize']);
      const page = this.totals.filter((row) => Number(row.actor_id) > cursor).slice(0, pageSize);
      return { json: async <T>() => page as T };
    }
    const ids = (params.query_params?.['ids'] as number[] | undefined) ?? [];
    return {
      json: async <T>() =>
        ids
          .filter((id) => this.loginByDev.has(id))
          .map((id) => ({ actor_id: String(id), login: this.loginByDev.get(id) })) as T,
    };
  }
}

/** Pool/Client fake: responde por conteudo da SQL (single-writer como o pipeline). */
class FakePoolClient {
  sqls: string[] = [];
  cursorRegistries: number[] = [];
  cursorScanIds: string[] = [];
  stageScanIds: string[] = [];
  countInseridos = '1';
  markRowCount = 1;
  existingCursor: string | null = null;
  existingScanId = 'scan-resume';
  lastRunStatus: string | null = null;
  released = 0;

  release(): void {
    this.released += 1;
  }

  query(
    sql: string,
    params?: unknown[],
  ): { rows: Array<Record<string, string | Date>>; rowCount?: number } {
    this.sqls.push(sql);
    if (sql.includes('SELECT status FROM pipeline_runs')) {
      return {
        rows:
          this.lastRunStatus === null
            ? []
            : [{ status: this.lastRunStatus, target: SYNC_DEVS_TARGET }],
      };
    }
    if (sql.includes('FROM sync_cursors')) {
      return {
        rows:
          this.existingCursor === null
            ? []
            : [
                {
                  stage: SYNC_DEVS_STAGE,
                  cursor_value: this.existingCursor,
                  scan_id: this.existingScanId,
                  updated_at: new Date(),
                },
              ],
      };
    }
    if (sql.includes('INSERT INTO sync_cursors')) {
      this.cursorRegistries.push(Number(params?.[1]));
      this.cursorScanIds.push(String(params?.[2]));
      return { rows: [] };
    }
    if (sql === INSERT_STAGE_SQL) {
      this.stageScanIds.push(String(params?.[0]));
      return { rows: [] };
    }
    // Ordem importa: MARK_MISSING tambem contem 'FROM devs_sync_stage s'
    // (no WHERE) — o UPDATE precisa ser detectado antes da contagem.
    if (sql.includes('UPDATE devs d')) {
      return { rows: [], rowCount: this.markRowCount };
    }
    if (sql.includes('FROM devs_sync_stage s')) {
      return { rows: [{ n: this.countInseridos }] };
    }
    return { rows: [] };
  }
}

function fakePoolOf(client: FakePoolClient): {
  connect(): Promise<PoolClient>;
} {
  return { connect: async () => client as unknown as PoolClient };
}

describe('syncDevs — unit (fluxo de paginas, ciclo de scan, retomada e contagens)', () => {
  it('primeiro run: scan novo, upsert unico, cursor+scan persistidos por pagina, contagens justas', async () => {
    const ch = new FakeClickHouse();
    ch.totals = [
      { actor_id: '1', commits_total: '10', commits_12m: '4', repos_count: '1', stars_received: '2' },
      { actor_id: '2', commits_total: '20', commits_12m: '8', repos_count: '2', stars_received: '3' },
      { actor_id: '3', commits_total: '30', commits_12m: '12', repos_count: '3', stars_received: '4' },
    ];
    // dev 2 sem login (criador sem push): semLogin, nunca inventado.
    ch.loginByDev.set(1, 'alice');
    ch.loginByDev.set(3, 'carol');

    const client = new FakePoolClient();
    client.countInseridos = '1';

    const logged: string[] = [];
    const result = await syncDevs({
      clickhouse: ch as unknown as ClickHouseClient,
      pool: fakePoolOf(client),
      pageSize: 2,
      log: (message) => logged.push(message),
    });

    expect(result).toEqual({
      lidos: 3,
      inseridos: 1,
      atualizados: 1,
      marcados: 1,
      semLogin: 1,
      lastCursor: 3,
      resumedFrom: 0,
      elapsedMs: expect.any(Number),
    });
    // Cursor gravado por pagina: apos pagina [1,2] o cursor e 2; apos [3], 3.
    expect(client.cursorRegistries).toEqual([2, 3]);
    // O MESMO scan acumula as paginas (retomada futura anexa nele).
    expect(client.cursorScanIds).toHaveLength(2);
    expect(new Set(client.cursorScanIds).size).toBe(1);
    expect(new Set(client.stageScanIds).size).toBe(1);
    expect(client.stageScanIds[0]).toBe(client.cursorScanIds[0]);
    // Primeiro run: scan novo logado explicitamente.
    expect(logged.some((message) => message.includes('scan novo'))).toBe(true);
    expect(logged.some((message) => message.includes('primeiro run'))).toBe(true);
    // Recorrente da pagina gravada no stage persistente (nao TEMP table).
    expect(client.sqls.filter((sql) => sql === INSERT_STAGE_SQL)).toHaveLength(2);
    expect(client.sqls.some((sql) => sql === UPSERT_SQL)).toBe(true);
    // Sem-login logado explicitamente (regra 6 — corte silencioso proibido)
    // e gravado no unresolved do scan.
    expect(logged.some((message) => message.includes('dev 2 sem login'))).toBe(true);
    expect(client.sqls.some((sql) => sql.includes('INSERT INTO devs_sync_unresolved'))).toBe(true);
    // pipeline_runs: running no inicio, done no fim. (stage vai em $1,
    // nao inlined na SQL.)
    const runs = client.sqls.filter((sql) => sql.includes('INSERT INTO pipeline_runs'));
    expect(runs).toHaveLength(2);
  });

  it('pagina so de sem-login avanca o cursor (regressao do loop infinito)', async () => {
    const ch = new FakeClickHouse();
    ch.totals = [
      { actor_id: '10', commits_total: '0', commits_12m: '0', repos_count: '0', stars_received: '1' },
      { actor_id: '11', commits_total: '0', commits_12m: '0', repos_count: '0', stars_received: '1' },
    ];
    // Nenhum login: toda pagina cai em sem_login.
    const client = new FakePoolClient();
    client.countInseridos = '0';

    const result = await syncDevs({
      clickhouse: ch as unknown as ClickHouseClient,
      pool: fakePoolOf(client),
      pageSize: 1,
    });

    expect(result.semLogin).toBe(2);
    expect(result.lidos).toBe(2);
    expect(result.lastCursor).toBe(11);
    expect(client.cursorRegistries).toEqual([10, 11]);
    // Avanco nao depende de copyable: o scan acumula so os unresolved.
    expect(new Set(client.stageScanIds).size).toBe(0);
    expect(client.sqls.filter((sql) => sql.includes('INSERT INTO devs_sync_unresolved')))
      .toHaveLength(2);
  });

  it('retoma o scan do cursor persistido (run anterior interrompido)', async () => {
    const ch = new FakeClickHouse();
    ch.totals = [
      { actor_id: '5', commits_total: '50', commits_12m: '50', repos_count: '1', stars_received: '0' },
    ];
    ch.loginByDev.set(5, 'eve');
    const client = new FakePoolClient();
    client.existingCursor = '5'; // run anterior morreu apos a pagina 5
    client.lastRunStatus = 'running'; // ...e o status ficou 'running'
    client.countInseridos = '0';
    client.markRowCount = 0;

    const logged: string[] = [];
    const result = await syncDevs({
      clickhouse: ch as unknown as ClickHouseClient,
      pool: fakePoolOf(client),
      pageSize: 2,
      log: (message) => logged.push(message),
    });

    expect(result).toEqual({
      lidos: 0,
      inseridos: 0,
      atualizados: 0,
      marcados: 0,
      semLogin: 0,
      lastCursor: 5,
      resumedFrom: 5,
      elapsedMs: expect.any(Number),
    });
    // Retomada acumula no MESMO scan (as paginas do run anterior continuam la).
    expect(logged.some((message) => message.includes(`retomando scan scan-resume do cursor 5`)))
      .toBe(true);
    expect(client.cursorScanIds).toEqual([]); // nenhuma pagina -> cursor intocado
  });

  it('run anterior done ignora o cursor persistido: scan novo do zero', async () => {
    const ch = new FakeClickHouse();
    ch.totals = [
      { actor_id: '5', commits_total: '50', commits_12m: '50', repos_count: '1', stars_received: '0' },
    ];
    ch.loginByDev.set(5, 'eve');
    const client = new FakePoolClient();
    client.existingCursor = '5'; // cursor de um scan antigo COMPLETO
    client.lastRunStatus = 'done';
    client.countInseridos = '0';
    client.markRowCount = 0;

    const logged: string[] = [];
    const result = await syncDevs({
      clickhouse: ch as unknown as ClickHouseClient,
      pool: fakePoolOf(client),
      pageSize: 2,
      log: (message) => logged.push(message),
    });

    expect(result.lidos).toBe(1);
    expect(result.resumedFrom).toBe(0);
    expect(result.lastCursor).toBe(5);
    expect(logged.some((message) => message.includes('run anterior concluido'))).toBe(true);
  });

  it('rejeita pageSize invalido', async () => {
    const ch = new FakeClickHouse();
    await expect(
      syncDevs({ clickhouse: ch as unknown as ClickHouseClient, pool: fakePoolOf(new FakePoolClient()), pageSize: 0 }),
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

const clickHouseAvailable = await probeClickHouse();
const postgresAvailable = await probePostgres();

const REPO_ROOT = fileURLToPath(new URL('../../../../', import.meta.url));
const SCHEMA_SQL_PATH = join(REPO_ROOT, 'infra/clickhouse/schema.sql');
const MV_COMMITS_SQL_PATH = join(REPO_ROOT, 'infra/clickhouse/mv_dev_commits_monthly.sql');
const MV_LANGUAGE_SQL_PATH = join(REPO_ROOT, 'infra/clickhouse/mv_dev_language_monthly.sql');
const MV_STARS_SQL_PATH = join(REPO_ROOT, 'infra/clickhouse/mv_repo_stars.sql');
const TOTALS_SQL_PATH = join(REPO_ROOT, 'infra/clickhouse/mv_dev_totals.sql');

const CH_TEST_DATABASE = 'universe_test_syncdevs';
const PG_TEST_DATABASE = 'universe_test_syncdevs_pg';
const TEST_TIMEOUT_MS = 60_000;

/** Divide um arquivo de DDL em statements (1 por command do client). */
function splitSqlStatements(sql: string): string[] {
  const withoutComments = sql
    .split('\n')
    .filter((line) => !line.trim().startsWith('--'))
    .join('\n');
  return withoutComments
    .split(/;\s*\n/)
    .map((statement) => statement.trim())
    .filter((statement) => statement.length > 0)
    .map((statement) => `${statement};`);
}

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

function createRepoRow(id: number, actorId: number, login: string, createdAt: string, repoId: number): EventRow {
  return {
    event_id: id,
    event_type: 'CreateEvent',
    actor_id: actorId,
    actor_login: login,
    repo_id: repoId,
    repo_name: `owner/repo_${repoId}`,
    org_id: null,
    created_at: createdAt,
    push_distinct_size: 0,
    push_size: 0,
    ref: '',
    action: '',
  };
}

function watchRow(id: number, actorId: number, login: string, createdAt: string, repoId: number): EventRow {
  return {
    event_id: id,
    event_type: 'WatchEvent',
    actor_id: actorId,
    actor_login: login,
    repo_id: repoId,
    repo_name: `owner/repo_${repoId}`,
    org_id: null,
    created_at: createdAt,
    push_distinct_size: 0,
    push_size: 0,
    ref: '',
    action: '',
  };
}

interface DevRow {
  dev_id: string;
  login: string;
  commits_total: string;
  commits_12m: string;
  repos_count: string;
  stars_received: string;
}

async function readDevs(pool: Pool): Promise<DevRow[]> {
  const result = await pool.query<DevRow>(
    `SELECT dev_id::text, login, commits_total::text, commits_12m::text,
            repos_count::text, stars_received::text
     FROM devs ORDER BY dev_id`,
  );
  return result.rows;
}

describe.skipIf(!clickHouseAvailable || !postgresAvailable)('syncDevs — integracao ClickHouse + Postgres locais', () => {
  let ch: ClickHouseClient;
  let adminPg: Pool;
  let pool: Pool;

  beforeAll(async () => {
    // ClickHouse: banco proprio (padrao dos testes de integracao de L1).
    const adminCh = createClient(clickhouseConfigFromEnv());
    await adminCh.command({ query: 'DROP DATABASE IF EXISTS universe_test_syncdevs' });
    await adminCh.command({ query: 'CREATE DATABASE universe_test_syncdevs' });
    await adminCh.close();
    ch = createClient({ ...clickhouseConfigFromEnv(), database: CH_TEST_DATABASE });
    await ch.command({ query: await readFile(SCHEMA_SQL_PATH, 'utf8') });
    await ch.command({ query: await readFile(MV_COMMITS_SQL_PATH, 'utf8') });
    await ch.command({ query: await readFile(MV_LANGUAGE_SQL_PATH, 'utf8') });
    await ch.command({ query: await readFile(MV_STARS_SQL_PATH, 'utf8') });
    for (const statement of splitSqlStatements(await readFile(TOTALS_SQL_PATH, 'utf8'))) {
      await ch.command({ query: statement });
    }

    // Postgres: banco proprio, migrations do repo (inclui a 006 do GU-303).
    adminPg = new Pool({ ...pgConfigFromEnv(), database: 'postgres', max: 1 });
    await adminPg.query(`DROP DATABASE IF EXISTS ${PG_TEST_DATABASE} WITH (FORCE)`);
    await adminPg.query(`CREATE DATABASE ${PG_TEST_DATABASE}`);
    pool = new Pool({ ...pgConfigFromEnv(), database: PG_TEST_DATABASE, max: 4 });
    await runMigrations(pool, defaultMigrationsDir(import.meta.url));
  }, TEST_TIMEOUT_MS);

  afterAll(async () => {
    if (ch) await ch.close();
    const adminCh = createClient(clickhouseConfigFromEnv());
    await adminCh.command({ query: 'DROP DATABASE IF EXISTS universe_test_syncdevs' });
    await adminCh.close();
    if (pool) await pool.end();
    await adminPg.query(`DROP DATABASE IF EXISTS ${PG_TEST_DATABASE} WITH (FORCE)`);
    await adminPg.end();
  }, TEST_TIMEOUT_MS);

  async function seedEvents(): Promise<void> {
    await ch.insert({
      table: 'events_raw',
      values: [
        // 101 alice: cria 501/502, 12 commits (10 em 2026-06, 2 em 2026-07).
        createRepoRow(1, 101, 'alice', '2026-06-01 08:00:00', 501),
        createRepoRow(2, 101, 'alice', '2026-06-28 09:00:00', 502),
        pushRow(3, 101, 'alice', '2026-06-10 10:00:00', 4, 501),
        pushRow(4, 101, 'alice', '2026-06-30 23:50:00', 6, 502),
        pushRow(5, 101, 'alice', '2026-07-01 00:10:00', 2, 502),
        // 102 bob: cria 503, 8 commits.
        createRepoRow(6, 102, 'bob', '2026-06-02 08:00:00', 503),
        pushRow(7, 102, 'bob', '2026-06-15 08:00:00', 7, 503),
        pushRow(8, 102, 'bob', '2026-07-05 08:00:00', 1, 503),
        // 103 carol: watcher puro — sem linha em mv_dev_totals.
        watchRow(9, 103, 'carol', '2026-06-20 10:00:00', 501),
        watchRow(10, 103, 'carol', '2026-07-02 10:00:00', 501),
        // 104 dani: cria 998 SEM nunca dar push — tem linha (criador), sem login.
        createRepoRow(11, 104, 'dani', '2026-06-05 10:00:00', 998),
        // 105 eve: star no repo da dani (stars_received da dani > 0).
        watchRow(12, 105, 'eve', '2026-07-06 10:00:00', 998),
      ],
      format: 'JSONEachRow',
    });
    await refreshDevTotals(ch, () => undefined);
  }

  it(
    'fluxo completo: upsert (atualizados + inseridos), sem-login honesto, marcados nao deletados',
    async () => {
      await seedEvents();
      // Estado pre-sync: alice com login VELHO e metricas defasadas; bob ausente;
      // dani ausente (sera o caso sem-login); dev 999 (sumira, sera marcado).
      await pool.query(
        `INSERT INTO devs (dev_id, login, commits_total, commits_12m, repos_count, stars_received)
         VALUES (101, 'alice_old', 99, 99, 99, 99), (999, 'ghost', 5, 5, 1, 0)`,
      );

      const result = await syncDevs({ clickhouse: ch, pool, pageSize: 2, log: () => undefined });

      expect(result).toEqual({
        lidos: 3, // 101, 102, 104
        inseridos: 1, // 102
        atualizados: 1, // 101
        marcados: 1, // 999
        semLogin: 1, // 104 (criador sem push)
        lastCursor: 104,
        resumedFrom: 0,
        elapsedMs: expect.any(Number),
      });

      const rows = await readDevs(pool);
      expect(rows).toEqual([
        // carol deu 2 stars no 501 (da alice); ninguem starou 502/503.
        { dev_id: '101', login: 'alice', commits_total: '12', commits_12m: '12', repos_count: '2', stars_received: '2' },
        { dev_id: '102', login: 'bob', commits_total: '8', commits_12m: '8', repos_count: '1', stars_received: '0' },
        // 999 marcado: continha da fatia, commits_12m zerado (nao deletado).
        { dev_id: '999', login: 'ghost', commits_total: '5', commits_12m: '0', repos_count: '1', stars_received: '0' },
      ]);
      // Watcher puro e sem-login NAO entram em devs (nada inventado).
      expect(rows.some((row) => row.dev_id === '103')).toBe(false);
      expect(rows.some((row) => row.dev_id === '104')).toBe(false);

      // Contagens em pipeline_runs (aceite #5) + duracao via timestamps.
      const run = await pool.query<{
        status: string; rows: string; lidos: string; inseridos: string;
        atualizados: string; marcados: string; sem_login: string; started_at: Date; finished_at: Date;
      }>(
        `SELECT status, rows::text, lidos::text, inseridos::text, atualizados::text,
                marcados::text, sem_login::text, started_at, finished_at
         FROM pipeline_runs WHERE stage = 'sync-devs' AND target = 'devs'`,
      );
      expect(run.rows[0]).toMatchObject({
        status: 'done',
        rows: '3',
        lidos: '3',
        inseridos: '1',
        atualizados: '1',
        marcados: '1',
        sem_login: '1',
      });
      expect(run.rows[0]?.finished_at).toBeInstanceOf(Date);
      expect((run.rows[0]?.finished_at.getTime() ?? 0) >= (run.rows[0]?.started_at.getTime() ?? 0)).toBe(true);
    },
    TEST_TIMEOUT_MS,
  );

  it(
    'retomada por cursor: segundo run nao rele nada e as contagens zeram (aceite #6)',
    async () => {
      // Simula o crash entre runs: o status ficou 'running' no meio do scan.
      await pool.query(
        `UPDATE pipeline_runs SET status = 'running'
         WHERE stage = $1 AND target = $2`,
        [SYNC_DEVS_STAGE, SYNC_DEVS_TARGET],
      );
      const logged: string[] = [];
      const result = await syncDevs({ clickhouse: ch, pool, pageSize: 2, log: (message) => logged.push(message) });

      expect(result).toEqual({
        lidos: 0,
        inseridos: 0,
        atualizados: 0,
        // 999 nao esta no scan (nao existe no ClickHouse) — o mark roda a
        // cada commit de scan completo; 101/102 estao no stage persistido do
        // scan retomado, entao NAO sao marcados (regressao: quando o stage
        // era TEMP por run, a retomada marcava por engano quem o run anterior
        // ja tinha lido).
        marcados: 1,
        semLogin: 0,
        lastCursor: 104,
        resumedFrom: 104,
        elapsedMs: expect.any(Number),
      });
      expect(logged.some((message) => message.includes('retomando scan'))).toBe(true);
      // devs intactos apos a retomada (sem duplicacao nem regressao).
      expect(await readDevs(pool)).toHaveLength(3);
      expect(await readDevs(pool)).toMatchObject([
        { dev_id: '101', commits_12m: '12' },
        { dev_id: '102', commits_12m: '8' },
        { dev_id: '999', commits_12m: '0' },
      ]);
      const marcados = await pool.query("SELECT commits_12m::text FROM devs WHERE dev_id = 999");
      expect(marcados.rows[0]?.commits_12m).toBe('0');
    },
    TEST_TIMEOUT_MS,
  );

  it(
    'rerun do zero: idempotente, devs identicos, atualizados exclui sem-login',
    async () => {
      await pool.query('DELETE FROM sync_cursors WHERE stage = $1', [SYNC_DEVS_STAGE]);
      const before = await readDevs(pool);
      const result = await syncDevs({ clickhouse: ch, pool, pageSize: 2, log: () => undefined });
      // 101 e 102 na stage (atualizados); 104 sem login. 999 fora da stage.
      expect(result.lidos).toBe(3);
      expect(result.inseridos).toBe(0);
      expect(result.atualizados).toBe(2);
      expect(result.semLogin).toBe(1);
      expect(result.marcados).toBe(1); // 999 marcado de novo (valor ja 0)
      expect(result.lastCursor).toBe(104);
      expect(result.resumedFrom).toBe(0);
      expect(await readDevs(pool)).toEqual(before);
    },
    TEST_TIMEOUT_MS,
  );
});