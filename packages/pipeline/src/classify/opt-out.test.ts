// Testes da lista de opt-out — GU-404 (L4-06).
//
// Parte 1 — unit (sem rede): formas das SQLs (resolucao case-insensitive por
//   lower(login), ordem FK-safe dos DELETEs — repos -> org_members -> central
//   de orgs -> org -> dev), normalizacao de logins e report.
// Parte 2 — fluxo com fakes: aplica a lista inteira (devs, repos, orgs,
//   vinculos), idempotencia do segundo run, lista vazia, logins sem linha
//   (ja excluidos / nunca sincronizados) contados e logados, ordem dos queries.
// Parte 3 — integracao real no Postgres (skipIf indisponivel): seed de devs,
//   repos, orgs, org_members + opt_outs -> applyOptOut -> ausencia em TODAS as
//   tabelas (devs, repos, org_members, orgs.central_dev_id) e re-inclusao
//   (remover da lista — sem delecao; voltar a adicionar — exclui de novo).
// Parte 4 — CLI com deps injetaveis.

import type { Pool, PoolClient } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runApplyOptOut } from '../cli.js';
import { defaultMigrationsDir, pgConfigFromEnv, runMigrations } from '../db/migrate.js';
import {
  APPLY_OPT_OUT_STAGE,
  APPLY_OPT_OUT_TARGET,
  DELETE_DEVS_SQL,
  DELETE_ORG_MEMBERS_SQL,
  DELETE_ORGS_SQL,
  DELETE_REPOS_SQL,
  DETACH_ORG_CENTRAL_SQL,
  INSERT_RUN_DONE_SQL,
  INSERT_RUN_RUNNING_SQL,
  LIST_OPT_OUTS_SQL,
  RESOLVE_DEVS_SQL,
  RESOLVE_ORGS_SQL,
  applyOptOut,
  formatOptOutReport,
} from './opt-out.js';

// ---------------------------------------------------------------------------
// Parte 1 — SQLs e fronteiras (unit, sem rede)
// ---------------------------------------------------------------------------

describe('opt-out — formas das SQLs (resolucao e ordem FK-safe)', () => {
  it('LIST_OPT_OUTS_SQL: lista completa de opt_outs, sem limite algum', () => {
    expect(LIST_OPT_OUTS_SQL).toContain('SELECT login FROM opt_outs');
    expect(LIST_OPT_OUTS_SQL).not.toContain('LIMIT');
    expect(LIST_OPT_OUTS_SQL).not.toContain('TOP');
  });

  it('resolucao por lower(login) dos dois lados — capitalizacao nunca perde match', () => {
    expect(RESOLVE_DEVS_SQL).toContain('lower(login) = ANY($1::text[])');
    expect(RESOLVE_DEVS_SQL).toContain('FROM devs');
    expect(RESOLVE_ORGS_SQL).toContain('lower(login) = ANY($1::text[])');
    expect(RESOLVE_ORGS_SQL).toContain('FROM orgs');
  });

  it('ordem FK-safe dos DELETEs: repos -> org_members -> central -> org -> dev', () => {
    // 1. planetas do dev primeiro (FK repos.owner_dev_id -> devs, NO ACTION)
    expect(DELETE_REPOS_SQL.startsWith('DELETE FROM repos')).toBe(true);
    expect(DELETE_REPOS_SQL).toContain('owner_dev_id = ANY($1::bigint[])');
    // 2. vinculos antes de org/dev (FK org_members.dev_id/org_id)
    expect(DELETE_ORG_MEMBERS_SQL.startsWith('DELETE FROM org_members')).toBe(true);
    expect(DELETE_ORG_MEMBERS_SQL).toContain('dev_id = ANY($1::bigint[])');
    expect(DELETE_ORG_MEMBERS_SQL).toContain('org_id = ANY($2::bigint[])');
    // 3. central desligado por UPDATE (coluna nullable, FK NO ACTION)
    expect(DETACH_ORG_CENTRAL_SQL.startsWith('UPDATE orgs')).toBe(true);
    expect(DETACH_ORG_CENTRAL_SQL).toContain('central_dev_id = NULL');
    expect(DETACH_ORG_CENTRAL_SQL).toContain('central_dev_id = ANY($1::bigint[])');
    // 4. org depois dos vinculos (FK org_members.org_id)
    expect(DELETE_ORGS_SQL.startsWith('DELETE FROM orgs')).toBe(true);
    // 5. dev por ultimo — tudo que o referencia ja saiu
    expect(DELETE_DEVS_SQL.startsWith('DELETE FROM devs')).toBe(true);
  });

  it('registro do run reusa o contrato do GU-401 (mesmas constantes do stars.ts)', () => {
    expect(INSERT_RUN_RUNNING_SQL).toContain('INSERT INTO pipeline_runs');
    expect(INSERT_RUN_DONE_SQL).toContain("status = 'done'");
    expect(APPLY_OPT_OUT_STAGE).toBe('apply-opt-out');
    expect(APPLY_OPT_OUT_TARGET).toBe('devs');
  });
});

