// Testes de integracao do checkpoint em pipeline_runs (Postgres local, GU-203).
// Espelha o padrao de migrate.test.ts: probe de 2s, banco universe_test
// criado/derrubado no beforeAll/afterAll, migrations aplicadas antes.

import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { defaultMigrationsDir, pgConfigFromEnv, runMigrations } from '../db/migrate.js';
import { getCheckpoint, upsertCheckpoint } from './checkpoint.js';

// Banco proprio para este arquivo: o vitest roda arquivos em paralelo e
// migrate.test.ts / loader.test.ts usam outros nomes de banco de teste.
const TEST_DATABASE = 'universe_test_checkpoint';
const TEST_TIMEOUT_MS = 30_000;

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

describe.skipIf(!postgresAvailable)('checkpoint em pipeline_runs', () => {
  let adminPool: Pool;
  let pool: Pool;

  beforeAll(async () => {
    adminPool = new Pool({ ...pgConfigFromEnv(), database: 'postgres', max: 1 });
    await adminPool.query('DROP DATABASE IF EXISTS universe_test_checkpoint WITH (FORCE)');
    await adminPool.query('CREATE DATABASE universe_test_checkpoint');
    pool = new Pool({ ...pgConfigFromEnv(), database: TEST_DATABASE, max: 2 });
    await runMigrations(pool, defaultMigrationsDir(import.meta.url));
  }, TEST_TIMEOUT_MS);

  afterAll(async () => {
    await pool.end();
    await adminPool.query('DROP DATABASE IF EXISTS universe_test_checkpoint WITH (FORCE)');
    await adminPool.end();
  }, TEST_TIMEOUT_MS);

  it('getCheckpoint retorna null quando o checkpoint nao existe', async () => {
    expect(await getCheckpoint(pool, 'ingest', '2015-03-01-14')).toBeNull();
  });

  it('upsert cria o checkpoint com status running e rows informados', async () => {
    await upsertCheckpoint(pool, { stage: 'ingest', target: '2015-03-01-14', status: 'running', rows: 0 });
    const row = await getCheckpoint(pool, 'ingest', '2015-03-01-14');
    expect(row).not.toBeNull();
    if (row === null) return;
    expect(row.status).toBe('running');
    expect(row.rows).toBe(0);
    expect(row.finished_at).toBeNull();
    expect(row.error).toBeNull();
    expect(row.started_at).toBeInstanceOf(Date);
  });

  it('upsert repetido preserva started_at do primeiro run e atualiza status/rows', async () => {
    await upsertCheckpoint(pool, { stage: 'ingest', target: '2015-03-01-14', status: 'running', rows: 0 });
    const first = await getCheckpoint(pool, 'ingest', '2015-03-01-14');
    if (first === null) throw new Error('checkpoint deveria existir');
    const startedBefore = first.started_at.getTime();
    await new Promise((resolve) => setTimeout(resolve, 10));

    await upsertCheckpoint(pool, { stage: 'ingest', target: '2015-03-01-14', status: 'running', rows: 500 });
    const second = await getCheckpoint(pool, 'ingest', '2015-03-01-14');
    if (second === null) throw new Error('checkpoint deveria existir');
    expect(second.started_at.getTime()).toBe(startedBefore);
    expect(second.rows).toBe(500);
    expect(second.status).toBe('running');
  });

  it('status done grava finished_at e limpa error anterior', async () => {
    await upsertCheckpoint(pool, {
      stage: 'ingest',
      target: '2015-03-01-14',
      status: 'error',
      rows: 100,
      error: 'falha simulada',
    });
    await upsertCheckpoint(pool, { stage: 'ingest', target: '2015-03-01-14', status: 'done', rows: 100 });
    const row = await getCheckpoint(pool, 'ingest', '2015-03-01-14');
    if (row === null) throw new Error('checkpoint deveria existir');
    expect(row.status).toBe('done');
    expect(row.finished_at).toBeInstanceOf(Date);
    expect(row.error).toBeNull();
  });

  it('status error grava a mensagem e finished_at', async () => {
    await upsertCheckpoint(pool, {
      stage: 'ingest',
      target: '2015-03-02-09',
      status: 'error',
      rows: 42,
      error: 'ClickHouse indisponivel',
    });
    const row = await getCheckpoint(pool, 'ingest', '2015-03-02-09');
    if (row === null) throw new Error('checkpoint deveria existir');
    expect(row.status).toBe('error');
    expect(row.rows).toBe(42);
    expect(row.error).toBe('ClickHouse indisponivel');
    expect(row.finished_at).toBeInstanceOf(Date);
  });

  it('upsert grava e le a cobertura da metrica de commits (GU-109)', async () => {
    await upsertCheckpoint(pool, {
      stage: 'ingest',
      target: '2015-03-02-10',
      status: 'done',
      rows: 50,
      pushesTotal: 40,
      pushesWithoutCount: 39,
    });
    const row = await getCheckpoint(pool, 'ingest', '2015-03-02-10');
    if (row === null) throw new Error('checkpoint deveria existir');
    expect(row.pushes_total).toBe(40);
    expect(row.pushes_without_count).toBe(39);
  });

  it('upsert sem cobertura grava default 0 nos dois campos', async () => {
    await upsertCheckpoint(pool, {
      stage: 'ingest',
      target: '2015-03-02-11',
      status: 'done',
      rows: 1,
    });
    const row = await getCheckpoint(pool, 'ingest', '2015-03-02-11');
    if (row === null) throw new Error('checkpoint deveria existir');
    expect(row.pushes_total).toBe(0);
    expect(row.pushes_without_count).toBe(0);
  });
});
