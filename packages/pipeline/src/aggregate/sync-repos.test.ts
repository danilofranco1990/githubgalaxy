// Testes do sync de repos a partir de mv_repo_stars + repo_languages (GU-304).
//
// Parte 1 — unit (client ClickHouse fake + pool fake, sem rede): parametros de
//   orbita deterministicos (aceite #2/#3: mesmo repo_id, mesma orbita; faixas
//   do SDD Secao 14); normalizacao/validacao de dominio; shape das queries do
//   stage persistente; fluxo de paginas (resolvido vs unresolved por owner
//   ausente/nome ausente; cursor avanca com pagina inteira de unresolved);
//   ciclo de scan; contagens do run.
// Parte 2 — integracao contra ClickHouse + Postgres locais (skipIf probe de
//   2s, bancos proprios): eventos reais -> MVs -> sync, com owner de pessoa,
//   owner de org (org sincronizado direto em devs, como o sync-orgs faz) e
//   owner ausente (unresolved); linguagem vinda de repo_languages; orbita
//   gravada e DETERMINISTA entre builds; pipeline_runs com contagens.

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
  COUNT_REPOS_INSERIDOS_SQL,
  INSERT_REPOS_STAGE_SQL,
  INSERT_REPOS_UNRESOLVED_SQL,
  LANGUAGES_SQL,
  OWNERS_SQL,
  REPO_NAMES_SQL,
  REPOS_PAGE_SQL,
  SYNC_REPOS_STAGE,
  SYNC_REPOS_TARGET,
  UPSERT_REPOS_SQL,
  firstPathSegment,
  fnv1a64,
  normalizeRepoRow,
  orbitHashFractions,
  orbitParams,
  syncRepos,
  type RepoStarsRowRaw,
} from './sync-repos.js';

// ---------------------------------------------------------------------------
// Parte 1 — unit (sem rede)
// ---------------------------------------------------------------------------

describe('orbita deterministica (aceites #2/#3 — SDD Secao 14)', () => {
  it('mesmo repo_id gera exatamente a mesma orbita (determinismo entre builds)', () => {
    const first = orbitParams(123_456_789);
    const second = orbitParams(123_456_789);
    expect(second).toEqual(first);
    for (let i = 0; i < 100; i += 1) {
      expect(orbitParams(i)).toEqual(orbitParams(i));
    }
  });

  it('eccentricity = 0.05 + hash normalizado * 0.15, na faixa 0.05..0.20', () => {
    for (let i = 1; i < 10_000; i += 7) {
      const { orbitEccentricity } = orbitParams(i);
      expect(orbitEccentricity).toBeGreaterThanOrEqual(0.05);
      expect(orbitEccentricity).toBeLessThanOrEqual(0.2);
    }
  });

  it('radius e speed deterministas e compatíveis com o exemplo do SDD (r=25 -> v=0.3)', () => {
    expect(1.5 / Math.sqrt(25)).toBeCloseTo(0.3);
    for (let i = 1; i < 10_000; i += 7) {
      const { orbitRadius, orbitSpeed } = orbitParams(i);
      expect(orbitRadius).toBeGreaterThanOrEqual(10);
      expect(orbitRadius).toBeLessThanOrEqual(50);
      expect(orbitSpeed).toBeCloseTo(1.5 / Math.sqrt(orbitRadius), 10);
    }
  });

  it('hash e fracao: FNV-1a estavel e decimais em [0,1)', () => {
    expect(fnv1a64('123')).toBe(fnv1a64('123'));
    expect(fnv1a64('123')).not.toBe(fnv1a64('124'));
    const { low, high } = orbitHashFractions(42);
    expect(low).toBeGreaterThanOrEqual(0);
    expect(low).toBeLessThan(1);
    expect(high).toBeGreaterThanOrEqual(0);
    expect(high).toBeLessThan(1);
  });
});