describe('opt-out — normalizacao de logins', () => {
  it('trim + lowercase: pedido com espacos/caixa alta resolve o mesmo dev', async () => {
    let resolveParams: unknown[] = [];
    const fake = {
      release(): void {},
      async query(sql: string, params?: unknown[]) {
        if (sql === LIST_OPT_OUTS_SQL) {
          return { rows: [{ login: '  GitHubUser  ' }, { login: 'TORVALDS' }] };
        }
        if (sql === RESOLVE_DEVS_SQL || sql === RESOLVE_ORGS_SQL) {
          resolveParams = params ?? [];
          return { rows: [] };
        }
        return { rows: [] };
      },
    };
    await applyOptOut({ pool: { connect: async () => fake as unknown as PoolClient } });
    expect(resolveParams[0]).toEqual(['githubuser', 'torvalds']);
  });

  it('logins unicos apos normalizacao: "Torvalds" e "torvalds" viram so um match', async () => {
    let resolveParams: unknown[] = [];
    const fake = {
      release(): void {},
      async query(sql: string, params?: unknown[]) {
        if (sql === LIST_OPT_OUTS_SQL) {
          return { rows: [{ login: 'Torvalds' }, { login: 'torvalds' }] };
        }
        if (sql === RESOLVE_DEVS_SQL || sql === RESOLVE_ORGS_SQL) {
          resolveParams = params ?? [];
          return { rows: [] };
        }
        return { rows: [] };
      },
    };
    await applyOptOut({ pool: { connect: async () => fake as unknown as PoolClient } });
    expect(resolveParams[0]).toEqual(['torvalds']);
  });
});

// ---------------------------------------------------------------------------
// Parte 2 — fluxo com fakes (single-writer como o pipeline)
// ---------------------------------------------------------------------------

interface FakeRow {
  login?: string;
  dev_id?: string;
  org_id?: string;
}

class FakePoolClient {
  sqls: string[] = [];
  paramsBySql = new Map<string, unknown[]>();
  listRows: FakeRow[] = [];
  devRows: FakeRow[] = [];
  orgRows: FakeRow[] = [];
  rowCounts = new Map<string, number>();
  released = 0;

  release(): void {
    this.released += 1;
  }

  async end(): Promise<void> {
    this.sqls.push('end');
  }

  connect(): Promise<FakePoolClient> {
    return Promise.resolve(this);
  }

  async query(sql: string, params?: unknown[]) {
    this.sqls.push(sql.trim());
    if (params !== undefined) this.paramsBySql.set(sql, params);
    if (sql === LIST_OPT_OUTS_SQL) return { rows: this.listRows };
    if (sql === RESOLVE_DEVS_SQL) return { rows: this.devRows };
    if (sql === RESOLVE_ORGS_SQL) return { rows: this.orgRows };
    const count = this.rowCounts.get(sql);
    return { rowCount: count ?? 0, rows: [] };
  }
}

