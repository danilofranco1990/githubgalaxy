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
      const tables = ['repo_languages', 'pipeline_runs', 'tile_manifest'];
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
});