describe('normalizeRepoRow — fronteira de dominio', () => {
  const raw = (over: Partial<RepoStarsRowRaw> = {}): RepoStarsRowRaw => ({
    repo_id: 900,
    stars: 100,
    forks: 10,
    ...over,
  });

  it('linha valida com owner e linguagem vira a linha do stage com orbita', () => {
    const row = normalizeRepoRow(raw(), 'owner/repo', 7, 'TypeScript');
    expect(row).not.toHaveProperty('reason');
    const typed = row as { owner_dev_id: number; language: string | null; orbit_radius: number };
    expect(typed).toMatchObject({
      repo_id: 900,
      name: 'owner/repo',
      owner_dev_id: 7,
      language: 'TypeScript',
    });
    expect(typed.orbit_radius).toBe(orbitParams(900).orbitRadius);
  });

  it('sem nome (repo starrado sem PushEvent e fora do cache) vira unresolved sem_nome', () => {
    expect(normalizeRepoRow(raw(), null, 7, null)).toEqual({
      repo_id: 900,
      name: '',
      reason: 'sem_nome',
    });
  });

  it('owner ausente de devs vira unresolved owner_ausente, nunca owner inventado', () => {
    expect(normalizeRepoRow(raw(), 'ghost/io', null, null)).toEqual({
      repo_id: 900,
      name: 'ghost/io',
      reason: 'owner_ausente',
    });
  });

  it('valor corrompido lanca com contexto (nunca planeta gigante inventado)', () => {
    expect(() => normalizeRepoRow(raw({ repo_id: NaN }), 'o/r', 1, null)).toThrow(TypeError);
    expect(() => normalizeRepoRow(raw({ stars: -1 }), 'o/r', 1, null)).toThrow(TypeError);
    expect(() => normalizeRepoRow(raw({ forks: 'abc' }), 'o/r', 1, null)).toThrow(TypeError);
    expect(() =>
      normalizeRepoRow(raw({ stars: 2_147_483_648 }), 'o/r', 1, null),
    ).toThrow(TypeError);
  });

  it('firstPathSegment: prefixo do full_name e o login do dono', () => {
    expect(firstPathSegment('facebook/react')).toBe('facebook');
    expect(firstPathSegment('sem-barra')).toBe('sem-barra');
  });
});

describe('queries do sync de repos — shape testavel', () => {
  it('REPOS_PAGE_SQL: keyset sobre a PK de mv_repo_stars com LIMIT de pagina', () => {
    expect(REPOS_PAGE_SQL).toContain('FROM mv_repo_stars');
    expect(REPOS_PAGE_SQL).toContain('WHERE repo_id > {cursor:UInt32}');
    expect(REPOS_PAGE_SQL).toContain('ORDER BY repo_id');
    expect(REPOS_PAGE_SQL).toContain('LIMIT {pageSize:UInt32}');
  });

  it('nomes da pagina via argMaxMerge (repos renomeiam; chave = repo_id)', () => {
    expect(REPO_NAMES_SQL).toContain('FROM mv_repo_commits_monthly');
    expect(REPO_NAMES_SQL).toContain('argMaxMerge(repo_name_state) AS name');
    expect(REPO_NAMES_SQL).toContain('repo_id IN ({ids:Array(UInt32)})');
  });

  it('linguagem e owner vêm do Postgres por chave estavel (repo_id / login)', () => {
    expect(LANGUAGES_SQL).toContain('FROM repo_languages WHERE repo_id = ANY');
    expect(OWNERS_SQL).toContain('FROM devs WHERE login = ANY');
  });

  it('stage persistente escopado por scan_id, upsert unico e atomico', () => {
    expect(INSERT_REPOS_STAGE_SQL).toContain('INSERT INTO repos_sync_stage');
    expect(INSERT_REPOS_STAGE_SQL).toContain('ON CONFLICT (scan_id, repo_id) DO NOTHING');
    expect(INSERT_REPOS_UNRESOLVED_SQL).toContain('INSERT INTO repos_sync_unresolved');
    expect(UPSERT_REPOS_SQL).toContain('ON CONFLICT (repo_id) DO UPDATE');
    expect(UPSERT_REPOS_SQL).toContain('WHERE scan_id = $1');
    expect(COUNT_REPOS_INSERIDOS_SQL).toContain('WHERE s.scan_id = $1');
  });
});

/** Client ClickHouse fake: serva paginas por keyset e nomes por pagina. */
class FakeClickHouse {
  stars: Array<Record<string, string | number>> = [];
  nameByRepo: Map<number, string> = new Map();
  queries: string[] = [];