function deps(pg: FakePoolClient, log: (m: string) => void = () => {}) {
  return {
    pool: { connect: async () => pg as unknown as PoolClient },
    log,
  };
}

describe('applyOptOut — fluxo com fakes', () => {
  it('lista vazia: nada excluido, run registrado e logado (nao e erro)', async () => {
    const pg = new FakePoolClient();
    const logged: string[] = [];
    const result = await applyOptOut(deps(pg, (m) => logged.push(m)));

    expect(result).toMatchObject({
      optOutLogins: 0,
      matchedLogins: 0,
      deletedDevs: 0,
      deletedOrgs: 0,
      deletedRepos: 0,
      deletedMemberships: 0,
      detachedCentrals: 0,
      unmatchedLogins: 0,
    });
    expect(logged.some((m) => m.includes('opt_outs vazio'))).toBe(true);
    expect(pg.sqls.filter((s) => s.startsWith('DELETE')).length).toBe(0);
    expect(pg.sqls.filter((s) => s.startsWith('INSERT INTO pipeline_runs')).length).toBe(2);
    expect(pg.released).toBe(1);
  });

  it('aplica a lista inteira: devs, orgs, repos, vinculos e central na ordem FK-safe', async () => {
    const pg = new FakePoolClient();
    pg.listRows = [
      { login: 'alice' },
      { login: 'acme-corp' },
      { login: 'ghost' },
    ];
    pg.devRows = [
      { dev_id: '101', login: 'alice' },
      { dev_id: '202', login: 'acme-corp' },
    ];
    pg.orgRows = [{ org_id: '50', login: 'acme-corp' }];
    pg.rowCounts.set(DELETE_REPOS_SQL, 3);
    pg.rowCounts.set(DELETE_ORG_MEMBERS_SQL, 2);
    pg.rowCounts.set(DETACH_ORG_CENTRAL_SQL, 1);
    pg.rowCounts.set(DELETE_ORGS_SQL, 1);
    pg.rowCounts.set(DELETE_DEVS_SQL, 2);

    const result = await applyOptOut(deps(pg));

    expect(result).toMatchObject({
      optOutLogins: 3,
      matchedLogins: 2,
      unmatchedLogins: 1,
      deletedDevs: 2,
      deletedOrgs: 1,
      deletedRepos: 3,
      deletedMemberships: 2,
      detachedCentrals: 1,
    });
    // Ordem estrita: repos -> memberships -> orgs -> devs; UPDATE do central entre.
    const allSql = pg.sqls.filter((s) => s.startsWith('DELETE') || s.startsWith('UPDATE'));
    expect(allSql).toEqual([
      DELETE_REPOS_SQL,
      DELETE_ORG_MEMBERS_SQL,
      DETACH_ORG_CENTRAL_SQL,
      DELETE_ORGS_SQL,
      DELETE_DEVS_SQL,
    ]);
    // Parametros: repos/centrals/devs recebem dev_ids numericos [101, 202];
    // os vinculos recebem (dev_ids, org_ids).
    expect(pg.paramsBySql.get(DELETE_REPOS_SQL)).toEqual([[101, 202]]);
    expect(pg.paramsBySql.get(DETACH_ORG_CENTRAL_SQL)).toEqual([[101, 202]]);
    expect(pg.paramsBySql.get(DELETE_DEVS_SQL)).toEqual([[101, 202]]);
    expect(pg.paramsBySql.get(DELETE_ORG_MEMBERS_SQL)).toEqual([[101, 202], [50]]);
    expect(pg.paramsBySql.get(DELETE_ORGS_SQL)).toEqual([[50]]);
  });

  it('login sem linha em devs/orgs (ghost): contado em unmatched e logado (regra 6)', async () => {
    const pg = new FakePoolClient();
    pg.listRows = [{ login: 'alice' }, { login: 'ghost' }];
    pg.devRows = [{ dev_id: '101', login: 'alice' }];
    pg.rowCounts.set(DELETE_REPOS_SQL, 0);
    pg.rowCounts.set(DELETE_ORG_MEMBERS_SQL, 0);
    pg.rowCounts.set(DETACH_ORG_CENTRAL_SQL, 0);
    pg.rowCounts.set(DELETE_DEVS_SQL, 1);
    const logged: string[] = [];
    const result = await applyOptOut(deps(pg, (m) => logged.push(m)));

    expect(result.unmatchedLogins).toBe(1);
    expect(result.deletedDevs).toBe(1);
    expect(logged.some((m) => m.includes('ghost'))).toBe(true);
    expect(logged.some((m) => m.includes('nunca sincronizado'))).toBe(true);
  });

  it('idempotencia: run anterior ja excluiu — logins viram unmatched, zero DELETE', async () => {
    const pg = new FakePoolClient();
    // alice foi excluida num run anterior: a lista continua com o pedido,
    // mas nao ha linha em devs/orgs.
    pg.listRows = [{ login: 'alice' }];
    const result = await applyOptOut(deps(pg));

    expect(result.unmatchedLogins).toBe(1);
    expect(result.matchedLogins).toBe(0);
    expect(result.deletedDevs).toBe(0);
    expect(pg.sqls.filter((s) => s.startsWith('DELETE')).length).toBe(0);
  });

  it('formatOptOutReport traz todas as contagens (regra 6)', () => {
    const report = formatOptOutReport({
      optOutLogins: 3,
      matchedLogins: 2,
      unmatchedLogins: 1,
      deletedDevs: 2,
      deletedOrgs: 1,
      deletedRepos: 3,
      deletedMemberships: 2,
      detachedCentrals: 1,
      elapsedMs: 12,
    });
    expect(report).toContain('apply-opt-out ok (12ms)');
    expect(report).toContain('3 logins (2 resolvidos)');
    expect(report).toContain('2 devs, 1 orgs, 3 repos, 2 vinculos; 1 centrais');
    expect(report).toContain('1 logins sem linha em devs/orgs');
    expect(report).toContain('re-inclusao: remover o login de opt_outs');
  });
});

