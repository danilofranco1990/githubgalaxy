// Testes do sync de orgs/org_members a partir de MemberEvent (GU-304).
//
// Parte 1 — unit (client ClickHouse fake + pool fake, sem rede):
//   normalizacao/validacao de dominio; shape das queries; fluxo em batches
//   (org sem login = unresolved; membro fora de devs = unresolved + nao
//   inserido; upsert de orgs; org->devs sem sobrescrever; contagens do run).
// Parte 2 — integracao contra ClickHouse + Postgres locais (skipIf probe de
//   2s, bancos proprios): MemberEvents reais -> orgs, org_members e orgs em
//   devs; membro sem dev nao vira par; re-execucao idempotente; contagens.

import { Readable } from 'node:stream';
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
  COUNT_EXISTING_ORGS_SQL,
  COUNT_UNRESOLVED_MEMBERS_SQL,
  INSERT_MEMBERS_SQL,
  ORGS_SQL,
  SYNC_ORGS_STAGE,
  SYNC_ORGS_TARGET,
  UPSERT_ORGS_AS_DEVS_SQL,
  UPSERT_ORGS_SQL,
  normalizeOrgRow,
  syncOrgs,
  type OrgRowRaw,
} from './sync-orgs.js';

// ---------------------------------------------------------------------------
// Parte 1 — unit (sem rede)
// ---------------------------------------------------------------------------

describe('normalizeOrgRow — fronteira de dominio', () => {
  const raw = (over: Partial<OrgRowRaw> = {}): OrgRowRaw => ({
    org_id: 500,
    login: 'acme',
    members: [101, 102],
    ...over,
  });

  it('linha valida vira a linha tipada do sync', () => {
    expect(normalizeOrgRow(raw())).toEqual({ orgId: 500, login: 'acme', members: [101, 102] });
  });

  it('UInt32 como string (JSONEachRow) e aceito', () => {
    expect(normalizeOrgRow(raw({ org_id: '500', members: ['101', 102] }))).toEqual({
      orgId: 500,
      login: 'acme',
      members: [101, 102],
    });
  });

  it('login vazio (repo_name sem owner) vira null = unresolved, nunca login vazio', () => {
    expect(normalizeOrgRow(raw({ login: '' }))).toBeNull();
    expect(normalizeOrgRow(raw({ login: undefined as unknown as string }))).toBeNull();
  });

  it('valor corrompido lanca com contexto (nunca org inventado)', () => {
    expect(() => normalizeOrgRow(raw({ org_id: NaN }))).toThrow(TypeError);
    expect(() => normalizeOrgRow(raw({ org_id: 0 }))).toThrow(TypeError);
    expect(() => normalizeOrgRow(raw({ org_id: 4_294_967_296 }))).toThrow(TypeError);
    expect(() => normalizeOrgRow(raw({ members: [0] }))).toThrow(TypeError);
    expect(() => normalizeOrgRow(raw({ members: [-1] }))).toThrow(TypeError);
    expect(() => normalizeOrgRow(raw({ members: ['abc'] }))).toThrow(TypeError);
  });
});

describe('queries do sync de orgs — shape testavel', () => {
  it('ORGS_SQL: agrega o slice MemberEvent por org com login corrente via argMax', () => {
    expect(ORGS_SQL).toContain("event_type = 'MemberEvent'");
    expect(ORGS_SQL).toContain('groupUniqArray(actor_id) AS members');
    expect(ORGS_SQL).toContain('argMax(splitByChar');
    expect(ORGS_SQL).toContain('GROUP BY org_id');
    expect(ORGS_SQL).toContain('ORDER BY org_id');
  });

  it('upserts sao idempotentes por chave estavel (org_id)', () => {
    expect(UPSERT_ORGS_SQL).toContain('INSERT INTO orgs');
    expect(UPSERT_ORGS_SQL).toContain('ON CONFLICT (org_id) DO UPDATE SET login');
    expect(UPSERT_ORGS_AS_DEVS_SQL).toContain('INSERT INTO devs');
    // Org ja existente em devs (com metricas reais do GU-303) nao e sobrescrito.
    expect(UPSERT_ORGS_AS_DEVS_SQL).toContain('ON CONFLICT (dev_id) DO NOTHING');
    expect(INSERT_MEMBERS_SQL).toContain('ON CONFLICT (org_id, dev_id) DO NOTHING');
    expect(INSERT_MEMBERS_SQL).toContain('JOIN devs d ON d.dev_id = m.dev_id');
  });

  it('membro fora de devs e contado (nunca descartado em silencio)', () => {
    expect(COUNT_UNRESOLVED_MEMBERS_SQL).toContain('LEFT JOIN devs');
    expect(COUNT_UNRESOLVED_MEMBERS_SQL).toContain('FILTER (WHERE d.dev_id IS NULL)');
    expect(COUNT_EXISTING_ORGS_SQL).toContain('FROM orgs');
  });
});