  async query(params: {
    query: string;
    query_params?: Record<string, unknown>;
    format?: string;
  }): Promise<{ json: <T>() => Promise<T> }> {
    this.queries.push(params.query);
    if (params.query.includes('FROM mv_repo_stars')) {
      const cursor = Number(params.query_params?.['cursor'] ?? 0);
      const pageSize = Number(params.query_params?.['pageSize']);
      const page = this.stars.filter((row) => Number(row.repo_id) > cursor).slice(0, pageSize);
      return { json: async <T>() => page as T };
    }
    const ids = (params.query_params?.['ids'] as number[] | undefined) ?? [];
    return {
      json: async <T>() =>
        ids
          .filter((id) => this.nameByRepo.has(id))
          .map((id) => ({ repo_id: String(id), name: this.nameByRepo.get(id) })) as T,
    };
  }
}

/** Pool/Client fake: responde por conteudo da SQL. */
class FakePoolClient {
  sqls: string[] = [];
  cursorRegistries: number[] = [];
  cursorScanIds: string[] = [];
  stageScanIds: string[] = [];
  languagesByRepo: Map<number, string | null> = new Map();
  devIdByLogin: Map<string, number> = new Map();
  countInseridos = '1';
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
  ): { rows: unknown[]; rowCount?: number } {
    this.sqls.push(sql);
    if (sql.includes('SELECT status FROM pipeline_runs')) {
      return {
        rows: this.lastRunStatus === null ? [] : [{ status: this.lastRunStatus }],
      };
    }
    if (sql.includes('FROM sync_cursors')) {
      return {
        rows:
          this.existingCursor === null
            ? []
            : [
                {
                  stage: SYNC_REPOS_STAGE,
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
    if (sql.includes('FROM repo_languages')) {
      const ids = (params?.[0] as number[] | undefined) ?? [];
      return {
        rows: ids
          .filter((id) => this.languagesByRepo.has(id))
          .map((id) => ({ repo_id: String(id), language: this.languagesByRepo.get(id) ?? null })),
      };
    }
    if (sql.includes('FROM devs WHERE login')) {
      const logins = (params?.[0] as string[] | undefined) ?? [];
      return {
        rows: logins
          .filter((login) => this.devIdByLogin.has(login))
          .map((login) => ({ dev_id: String(this.devIdByLogin.get(login)), login })),
      };
    }
    if (sql === INSERT_REPOS_STAGE_SQL) {
      this.stageScanIds.push(String(params?.[0]));
      return { rows: [] };
    }
    if (sql.includes('FROM repos_sync_stage s')) {
      return { rows: [{ n: this.countInseridos }] };
    }
    return { rows: [] };
  }
}

function fakePoolOf(client: FakePoolClient): { connect(): Promise<PoolClient> } {
  return { connect: async () => client as unknown as PoolClient };
}

describe('syncRepos — unit (fluxo de paginas, ciclo de scan e contagens)', () => {
  it('fluxo completo: resolvidos no stage, unresolved auditados, contagens justas', async () => {
    const ch = new FakeClickHouse();
    ch.stars = [
      { repo_id: '1', stars: '10', forks: '1' },
      { repo_id: '2', stars: '20', forks: '2' },
      { repo_id: '3', stars: '30', forks: '3' },
    ];
    ch.nameByRepo.set(1, 'alice/tool');
    ch.nameByRepo.set(2, 'ghost/legacy'); // owner fora de devs -> unresolved
    ch.nameByRepo.set(3, 'alice/starred'); // sem PushEvent? nao: tem nome.
    const client = new FakePoolClient();
    client.devIdByLogin.set('alice', 101);
    client.languagesByRepo.set(1, 'TypeScript');
    client.languagesByRepo.set(3, null);
    client.countInseridos = '1';

    const logged: string[] = [];
    const result = await syncRepos({
      clickhouse: ch as unknown as ClickHouseClient,
      pool: fakePoolOf(client),
      pageSize: 2,
      log: (message) => logged.push(message),
    });

    expect(result).toEqual({
      lidos: 3,
      inseridos: 1,
      atualizados: 1,
      marcados: 0,
      semLogin: 0,
      unresolved: 1,
      lastCursor: 3,
      resumedFrom: 0,
      elapsedMs: expect.any(Number),
    });
    // Cursor gravado por pagina: apos [1,2] cursor 2; apos [3] cursor 3.
    expect(client.cursorRegistries).toEqual([2, 3]);
    // Mesmo scan acumula as paginas (retomada anexa no mesmo scan).
    expect(new Set(client.cursorScanIds).size).toBe(1);
    expect(new Set(client.stageScanIds).size).toBe(1);
    // Owner ausente logado explicitamente e auditado no unresolved do scan.
    expect(logged.some((message) => message.includes('repo 2 sem resolucao'))).toBe(true);
    expect(
      client.sqls.some((sql) => sql.includes('INSERT INTO repos_sync_unresolved')),
    ).toBe(true);
    expect(client.sqls.some((sql) => sql === UPSERT_REPOS_SQL)).toBe(true);
  });

  it('pagina inteira de unresolved avanca o cursor (regressao do loop infinito)', async () => {
    const ch = new FakeClickHouse();
    ch.stars = [
      { repo_id: '10', stars: '0', forks: '0' },
      { repo_id: '11', stars: '0', forks: '0' },
    ];
    // Nenhum nome: tudo sem_nome.
    const client = new FakePoolClient();
    client.countInseridos = '0';

    const result = await syncRepos({
      clickhouse: ch as unknown as ClickHouseClient,
      pool: fakePoolOf(client),
      pageSize: 1,
    });

    expect(result.lidos).toBe(2);
    expect(result.unresolved).toBe(2);
    expect(result.lastCursor).toBe(11);
    expect(client.cursorRegistries).toEqual([10, 11]);
    expect(new Set(client.stageScanIds).size).toBe(0);
  });

  it('retoma o scan do cursor persistido (run anterior interrompido)', async () => {
    const ch = new FakeClickHouse();
    ch.stars = [{ repo_id: '5', stars: '50', forks: '5' }];
    ch.nameByRepo.set(5, 'eve/engine');
    const client = new FakePoolClient();
    client.devIdByLogin.set('eve', 104);
    client.existingCursor = '5';
    client.lastRunStatus = 'running';
    client.countInseridos = '0';

    const logged: string[] = [];
    const result = await syncRepos({
      clickhouse: ch as unknown as ClickHouseClient,
      pool: fakePoolOf(client),
      pageSize: 2,
      log: (message) => logged.push(message),
    });

    expect(result.lidos).toBe(0);
    expect(result.resumedFrom).toBe(5);
    expect(logged.some((message) => message.includes('retomando scan scan-resume do cursor 5')))
      .toBe(true);
  });

  it('run anterior done ignora o cursor persistido: scan novo do zero', async () => {
    const ch = new FakeClickHouse();
    ch.stars = [{ repo_id: '5', stars: '50', forks: '5' }];
    ch.nameByRepo.set(5, 'eve/engine');
    const client = new FakePoolClient();
    client.devIdByLogin.set('eve', 104);
    client.existingCursor = '5';
    client.lastRunStatus = 'done';
    client.countInseridos = '0';

    const result = await syncRepos({
      clickhouse: ch as unknown as ClickHouseClient,
      pool: fakePoolOf(client),
      pageSize: 2,
    });

    expect(result.lidos).toBe(1);
    expect(result.resumedFrom).toBe(0);
    expect(result.lastCursor).toBe(5);
  });

  it('rejeita pageSize invalido', async () => {
    const ch = new FakeClickHouse();
    await expect(
      syncRepos({ clickhouse: ch as unknown as ClickHouseClient, pool: fakePoolOf(new FakePoolClient()), pageSize: 0 }),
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
const MV_STARS_SQL_PATH = join(REPO_ROOT, 'infra/clickhouse/mv_repo_stars.sql');
const MV_REPO_COMMITS_SQL_PATH = join(REPO_ROOT, 'infra/clickhouse/mv_repo_commits_monthly.sql');

const CH_TEST_DATABASE = 'universe_test_syncrepos';
const PG_TEST_DATABASE = 'universe_test_syncrepos_pg';
const TEST_TIMEOUT_MS = 60_000;

function pushRow(id: number, actorId: number, login: string, createdAt: string, distinct: number, repoId: number, repoName: string): EventRow {
  return {
    event_id: id,
    event_type: 'PushEvent',
    actor_id: actorId,
    actor_login: login,
    repo_id: repoId,
    repo_name: repoName,
    org_id: null,
    created_at: createdAt,
    push_distinct_size: distinct,
    push_size: distinct,
    ref: 'refs/heads/main',
    action: '',
  };
}

function watchRow(id: number, actorId: number, login: string, createdAt: string, repoId: number, repoName: string): EventRow {
  return {
    event_id: id,
    event_type: 'WatchEvent',
    actor_id: actorId,
    actor_login: login,
    repo_id: repoId,
    repo_name: repoName,
    org_id: null,
    created_at: createdAt,
    push_distinct_size: 0,
    push_size: 0,
    ref: '',
    action: '',
  };
}

describe.skipIf(!clickHouseAvailable || !postgresAvailable)('syncRepos — integracao ClickHouse + Postgres locais', () => {
  let ch: ClickHouseClient;
  let adminPg: Pool;
  let pool: Pool;

  beforeAll(async () => {
    const adminCh = createClient(clickhouseConfigFromEnv());
    await adminCh.command({ query: 'DROP DATABASE IF EXISTS universe_test_syncrepos' });
    await adminCh.command({ query: 'CREATE DATABASE universe_test_syncrepos' });
    await adminCh.close();
    ch = createClient({ ...clickhouseConfigFromEnv(), database: CH_TEST_DATABASE });
    await ch.command({ query: await readFile(SCHEMA_SQL_PATH, 'utf8') });
    await ch.command({ query: await readFile(MV_STARS_SQL_PATH, 'utf8') });
    await ch.command({ query: await readFile(MV_REPO_COMMITS_SQL_PATH, 'utf8') });

    adminPg = new Pool({ ...pgConfigFromEnv(), database: 'postgres', max: 1 });
    await adminPg.query(`DROP DATABASE IF EXISTS ${PG_TEST_DATABASE} WITH (FORCE)`);
    await adminPg.query(`CREATE DATABASE ${PG_TEST_DATABASE}`);
    pool = new Pool({ ...pgConfigFromEnv(), database: PG_TEST_DATABASE, max: 4 });
    await runMigrations(pool, defaultMigrationsDir(import.meta.url));
  }, TEST_TIMEOUT_MS);

  afterAll(async () => {
    if (ch) await ch.close();
    const adminCh = createClient(clickhouseConfigFromEnv());
    await adminCh.command({ query: 'DROP DATABASE IF EXISTS universe_test_syncrepos' });
    await adminCh.close();
    if (pool) await pool.end();
    await adminPg.query(`DROP DATABASE IF EXISTS ${PG_TEST_DATABASE} WITH (FORCE)`);
    await adminPg.end();
  }, TEST_TIMEOUT_MS);

  it(
    'fluxo completo: owner de pessoa, owner de org (em devs pelo sync-orgs) e unresolved honesto',
    async () => {
      // Estado Postgres pre-sync: alice (dev), acme (org, sincronizado pelo
      // sync-orgs que roda antes) e repo_languages para o repo 601.
      await pool.query(
        `INSERT INTO devs (dev_id, login) VALUES (101, 'alice'), (500, 'acme')`,
      );
      await pool.query(
        `INSERT INTO repo_languages (repo_id, repo_name, language, topics, resolved_at, http_status)
         VALUES (601, 'acme/tool', 'Go', NULL, now(), 200)`,
      );
      await ch.insert({
        table: 'events_raw',
        values: [
          // 601 'acme/tool': repo de ORG — owner 500 (acme), com nome vindo da MV
          // (PushEvent) e linguagem vinda do cache.
          pushRow(1, 101, 'alice', '2026-06-01 08:00:00', 3, 601, 'acme/tool'),
          watchRow(2, 102, 'bob', '2026-06-02 08:00:00', 601, 'acme/tool'),
          // 602 'alice/kit': repo de PESSOA — owner 101, linguagem irresolvida.
          pushRow(3, 101, 'alice', '2026-06-03 08:00:00', 5, 602, 'alice/kit'),
          watchRow(4, 103, 'carol', '2026-06-04 08:00:00', 602, 'alice/kit'),
          // 603: starrado, mas SEM PushEvent e fora do cache de linguagem ->
          // sem_nome -> unresolved.
          watchRow(5, 101, 'alice', '2026-06-05 08:00:00', 603, 'alice/deprecated'),
          // 604 'ghost/legacy': com PushEvent, mas owner 'ghost' fora de devs ->
          // owner_ausente -> unresolved.
          pushRow(6, 104, 'ghost', '2026-06-06 08:00:00', 1, 604, 'ghost/legacy'),
          watchRow(7, 105, 'dani', '2026-06-07 08:00:00', 604, 'ghost/legacy'),
        ],
        format: 'JSONEachRow',
      });

      const logged: string[] = [];
      const result = await syncRepos({
        clickhouse: ch,
        pool,
        pageSize: 2,
        log: (message) => logged.push(message),
      });

      expect(result.lidos).toBe(4); // 601..604 em mv_repo_stars
      expect(result.unresolved).toBe(2); // 603 sem_nome, 604 owner_ausente
      expect(result.inseridos).toBe(2); // 601, 602

      const repos = await pool.query<{
        repo_id: string; name: string; owner_dev_id: string; language: string | null;
        stars: string; forks: string; orbit_radius: string; orbit_speed: string; orbit_eccentricity: string;
      }>('SELECT * FROM repos ORDER BY repo_id');
      expect(repos.rows).toHaveLength(2);
      const [repo601, repo602] = repos.rows;
      expect(repo601!).toMatchObject({
        repo_id: '601',
        name: 'acme/tool',
        owner_dev_id: '500',
        language: 'Go',
        stars: 1,
        forks: 0,
      });
      expect(repo602).toMatchObject({
        repo_id: '602',
        name: 'alice/kit',
        owner_dev_id: '101',
        language: null,
      });
      // Orbita: igual a funcao pura (gravada e determinista).
      const orbit601 = orbitParams(601);
      expect(Number(repo601!.orbit_radius)).toBeCloseTo(orbit601.orbitRadius, 5);
      expect(Number(repo601!.orbit_speed)).toBeCloseTo(orbit601.orbitSpeed, 5);
      expect(Number(repo601!.orbit_eccentricity)).toBeCloseTo(orbit601.orbitEccentricity, 5);

      // Unresolved auditaveis com o motivo (regra 6 — nunca descartados).
      const unresolvedRows = await pool.query<{ repo_id: string; reason: string }>(
        `SELECT repo_id::text, reason FROM repos_sync_unresolved ORDER BY repo_id`,
      );
      expect(unresolvedRows.rows).toEqual([
        { repo_id: '603', reason: 'sem_nome' },
        { repo_id: '604', reason: 'owner_ausente' },
      ]);
      expect(logged.some((message) => message.includes('repo 603 sem resolucao'))).toBe(true);
      expect(logged.some((message) => message.includes('repo 604 sem resolucao'))).toBe(true);

      const run = await pool.query<{ status: string; lidos: string; unresolved: string }>(
        `SELECT status, lidos::text, unresolved::text FROM pipeline_runs
         WHERE stage = $1 AND target = $2`,
        [SYNC_REPOS_STAGE, SYNC_REPOS_TARGET],
      );
      expect(run.rows[0]).toMatchObject({ status: 'done', lidos: '4', unresolved: '2' });
    },
    TEST_TIMEOUT_MS,
  );

  it(
    'rerun do zero: orbita identica entre builds (aceite #3 — planetas nao saltam)',
    async () => {
      const before = await pool.query<{ repo_id: string; orbit_radius: string }>(
        'SELECT repo_id::text, orbit_radius::text FROM repos ORDER BY repo_id',
      );
      await pool.query('DELETE FROM sync_cursors WHERE stage = $1', [SYNC_REPOS_STAGE]);

      const result = await syncRepos({ clickhouse: ch, pool, pageSize: 2, log: () => undefined });

      expect(result.lidos).toBe(4);
      expect(result.inseridos).toBe(0);
      expect(result.atualizados).toBe(2);
      const after = await pool.query<{ repo_id: string; orbit_radius: string }>(
        'SELECT repo_id::text, orbit_radius::text FROM repos ORDER BY repo_id',
      );
      expect(after.rows).toEqual(before.rows);
      // Repos nao somem nem duplicam entre builds.
      expect(after.rows).toHaveLength(2);
    },
    TEST_TIMEOUT_MS,
  );
});
