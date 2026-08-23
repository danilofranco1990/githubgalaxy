import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { defaultMigrationsDir, pgConfigFromEnv, runMigrations } from './migrate.js';

const TEST_DATABASE = 'universe_test';
const TEST_TIMEOUT_MS = 30_000;

interface ColumnShape {
  data_type: string;
  is_nullable: string;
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

const postgresAvailable = await probePostgres();

describe.skipIf(!postgresAvailable)('migrations runner against local Postgres', () => {
  let adminPool: Pool;

  beforeAll(() => {
    adminPool = new Pool({ ...pgConfigFromEnv(), database: 'postgres', max: 1 });
  });

  afterAll(async () => {
    await adminPool.query('DROP DATABASE IF EXISTS universe_test WITH (FORCE)');
    await adminPool.end();
  });

  async function recreateTestDb(): Promise<Pool> {
    await adminPool.query('DROP DATABASE IF EXISTS universe_test WITH (FORCE)');
    await adminPool.query('CREATE DATABASE universe_test');
    return new Pool({ ...pgConfigFromEnv(), database: TEST_DATABASE, max: 2 });
  }

  it(
    'applies the repo migrations twice without failing and records every file',
    async () => {
      const pool = await recreateTestDb();
      try {
        const migrationsDir = defaultMigrationsDir(import.meta.url);
        const first = await runMigrations(pool, migrationsDir);
        expect(first.applied.length).toBeGreaterThan(0);
        expect(first.applied).toContain('001_initial.sql');
        expect(first.skipped).toEqual([]);
        const second = await runMigrations(pool, migrationsDir);
        expect(second.applied).toEqual([]);
        expect(second.skipped).toEqual(first.applied);
        const recorded = await pool.query('SELECT version FROM schema_migrations ORDER BY version');
        expect(recorded.rows.map((row) => row.version)).toEqual(first.applied);
      } finally {
        await pool.end();
      }
    },
    TEST_TIMEOUT_MS,
  );

  it('creates the three tables with the acceptance contract columns and indexes', async () => {
    const pool = await recreateTestDb();
    try {
      await runMigrations(pool, defaultMigrationsDir(import.meta.url));
      const tables = ['repo_languages', 'pipeline_runs', 'tile_manifest', 'devs_sync_stage', 'devs_sync_unresolved'];
      for (const table of tables) {
        const reg = await pool.query('SELECT to_regclass($1) AS name', [table]);
        expect(reg.rows[0]?.name).toBe(table);
      }
      const columns = await pool.query(
        `SELECT table_name, column_name, data_type, is_nullable
         FROM information_schema.columns
         WHERE table_name = ANY($1)
         ORDER BY table_name, ordinal_position`,
        [tables],
      );
      const rows = columns.rows as Array<{
        table_name: string;
        column_name: string;
        data_type: string;
        is_nullable: string;
      }>;
      const byTable = new Map<string, Map<string, ColumnShape>>();
      for (const row of rows) {
        const tableMap = byTable.get(row.table_name) ?? new Map<string, ColumnShape>();
        tableMap.set(row.column_name, { data_type: row.data_type, is_nullable: row.is_nullable });
        byTable.set(row.table_name, tableMap);
      }
      expect(byTable.get('repo_languages')).toEqual(
        new Map<string, ColumnShape>([
          ['repo_id', { data_type: 'bigint', is_nullable: 'NO' }],
          ['repo_name', { data_type: 'text', is_nullable: 'NO' }],
          ['language', { data_type: 'text', is_nullable: 'YES' }],
          ['topics', { data_type: 'ARRAY', is_nullable: 'YES' }],
          ['resolved_at', { data_type: 'timestamp with time zone', is_nullable: 'NO' }],
          ['http_status', { data_type: 'smallint', is_nullable: 'NO' }],
        ]),
      );
      expect(byTable.get('pipeline_runs')).toEqual(
        new Map<string, ColumnShape>([
          ['run_id', { data_type: 'bigint', is_nullable: 'NO' }],
          ['stage', { data_type: 'text', is_nullable: 'NO' }],
          ['target', { data_type: 'text', is_nullable: 'NO' }],
          ['status', { data_type: 'text', is_nullable: 'NO' }],
          ['rows', { data_type: 'bigint', is_nullable: 'NO' }],
          ['started_at', { data_type: 'timestamp with time zone', is_nullable: 'NO' }],
          ['finished_at', { data_type: 'timestamp with time zone', is_nullable: 'YES' }],
          ['error', { data_type: 'text', is_nullable: 'YES' }],
          // GU-109 (migration 002): cobertura da metrica de commits por hora.
          ['pushes_total', { data_type: 'bigint', is_nullable: 'NO' }],
          ['pushes_without_count', { data_type: 'bigint', is_nullable: 'NO' }],
          // GU-303 (migration 006): contagens do sync ClickHouse -> Postgres.
          ['lidos', { data_type: 'bigint', is_nullable: 'NO' }],
          ['inseridos', { data_type: 'bigint', is_nullable: 'NO' }],
          ['atualizados', { data_type: 'bigint', is_nullable: 'NO' }],
          ['marcados', { data_type: 'bigint', is_nullable: 'NO' }],
          ['sem_login', { data_type: 'bigint', is_nullable: 'NO' }],
          // GU-304 (migration 007): contagem generica de nao-resolvidos.
          ['unresolved', { data_type: 'bigint', is_nullable: 'NO' }],
        ]),
      );
      // GU-304 (migration 007) estendeu o shape com unresolved, acima.
      expect(byTable.get('devs_sync_stage')).toEqual(
        new Map<string, ColumnShape>([
          ['scan_id', { data_type: 'uuid', is_nullable: 'NO' }],
          ['dev_id', { data_type: 'bigint', is_nullable: 'NO' }],
          ['login', { data_type: 'text', is_nullable: 'NO' }],
          ['commits_total', { data_type: 'bigint', is_nullable: 'NO' }],
          ['commits_12m', { data_type: 'bigint', is_nullable: 'NO' }],
          ['repos_count', { data_type: 'bigint', is_nullable: 'NO' }],
          ['stars_received', { data_type: 'bigint', is_nullable: 'NO' }],
        ]),
      );
      expect(byTable.get('devs_sync_unresolved')).toEqual(
        new Map<string, ColumnShape>([
          ['scan_id', { data_type: 'uuid', is_nullable: 'NO' }],
          ['dev_id', { data_type: 'bigint', is_nullable: 'NO' }],
        ]),
      );
      expect(byTable.get('tile_manifest')).toEqual(
        new Map<string, ColumnShape>([
          ['tile_id', { data_type: 'text', is_nullable: 'NO' }],
          ['version', { data_type: 'integer', is_nullable: 'NO' }],
          ['depth', { data_type: 'smallint', is_nullable: 'NO' }],
          ['bbox', { data_type: 'ARRAY', is_nullable: 'NO' }],
          ['star_count', { data_type: 'integer', is_nullable: 'NO' }],
          ['etag', { data_type: 'text', is_nullable: 'NO' }],
          ['s3_path', { data_type: 'text', is_nullable: 'NO' }],
        ]),
      );
      const indexes = await pool.query(
        `SELECT indexname
         FROM pg_indexes
         WHERE tablename = ANY($1)
         ORDER BY indexname`,
        [tables],
      );
      const indexNames = (indexes.rows as Array<{ indexname: string }>).map((row) => row.indexname);
      expect(indexNames).toEqual([
        'devs_sync_stage_pkey',
        'devs_sync_unresolved_pkey',
        'pipeline_runs_pkey',
        'pipeline_runs_stage_target_uidx',
        'repo_languages_pkey',
        'repo_languages_repo_name_uidx',
        'repo_languages_resolved_at_idx',
        'tile_manifest_pkey',
        'tile_manifest_s3_path_uidx',
      ]);
    } finally {
      await pool.end();
    }
  }, TEST_TIMEOUT_MS);

  it('creates sync_cursors with the GU-303 contract (cursor de retomada por stage)', async () => {
    const pool = await recreateTestDb();
    try {
      await runMigrations(pool, defaultMigrationsDir(import.meta.url));
      const reg = await pool.query("SELECT to_regclass('sync_cursors') AS name");
      expect(reg.rows[0]?.name).toBe('sync_cursors');
      const columns = await pool.query(
        `SELECT column_name, data_type, is_nullable
         FROM information_schema.columns
         WHERE table_name = 'sync_cursors'
         ORDER BY ordinal_position`,
      );
      expect(
        (columns.rows as Array<{ column_name: string; data_type: string; is_nullable: string }>).map(
          (row) => [row.column_name, row.data_type, row.is_nullable],
        ),
      ).toEqual([
        ['stage', 'text', 'NO'],
        ['cursor_value', 'bigint', 'NO'],
        ['scan_id', 'uuid', 'NO'],
        ['updated_at', 'timestamp with time zone', 'NO'],
      ]);
      const indexes = await pool.query(
        `SELECT indexname FROM pg_indexes WHERE tablename = 'sync_cursors'`,
      );
      expect((indexes.rows as Array<{ indexname: string }>).map((row) => row.indexname)).toEqual([
        'sync_cursors_pkey',
      ]);
    } finally {
      await pool.end();
    }
  }, TEST_TIMEOUT_MS);

  it('does not record a failed migration and applies it on the next run', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'gu-203-'));
    const pool = await recreateTestDb();
    try {
      await writeFile(join(dir, '001_ok.sql'), 'CREATE TABLE ok_table (id INT PRIMARY KEY)');
      await writeFile(join(dir, '002_bad.sql'), 'CREATE TABLE bad_table (id INT PRIMARY KEY');
      await expect(runMigrations(pool, dir)).rejects.toThrow('002_bad.sql');
      const recorded = await pool.query('SELECT version FROM schema_migrations ORDER BY version');
      expect(recorded.rows.map((row) => row.version)).toEqual(['001_ok.sql']);
      const missing = await pool.query("SELECT to_regclass('bad_table') AS name");
      expect(missing.rows[0]?.name).toBeNull();
      await writeFile(join(dir, '002_bad.sql'), 'CREATE TABLE bad_table (id INT PRIMARY KEY)');
      const retry = await runMigrations(pool, dir);
      expect(retry.applied).toEqual(['002_bad.sql']);
      const present = await pool.query("SELECT to_regclass('bad_table') AS name");
      expect(present.rows[0]?.name).toBe('bad_table');
    } finally {
      await pool.end();
      await rm(dir, { recursive: true, force: true });
    }
  }, TEST_TIMEOUT_MS);

  it('creates devs, repos, orgs and org_members with the acceptance contract columns and indexes', async () => {
    const pool = await recreateTestDb();
    try {
      await runMigrations(pool, defaultMigrationsDir(import.meta.url));
      const tables = ['devs', 'repos', 'orgs', 'org_members'];
      for (const table of tables) {
        const reg = await pool.query('SELECT to_regclass($1) AS name', [table]);
        expect(reg.rows[0]?.name).toBe(table);
      }
      const columns = await pool.query(
        `SELECT table_name, column_name, data_type, is_nullable
         FROM information_schema.columns
         WHERE table_name = ANY($1)
         ORDER BY table_name, ordinal_position`,
        [tables],
      );
      const rows = columns.rows as Array<{
        table_name: string;
        column_name: string;
        data_type: string;
        is_nullable: string;
      }>;
      const byTable = new Map<string, Map<string, ColumnShape>>();
      for (const row of rows) {
        const tableMap = byTable.get(row.table_name) ?? new Map<string, ColumnShape>();
        tableMap.set(row.column_name, { data_type: row.data_type, is_nullable: row.is_nullable });
        byTable.set(row.table_name, tableMap);
      }
      expect(byTable.get('devs')).toEqual(
        new Map<string, ColumnShape>([
          ['dev_id', { data_type: 'bigint', is_nullable: 'NO' }],
          ['login', { data_type: 'text', is_nullable: 'NO' }],
          ['name', { data_type: 'text', is_nullable: 'YES' }],
          ['avatar_url', { data_type: 'text', is_nullable: 'YES' }],
          ['galaxy_id', { data_type: 'text', is_nullable: 'YES' }],
          ['color_class', { data_type: 'text', is_nullable: 'YES' }],
          ['brightness_class', { data_type: 'text', is_nullable: 'YES' }],
          ['pos_x', { data_type: 'real', is_nullable: 'YES' }],
          ['pos_y', { data_type: 'real', is_nullable: 'YES' }],
          ['pos_z', { data_type: 'real', is_nullable: 'YES' }],
          ['commits_total', { data_type: 'bigint', is_nullable: 'NO' }],
          ['commits_12m', { data_type: 'bigint', is_nullable: 'NO' }],
          ['repos_count', { data_type: 'bigint', is_nullable: 'NO' }],
          ['stars_received', { data_type: 'bigint', is_nullable: 'NO' }],
          ['followers', { data_type: 'bigint', is_nullable: 'NO' }],
          ['updated_at', { data_type: 'timestamp with time zone', is_nullable: 'NO' }],
          // GU-402: percentuais de linguagem por dev (halo cromatico da zona mista).
          ['languages_percentages', { data_type: 'jsonb', is_nullable: 'YES' }],
          // GU-403: estado temporal — buraco negro, ultimo evento, presenca no universo.
          ['is_black_hole', { data_type: 'boolean', is_nullable: 'NO' }],
          ['last_event_at', { data_type: 'timestamp with time zone', is_nullable: 'YES' }],
          ['in_universe', { data_type: 'boolean', is_nullable: 'NO' }],
        ]),
      );
      expect(byTable.get('repos')).toEqual(
        new Map<string, ColumnShape>([
          ['repo_id', { data_type: 'bigint', is_nullable: 'NO' }],
          ['name', { data_type: 'text', is_nullable: 'NO' }],
          ['owner_dev_id', { data_type: 'bigint', is_nullable: 'NO' }],
          ['language', { data_type: 'text', is_nullable: 'YES' }],
          ['stars', { data_type: 'integer', is_nullable: 'NO' }],
          ['forks', { data_type: 'integer', is_nullable: 'NO' }],
          ['orbit_radius', { data_type: 'real', is_nullable: 'NO' }],
          ['orbit_speed', { data_type: 'real', is_nullable: 'NO' }],
          ['orbit_eccentricity', { data_type: 'real', is_nullable: 'NO' }],
          // GU-701 (migration 015): luas dos planetas (issues/PRs abertos).
          ['issues_open', { data_type: 'integer', is_nullable: 'NO' }],
          ['prs_open', { data_type: 'integer', is_nullable: 'NO' }],
        ]),
      );
      expect(byTable.get('orgs')).toEqual(
        new Map<string, ColumnShape>([
          ['org_id', { data_type: 'bigint', is_nullable: 'NO' }],
          ['login', { data_type: 'text', is_nullable: 'NO' }],
          ['name', { data_type: 'text', is_nullable: 'YES' }],
          ['central_dev_id', { data_type: 'bigint', is_nullable: 'YES' }],
        ]),
      );
      expect(byTable.get('org_members')).toEqual(
        new Map<string, ColumnShape>([
          ['org_id', { data_type: 'bigint', is_nullable: 'NO' }],
          ['dev_id', { data_type: 'bigint', is_nullable: 'NO' }],
        ]),
      );
      const indexes = await pool.query(
        `SELECT indexname
         FROM pg_indexes
         WHERE tablename = ANY($1)
         ORDER BY indexname`,
        [tables],
      );
      const indexNames = (indexes.rows as Array<{ indexname: string }>).map((row) => row.indexname);
      expect(indexNames).toEqual([
        'devs_galaxy_id_idx',
        'devs_in_universe_idx',
        'devs_login_uidx',
        'devs_pkey',
        'org_members_dev_id_idx',
        'org_members_pkey',
        'orgs_login_uidx',
        'orgs_pkey',
        'repos_owner_dev_id_idx',
        'repos_pkey',
      ]);
    } finally {
      await pool.end();
    }
  }, TEST_TIMEOUT_MS);

  it('creates opt_outs with the GU-404 contract (login PK, requested_at, source)', async () => {
    const pool = await recreateTestDb();
    try {
      await runMigrations(pool, defaultMigrationsDir(import.meta.url));
      const reg = await pool.query("SELECT to_regclass('opt_outs') AS name");
      expect(reg.rows[0]?.name).toBe('opt_outs');
      const columns = await pool.query(
        `SELECT column_name, data_type, is_nullable
         FROM information_schema.columns
         WHERE table_name = 'opt_outs'
         ORDER BY ordinal_position`,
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
    } finally {
      await pool.end();
    }
  }, TEST_TIMEOUT_MS);

  it('enforces the u32 domain on devs.dev_id: 4294967295 accepted, 0 and 4294967296 rejected', async () => {
    const pool = await recreateTestDb();
    try {
      await runMigrations(pool, defaultMigrationsDir(import.meta.url));
      await pool.query("INSERT INTO devs (dev_id, login) VALUES (4294967295, 'max-u32-dev')");
      const inserted = await pool.query("SELECT login FROM devs WHERE dev_id = 4294967295");
      expect(inserted.rows[0]?.login).toBe('max-u32-dev');
      await expect(
        pool.query("INSERT INTO devs (dev_id, login) VALUES (0, 'zero-dev')"),
      ).rejects.toThrow(/devs_dev_id_u32_check/);
      await expect(
        pool.query("INSERT INTO devs (dev_id, login) VALUES (4294967296, 'over-u32-dev')"),
      ).rejects.toThrow(/devs_dev_id_u32_check/);
      const count = await pool.query('SELECT count(*)::int AS n FROM devs');
      expect(count.rows[0]?.n).toBe(1);
    } finally {
      await pool.end();
    }
  }, TEST_TIMEOUT_MS);

  it('enforces the foreign keys of repos and org_members', async () => {
    const pool = await recreateTestDb();
    try {
      await runMigrations(pool, defaultMigrationsDir(import.meta.url));
      // Repo com owner inexistente e rejeitado (FK repos.owner_dev_id -> devs).
      // Assert no NOME da constraint, nao na mensagem: lc_messages localiza o
      // texto do erro (pt_BR no Postgres nativo do Windows, en no docker) — o
      // identificador nunca e localizado (medido no run -r sem PGPORT).
      await expect(
        pool.query(
          "INSERT INTO repos (repo_id, name, owner_dev_id, orbit_radius, orbit_speed, orbit_eccentricity) VALUES (1, 'ghost/repo', 999999999, 10.0, 1.0, 0.05)",
        ),
      ).rejects.toThrow(/repos_owner_dev_id_fkey/);
      // Membro com org inexistente e rejeitado (FK org_members.org_id -> orgs).
      await expect(
        pool.query("INSERT INTO org_members (org_id, dev_id) VALUES (999, 1)"),
      ).rejects.toThrow(/org_members_org_id_fkey/);
      // Membro com dev inexistente e rejeitado (FK org_members.dev_id -> devs).
      // O org 1 precisa existir: com org E dev invalidos o Postgres dispara a
      // FK de org primeiro (ordem de checagem, nao determinada pelo INSERT).
      await pool.query("INSERT INTO orgs (org_id, login) VALUES (1, 'org-one')");
      await expect(
        pool.query("INSERT INTO org_members (org_id, dev_id) VALUES (1, 888)"),
      ).rejects.toThrow(/org_members_dev_id_fkey/);
      // Caminho feliz: dev existente, repo do dev, org e membro.
      await pool.query("INSERT INTO devs (dev_id, login) VALUES (2, 'dev-two')");
      await pool.query("INSERT INTO orgs (org_id, login) VALUES (5, 'acme')");
      await pool.query(
        "INSERT INTO repos (repo_id, name, owner_dev_id, orbit_radius, orbit_speed, orbit_eccentricity) VALUES (10, 'dev-two/tool', 2, 4.0, 0.5, 0.1)",
      );
      await pool.query("INSERT INTO org_members (org_id, dev_id) VALUES (5, 2)");
      const repo = await pool.query("SELECT owner_dev_id FROM repos WHERE repo_id = 10");
      // BIGINT chega como string pelo driver pg (int8 parser) — valor e o mesmo 2.
      expect(repo.rows[0]?.owner_dev_id).toBe('2');
      const member = await pool.query('SELECT 1 FROM org_members WHERE org_id = 5 AND dev_id = 2');
      expect(member.rowCount).toBe(1);
    } finally {
      await pool.end();
    }
  }, TEST_TIMEOUT_MS);
});