/** Client ClickHouse fake: entrega um unico stream de linhas de orgs. */
class FakeClickHouse {
  orgRows: OrgRowRaw[] = [];
  queries: string[] = [];

  async query(params: {
    query: string;
    format?: string;
  }): Promise<{ stream<_T>(): Readable; json<T>(): Promise<T> }> {
    this.queries.push(params.query);
    return {
      stream: <_T>() =>
        Readable.from([this.orgRows.map((row) => ({ json: () => row }))] as _T[]),
      json: async <T>() => this.orgRows as T,
    };
  }
}

/** Pool/Client fake: responde por conteudo da SQL (single-writer como o pipeline). */
class FakePoolClient {
  sqls: string[] = [];
  existingOrgIds: Set<number> = new Set();
  memberDevIdsInDevs: Set<number> = new Set();
  released = 0;

  release(): void {
    this.released += 1;
  }

  query(
    sql: string,
    params?: unknown[],
  ): { rows: Array<Record<string, string | Date>>; rowCount?: number } {
    this.sqls.push(sql);
    if (sql.includes(COUNT_EXISTING_ORGS_SQL)) {
      const orgIds = (params?.[0] as number[] | undefined) ?? [];
      const existing = orgIds.filter((id) => this.existingOrgIds.has(id)).length;
      return { rows: [{ existing: String(existing) }] };
    }
    if (sql.includes(COUNT_UNRESOLVED_MEMBERS_SQL)) {
      const devIds = (params?.[1] as number[] | undefined) ?? [];
      const unresolved = devIds.filter((id) => !this.memberDevIdsInDevs.has(id)).length;
      return { rows: [{ unresolved: String(unresolved) }] };
    }
    if (sql.includes('INSERT INTO org_members')) {
      const devIds = (params?.[1] as number[] | undefined) ?? [];
      return { rows: [], rowCount: devIds.filter((id) => this.memberDevIdsInDevs.has(id)).length };
    }
    return { rows: [] };
  }
}

function fakePoolOf(client: FakePoolClient): { connect(): Promise<PoolClient> } {
  return { connect: async () => client as unknown as PoolClient };
}

