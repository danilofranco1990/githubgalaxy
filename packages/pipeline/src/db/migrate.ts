import { readdir, readFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Pool, type PoolConfig } from 'pg';

export interface MigrationFile {
  name: string;
  sql: string;
}

export interface MigrateResult {
  applied: string[];
  skipped: string[];
}

export function defaultMigrationsDir(importMetaUrl: string): string {
  const dir = dirname(fileURLToPath(importMetaUrl));
  return resolve(dir, '../../../../infra/postgres/migrations');
}

export function pgConfigFromEnv(): PoolConfig {
  const rawPort = process.env.PGPORT ?? '5432';
  const port = Number(rawPort);
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    throw new RangeError(`PGPORT invalido: ${rawPort}`);
  }
  return {
    host: process.env.PGHOST ?? 'localhost',
    port,
    user: process.env.PGUSER ?? 'postgres',
    password: process.env.PGPASSWORD ?? 'postgres',
    database: process.env.PGDATABASE ?? 'universe',
  };
}

export async function listMigrations(migrationsDir: string): Promise<MigrationFile[]> {
  const entries = await readdir(migrationsDir, { withFileTypes: true });
  const names = entries
    .filter((entry) => entry.isFile() && entry.name.endsWith('.sql'))
    .map((entry) => entry.name)
    .sort();
  const migrations: MigrationFile[] = [];
  for (const name of names) {
    const sql = await readFile(join(migrationsDir, name), 'utf8');
    migrations.push({ name, sql });
  }
  return migrations;
}

export async function runMigrations(pool: Pool, migrationsDir: string): Promise<MigrateResult> {
  await pool.query(
    `CREATE TABLE IF NOT EXISTS schema_migrations (
      version TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )`,
  );
  const migrations = await listMigrations(migrationsDir);
  const applied: string[] = [];
  const skipped: string[] = [];
  for (const migration of migrations) {
    const found = await pool.query('SELECT 1 FROM schema_migrations WHERE version = $1', [migration.name]);
    if ((found.rowCount ?? 0) > 0) {
      skipped.push(migration.name);
      continue;
    }
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(migration.sql);
      await client.query('INSERT INTO schema_migrations (version, name) VALUES ($1, $2)', [
        migration.name,
        migration.name,
      ]);
      await client.query('COMMIT');
      applied.push(migration.name);
    } catch (error) {
      await client.query('ROLLBACK');
      throw new Error(`migration ${migration.name} failed`, { cause: error });
    } finally {
      client.release();
    }
  }
  return { applied, skipped };
}

async function main(): Promise<void> {
  const pool = new Pool({ ...pgConfigFromEnv(), max: 2 });
  try {
    const result = await runMigrations(pool, defaultMigrationsDir(import.meta.url));
    for (const name of result.applied) {
      console.log(`applied ${name}`);
    }
    for (const name of result.skipped) {
      console.log(`skipped ${name}`);
    }
    console.log(`schema_migrations: ${result.applied.length} applied, ${result.skipped.length} skipped`);
  } catch (error) {
    const detail =
      error instanceof Error && error.cause instanceof Error ? `: ${error.cause.message}` : '';
    console.error(`${error instanceof Error ? error.message : String(error)}${detail}`);
    process.exitCode = 1;
  } finally {
    await pool.end();
  }
}

if (resolve(process.argv[1] ?? '') === fileURLToPath(import.meta.url)) {
  void main();
}