// ---------------------------------------------------------------------------
// Parte 3 — integracao real no Postgres (skip se indisponivel)
// ---------------------------------------------------------------------------

import { Pool as PgPool } from 'pg';

async function probePostgres(): Promise<boolean> {
  const probe = new PgPool({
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

const postgresAvailable = await probePostgres();
const PG_TEST_DATABASE = 'universe_test_opt_out';
const TEST_TIMEOUT_MS = 60_000;

describe.skipIf(!postgresAvailable)('applyOptOut — integracao real no Postgres', () => {
  let adminPg: PgPool;
  let pool: PgPool;

  beforeAll(async () => {
    adminPg = new PgPool({ ...pgConfigFromEnv(), database: 'postgres', max: 1 });
    await adminPg.query(`DROP DATABASE IF EXISTS ${PG_TEST_DATABASE} WITH (FORCE)`);
    await adminPg.query(`CREATE DATABASE ${PG_TEST_DATABASE}`);
    pool = new PgPool({ ...pgConfigFromEnv(), database: PG_TEST_DATABASE, max: 4 });
    await runMigrations(pool, defaultMigrationsDir(import.meta.url));

    // Seed: 3 devs (alice com repos + central de org; carol com repo), 1 org,
    // vinculos de membros e 1 dev intacto.
    await pool.query(
      `INSERT INTO devs (dev_id, login, commits_total, commits_12m, repos_count, stars_received)
       VALUES (1, 'alice', 1000, 100, 1, 5),
              (2, 'bob', 2000, 200, 0, 1),
              (3, 'carol', 3000, 300, 1, 2)`,
    );
    await pool.query(
      `INSERT INTO repos (repo_id, name, owner_dev_id, language, stars, forks, orbit_radius, orbit_speed, orbit_eccentricity)
       VALUES (10, 'alice/tool', 1, 'TypeScript', 5, 1, 10, 1, 0.1),
              (11, 'alice/lib', 1, 'TypeScript', 3, 0, 12, 1, 0.2),
              (12, 'carol/app', 3, 'Rust', 9, 2, 15, 1, 0.3)`,
    );
    await pool.query(
      `INSERT INTO orgs (org_id, login, name, central_dev_id)
       VALUES (20, 'acme-corp', 'Acme', 1)`,
    );
    await pool.query(
      `INSERT INTO org_members (org_id, dev_id) VALUES (20, 1), (20, 2), (20, 3)`,
    );
  }, TEST_TIMEOUT_MS);

  afterAll(async () => {
    if (pool) await pool.end();
    await adminPg.query(`DROP DATABASE IF EXISTS ${PG_TEST_DATABASE} WITH (FORCE)`);
    await adminPg.end();
  }, TEST_TIMEOUT_MS);

  it(
    'aceite #5: alice em opt_outs sai de devs, repos, org_members e central — carol intacta',
    async () => {
      await pool.query(
        `INSERT INTO opt_outs (login, requested_at, source)
         VALUES ('alice', now(), 'issue #1')`,
      );

      const result = await applyOptOut({ pool });

      expect(result).toMatchObject({
        optOutLogins: 1,
        matchedLogins: 1,
        deletedDevs: 1,
        deletedRepos: 2,
        deletedMemberships: 1,
        deletedOrgs: 0,
        detachedCentrals: 1,
        unmatchedLogins: 0,
      });
      // Ausencia completa no Postgres.
      const alice = await pool.query('SELECT dev_id FROM devs WHERE login = $1', ['alice']);
      expect(alice.rowCount).toBe(0);
      const aliceRepos = await pool.query('SELECT repo_id FROM repos WHERE owner_dev_id = 1');
      expect(aliceRepos.rowCount).toBe(0);
      const aliceMember = await pool.query('SELECT dev_id FROM org_members WHERE dev_id = 1');
      expect(aliceMember.rowCount).toBe(0);
      // central da org apontava para alice e foi desligado; org sobrevive.
      const central = await pool.query('SELECT central_dev_id FROM orgs WHERE org_id = 20');
      expect(central.rows[0]?.central_dev_id).toBeNull();
      const org = await pool.query('SELECT login FROM orgs WHERE org_id = 20');
      expect(org.rows[0]?.login).toBe('acme-corp');
      // carol (intacta) permanece com tudo.
      const carol = await pool.query('SELECT dev_id FROM devs WHERE login = $1', ['carol']);
      expect(carol.rowCount).toBe(1);
      const carolRepos = await pool.query(
        "SELECT repo_id::text AS id FROM repos WHERE owner_dev_id = 3",
      );
      expect(carolRepos.rows.map((r) => r.id)).toEqual(['12']);
      // Registro do run com rows = devs excluidos.
      const run = await pool.query(
        'SELECT status, rows::text AS rows FROM pipeline_runs WHERE stage = $1',
        [APPLY_OPT_OUT_STAGE],
      );
      expect(run.rows[0]).toMatchObject({ status: 'done', rows: '1' });
    },
    TEST_TIMEOUT_MS,
  );

  it(
    'aceite #6 (re-inclusao): fora da lista fica; de volta na lista, exclui de novo',
    async () => {
      // Re-inclusao por sync simulado: o dev volta a existir em devs (o
      // sync-devs GU-303 rele o ClickHouse inteiro) SEM linha em opt_outs.
      await pool.query('DELETE FROM opt_outs WHERE login = $1', ['alice']);
      await pool.query(
        `INSERT INTO devs (dev_id, login, commits_total, commits_12m, repos_count, stars_received)
         VALUES (4, 'alice', 1000, 100, 1, 5)`,
      );
      const preserved = await applyOptOut({ pool });
      expect(preserved.deletedDevs).toBe(0);
      const alice = await pool.query('SELECT dev_id::text AS id FROM devs WHERE login = $1', ['alice']);
      expect(alice.rows.map((r) => r.id)).toEqual(['4']);
      // Novamente sob a lista, o run exclui (mecanismo honesto, idempotente).
      await pool.query(
        `INSERT INTO opt_outs (login, requested_at, source) VALUES ('alice', now(), 'teste')`,
      );
      const revoked = await applyOptOut({ pool });
      expect(revoked.deletedDevs).toBe(1);
      const gone = await pool.query('SELECT dev_id FROM devs WHERE login = $1', ['alice']);
      expect(gone.rowCount).toBe(0);
    },
    TEST_TIMEOUT_MS,
  );

  it(
    'aceite #1: migration 011 cria opt_outs com contrato (login PK, requested_at, source)',
    async () => {
      const columns = await pool.query(
        `SELECT column_name, data_type, is_nullable
         FROM information_schema.columns
         WHERE table_name = 'opt_outs' ORDER BY ordinal_position`,
      );
      expect(
        (columns.rows as Array<{ column_name: string; data_type: string; is_nullable: string }>).map(
          (row) => [row.column_name, row.data_type, row.is_nullable],
        ),
      ).toEqual([
        ['login', 'text', 'NO'],
        ['requested_at', 'timestamp with time zone', 'NO'],
        ['source', 'text', 'NO'],
      ]);
      const pk = await pool.query(
        `SELECT a.attname
         FROM pg_index i
         JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = ANY(i.indkey)
         WHERE i.indrelid = 'opt_outs'::regclass AND i.indisprimary
         ORDER BY a.attnum`,
      );
      expect(pk.rows.map((r) => (r as { attname: string }).attname)).toEqual(['login']);
    },
    TEST_TIMEOUT_MS,
  );
});

// ---------------------------------------------------------------------------
// Parte 4 — CLI com deps injetaveis
// ---------------------------------------------------------------------------

describe('CLI apply-opt-out — run com deps injetaveis', () => {
  it('roda o fluxo e imprime o relatorio; sucesso nao toca exitCode', async () => {
    const pg = new FakePoolClient();
    pg.listRows = [{ login: 'alice' }];
    pg.devRows = [{ dev_id: '101', login: 'alice' }];
    pg.rowCounts.set(DELETE_DEVS_SQL, 1);
    const out: string[] = [];
    let exitCode: number | undefined;

    await runApplyOptOut([], {
      pool: pg as unknown as Pool,
      log: () => undefined,
      out: (m) => out.push(m),
      setExitCode: (code) => {
        exitCode = code;
      },
    });

    expect(out.join('\n')).toContain('apply-opt-out ok');
    expect(exitCode).toBeUndefined();
    expect(pg.sqls.at(-1)).toBe('end'); // pool fechado no finally
  });

  it('falha do fluxo vira exit code 1 com a mensagem logada (nunca sai em silencio)', async () => {
    const logged: string[] = [];
    let exitCode: number | undefined;
    const broken = {
      release(): void {},
      async query(): Promise<never> {
        throw new Error('connection refused');
      },
    };

    await runApplyOptOut([], {
      pool: {
        connect: async () => broken as unknown as PoolClient,
        end: async () => undefined,
      } as unknown as Pool,
      log: (m) => logged.push(m),
      out: () => undefined,
      setExitCode: (code) => {
        exitCode = code;
      },
    });

    expect(exitCode).toBe(1);
    expect(logged.some((m) => m.includes('falha ao aplicar opt-out: '))).toBe(true);
    expect(logged.some((m) => m.includes('connection refused'))).toBe(true);
  });
});