describe('syncOrgs — unit (fluxo de batches e contagens)', () => {
  it('fluxo completo: orgs upsertadas, orgs->devs, membros resolvidos, contagens justas', async () => {
    const ch = new FakeClickHouse();
    ch.orgRows = [
      { org_id: 500, login: 'acme', members: [101, 102] },
      { org_id: 501, login: 'globex', members: [103] },
    ];
    const client = new FakePoolClient();
    client.existingOrgIds.add(500); // acme ja existia
    client.memberDevIdsInDevs.add(101).add(102); // 103 (globex) sem dev em devs

    const logged: string[] = [];
    const result = await syncOrgs({
      clickhouse: ch as unknown as ClickHouseClient,
      pool: fakePoolOf(client),
      batchSize: 1,
      log: (message) => logged.push(message),
    });

    expect(result).toEqual({
      lidos: 2,
      inseridos: 1,
      atualizados: 1,
      marcados: 0,
      semLogin: 0,
      unresolved: 1,
      membrosInseridos: 2,
      elapsedMs: expect.any(Number),
    });
    expect(client.sqls.filter((sql) => sql.includes('INSERT INTO pipeline_runs'))).toHaveLength(2);
    // upsert de orgs e org->devs por batch (batchSize 1 => 2 batches).
    expect(client.sqls.filter((sql) => sql === UPSERT_ORGS_SQL)).toHaveLength(2);
    expect(client.sqls.filter((sql) => sql === UPSERT_ORGS_AS_DEVS_SQL)).toHaveLength(2);
    expect(logged.some((message) => message.includes('1 membros sem dev'))).toBe(true);
  });

  it('org sem login resolvido vai para unresolved, nunca para orgs', async () => {
    const ch = new FakeClickHouse();
    ch.orgRows = [{ org_id: 500, login: '', members: [101] }];
    const client = new FakePoolClient();
    client.memberDevIdsInDevs.add(101);

    const logged: string[] = [];
    const result = await syncOrgs({
      clickhouse: ch as unknown as ClickHouseClient,
      pool: fakePoolOf(client),
      log: (message) => logged.push(message),
    });

    expect(result.lidos).toBe(0);
    expect(result.unresolved).toBe(1);
    expect(client.sqls.filter((sql) => sql === UPSERT_ORGS_SQL)).toHaveLength(0);
    expect(logged.some((message) => message.includes('sem login resolvido'))).toBe(true);
  });

  it('rejeita batchSize invalido', async () => {
    const ch = new FakeClickHouse();
    await expect(
      syncOrgs({
        clickhouse: ch as unknown as ClickHouseClient,
        pool: fakePoolOf(new FakePoolClient()),
        batchSize: 0,
      }),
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

const CH_TEST_DATABASE = 'universe_test_syncorgs';
const PG_TEST_DATABASE = 'universe_test_syncorgs_pg';
const TEST_TIMEOUT_MS = 60_000;

function memberEvent(
  id: number,
  actorId: number,
  login: string,
  orgId: number,
  orgLogin: string,
  createdAt: string,
  repoId: number,
): EventRow {
  return {
    event_id: id,
    event_type: 'MemberEvent',
    actor_id: actorId,
    actor_login: login,
    repo_id: repoId,
    repo_name: `${orgLogin}/team_repo_${repoId}`,
    org_id: orgId,
    created_at: createdAt,
    push_distinct_size: 0,
    push_size: 0,
    ref: '',
    action: '',
  };
}

describe.skipIf(!clickHouseAvailable || !postgresAvailable)('syncOrgs — integracao ClickHouse + Postgres locais', () => {
  let ch: ClickHouseClient;
  let adminPg: Pool;
  let pool: Pool;

  beforeAll(async () => {
    const adminCh = createClient(clickhouseConfigFromEnv());
    await adminCh.command({ query: 'DROP DATABASE IF EXISTS universe_test_syncorgs' });
    await adminCh.command({ query: 'CREATE DATABASE universe_test_syncorgs' });
    await adminCh.close();
    ch = createClient({ ...clickhouseConfigFromEnv(), database: CH_TEST_DATABASE });
    await ch.command({ query: await readFile(SCHEMA_SQL_PATH, 'utf8') });

    adminPg = new Pool({ ...pgConfigFromEnv(), database: 'postgres', max: 1 });
    await adminPg.query(`DROP DATABASE IF EXISTS ${PG_TEST_DATABASE} WITH (FORCE)`);
    await adminPg.query(`CREATE DATABASE ${PG_TEST_DATABASE}`);
    pool = new Pool({ ...pgConfigFromEnv(), database: PG_TEST_DATABASE, max: 4 });
    await runMigrations(pool, defaultMigrationsDir(import.meta.url));
  }, TEST_TIMEOUT_MS);

  afterAll(async () => {
    if (ch) await ch.close();
    const adminCh = createClient(clickhouseConfigFromEnv());
    await adminCh.command({ query: 'DROP DATABASE IF EXISTS universe_test_syncorgs' });
    await adminCh.close();
    if (pool) await pool.end();
    await adminPg.query(`DROP DATABASE IF EXISTS ${PG_TEST_DATABASE} WITH (FORCE)`);
    await adminPg.end();
  }, TEST_TIMEOUT_MS);

  it(
    'MemberEvents reais: orgs criadas, membros ligados, orgs em devs, membro fora de devs vira unresolved',
    async () => {
      // alice(101) e bob(102) sao devs conhecidos; carol(103) nao tem dev.
      await pool.query(
        `INSERT INTO devs (dev_id, login) VALUES (101, 'alice'), (102, 'bob')`,
      );
      await ch.insert({
        table: 'events_raw',
        values: [
          // acme (org 500): alice adicionada em 06-01, bob em 06-15 (renomeio:
          // o repo passa de 'acme_old' para 'acme' — o argMax deve achar o novo).
          memberEvent(1, 101, 'alice', 500, 'acme_old', '2026-06-01 08:00:00', 501),
          memberEvent(2, 102, 'bob', 500, 'acme', '2026-06-15 08:00:00', 502),
          // globex (org 501): carol(103) adicionada — fora de devs -> unresolved.
          memberEvent(3, 103, 'carol', 501, 'globex', '2026-07-01 08:00:00', 503),
        ],
        format: 'JSONEachRow',
      });

      const logged: string[] = [];
      const result = await syncOrgs({
        clickhouse: ch,
        pool,
        log: (message) => logged.push(message),
      });

      expect(result).toEqual({
        lidos: 2,
        inseridos: 2,
        atualizados: 0,
        marcados: 0,
        semLogin: 0,
        unresolved: 1,
        membrosInseridos: 2,
        elapsedMs: expect.any(Number),
      });

      const orgs = await pool.query('SELECT org_id::text, login FROM orgs ORDER BY org_id');
      expect(orgs.rows).toEqual([
        { org_id: '500', login: 'acme' },
        { org_id: '501', login: 'globex' },
      ]);
      const members = await pool.query(
        'SELECT org_id::text, dev_id::text FROM org_members ORDER BY org_id, dev_id',
      );
      expect(members.rows).toEqual([
        { org_id: '500', dev_id: '101' },
        { org_id: '500', dev_id: '102' },
      ]);
      // Orgs viram 'devs' (estrelas donas de planetas) com metricas 0 (nada inventado).
      const devs = await pool.query('SELECT dev_id::text, login, commits_total::text FROM devs ORDER BY dev_id');
      expect(devs.rows).toEqual([
        { dev_id: '101', login: 'alice', commits_total: '0' },
        { dev_id: '102', login: 'bob', commits_total: '0' },
        { dev_id: '500', login: 'acme', commits_total: '0' },
        { dev_id: '501', login: 'globex', commits_total: '0' },
      ]);
      // Membro sem dev logado (regra 6) e contado no pipeline_runs.
      expect(logged.some((message) => message.includes('1 membros sem dev'))).toBe(true);
      const run = await pool.query<{ status: string; unresolved: string; lidos: string }>(
        `SELECT status, unresolved::text, lidos::text FROM pipeline_runs
         WHERE stage = $1 AND target = $2`,
        [SYNC_ORGS_STAGE, SYNC_ORGS_TARGET],
      );
      expect(run.rows[0]).toMatchObject({ status: 'done', unresolved: '1', lidos: '2' });
    },
    TEST_TIMEOUT_MS,
  );

  it(
    're-execucao e idempotente: mesmos orgs/membros, contagens zeram o delta',
    async () => {
      const result = await syncOrgs({ clickhouse: ch, pool, log: () => undefined });

      expect(result.lidos).toBe(2);
      expect(result.inseridos).toBe(0);
      expect(result.atualizados).toBe(2);
      expect(result.membrosInseridos).toBe(0);
      expect(result.unresolved).toBe(1);

      const orgs = await pool.query('SELECT org_id::text, login FROM orgs ORDER BY org_id');
      expect(orgs.rows).toHaveLength(2);
      const members = await pool.query('SELECT count(*)::int AS n FROM org_members');
      expect(members.rows[0]?.n).toBe(2);
    },
    TEST_TIMEOUT_MS,
  );

  it(
    'membro que passa a existir em devs converge no proximo run',
    async () => {
      // carol (103) entra em devs (o sync de devs do GU-303 a teria criado).
      await pool.query(`INSERT INTO devs (dev_id, login) VALUES (103, 'carol')`);
      const result = await syncOrgs({ clickhouse: ch, pool, log: () => undefined });

      expect(result.unresolved).toBe(0);
      const pairs = await pool.query(
        `SELECT org_id::text, dev_id::text FROM org_members WHERE dev_id = 103`,
      );
      expect(pairs.rows).toEqual([{ org_id: '501', dev_id: '103' }]);
    },
    TEST_TIMEOUT_MS,
  );
});
