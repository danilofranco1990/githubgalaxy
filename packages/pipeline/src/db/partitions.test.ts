// Testes da migration de particao mensal (GU-302): dev_metrics_monthly.
//
// Criterios de aceite:
//   #1  tabela particionada por RANGE (month)
//   #2  colunas dev_id, month DATE, commits INT; PK (dev_id, month)
//   #3  provisao de 13 particoes (mes corrente + 12 anteriores)
//   #4  rotacao por DROP PARTITION alem de 12 meses (nunca DELETE)
//   #5  duplicacao deliberada do ClickHouse (point lookup OLTP — ADR-divisao)
//   #6  apos rotacao sobram 13 particoes e a mais antiga foi descartada
//
// RESOLUCAO DO OWNER: o acceptance original dizia "sobram 12" na linha 6,
// contradizendo a linha 3 ("13 meses: 12 rolantes + corrente"). O owner manteve
// 13 — coerente com o ADR (registrado na evidencia da GU-302).
//
// Persistencia: Postgres REAL em banco descartavel PROPRIO
// (universe_test_partitions — NUNCA o mesmo nome do migrate.test.ts ou de
// outro arquivo: dois arquivos DROP/CREATE do mesmo banco em paralelo colidem
// no pg_database_datname_index).
//
// DESVIO DE PADRAO (registrado, a pedido do owner sobre paralelismo): ao
// contrario do migrate.test.ts (recreateTestDb por teste), este arquivo cria o
// banco UMA vez no beforeAll e roda as migrations UMA vez; os testes isolam
// estado de ROW com TRUNCATE (barato, sem DDL). Motivo: com 4 suites de banco
// rodando em paralelo no mesmo servidor Postgres, DROP+CREATE+migrations por
// teste satura o catalogo (pg_database/pg_class) e estoura timeouts — medido
// na GU-302: suites de DB alheias passando de 30s para timeout com este arquivo
// recriando banco 4x por suite. Desvantagem aceita: os testes sao SEQUENCIAIS
// na ordem de declaracao (default do vitest sem test.concurrent) — o teste de
// provisao (#3) roda antes dos de rotacao, que terminam restaurando o estado
// de 13 particoes. Depender de ordem de declaracao e o mesmo contrato de
// qualquer suite que usa beforeEach/afterAll; documentar e suficiente.
//
// O mes corrente e sempre lido DO BANCO (CURRENT_DATE) para nao haver corrida
// de teste com a virada do mes.

import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { defaultMigrationsDir, pgConfigFromEnv, runMigrations } from './migrate.js';

const TEST_DATABASE = 'universe_test_partitions';
const TEST_TIMEOUT_MS = 30_000;

interface MonthRef {
  year: number;
  month: number;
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

describe.skipIf(!postgresAvailable)('dev_metrics_monthly partitioning against local Postgres', () => {
  let adminPool: Pool;
  let pool: Pool;
  let migrationsRun = false;

  beforeAll(async () => {
    adminPool = new Pool({ ...pgConfigFromEnv(), database: 'postgres', max: 1 });
    await adminPool.query(`DROP DATABASE IF EXISTS ${TEST_DATABASE} WITH (FORCE)`);
    await adminPool.query(`CREATE DATABASE ${TEST_DATABASE}`);
    pool = new Pool({ ...pgConfigFromEnv(), database: TEST_DATABASE, max: 2 });
    await runMigrations(pool, defaultMigrationsDir(import.meta.url));
    migrationsRun = true;
  }, 60_000);

  afterAll(async () => {
    if (pool) await pool.end();
    await adminPool.query(`DROP DATABASE IF EXISTS ${TEST_DATABASE} WITH (FORCE)`);
    await adminPool.end();
  }, 60_000);

  /** Zera as linhas sem tocar na estrutura (particoes ficam). */
  async function truncateRows(): Promise<void> {
    await pool.query('TRUNCATE dev_metrics_monthly');
  }

  /** Mes corrente pelo ponto de vista do proprio banco (sem corrida JS vs PG). */
  async function currentMonth(): Promise<MonthRef> {
    const res = await pool.query(
      `SELECT to_char(date_trunc('month', CURRENT_DATE)::date, 'YYYY-MM') AS m`,
    );
    const parts = (res.rows[0] as { m: string }).m.split('-');
    // Number(undefined) e NaN — nunca chega: o formato vem do proprio banco.
    const year = Number(parts[0]);
    const month = Number(parts[1]);
    return { year, month };
  }

  function shift(ref: MonthRef, delta: number): MonthRef {
    const total = ref.year * 12 + (ref.month - 1) + delta;
    return { year: Math.floor(total / 12), month: (total % 12) + 1 };
  }

  function ymd(ref: MonthRef): string {
    return `${ref.year}-${String(ref.month).padStart(2, '0')}-01`;
  }

  function partName(ref: MonthRef): string {
    return `dev_metrics_monthly_${ref.year}_${String(ref.month).padStart(2, '0')}`;
  }

  /** Nomes reais das particoes, descobertos no catalogo (pg_inherits). */
  async function partitionNames(): Promise<string[]> {
    const res = await pool.query(
      `SELECT c.relname
       FROM pg_class c
       JOIN pg_inherits i ON i.inhrelid = c.oid
       JOIN pg_class p ON p.oid = i.inhparent
       WHERE p.relname = 'dev_metrics_monthly'
       ORDER BY c.relname`,
    );
    return (res.rows as Array<{ relname: string }>).map((row) => row.relname);
  }

  it('#1/#2: tabela particionada por RANGE (month) com colunas e PK do contrato', async () => {
    expect(migrationsRun).toBe(true);
    await truncateRows();

    // #1: particionada por RANGE em month.
    const part = await pool.query(
      `SELECT c.relname, pt.partstrat, pg_get_partkeydef(c.oid) AS partkey
       FROM pg_class c
       JOIN pg_partitioned_table pt ON pt.partrelid = c.oid
       WHERE c.relname = 'dev_metrics_monthly'`,
    );
    expect(part.rows).toHaveLength(1);
    expect((part.rows[0] as { partstrat: string }).partstrat).toBe('r');
    expect((part.rows[0] as { partkey: string }).partkey).toContain('month');

    // #2: colunas exatas.
    const columns = await pool.query(
      `SELECT column_name, data_type, is_nullable
       FROM information_schema.columns
       WHERE table_name = 'dev_metrics_monthly'
       ORDER BY ordinal_position`,
    );
    expect(
      (columns.rows as Array<{ column_name: string; data_type: string; is_nullable: string }>).map(
        (row) => [row.column_name, row.data_type, row.is_nullable],
      ),
    ).toEqual([
      ['dev_id', 'bigint', 'NO'],
      ['month', 'date', 'NO'],
      ['commits', 'integer', 'NO'],
    ]);

    // PK (dev_id, month) — obrigatoria incluir a chave de particao.
    const indexes = await pool.query(`SELECT indexname FROM pg_indexes WHERE tablename = 'dev_metrics_monthly'`);
    expect((indexes.rows as Array<{ indexname: string }>).map((row) => row.indexname)).toEqual([
      'dev_metrics_monthly_pkey',
    ]);

    // Particionamento REAL: insert dentro da janela existente funciona;
    // insert fora de toda particao falha (erro nomeia a tabela, nao texto de
    // mensagem — licao do GU-301).
    const ref = await currentMonth();
    await pool.query('INSERT INTO dev_metrics_monthly (dev_id, month, commits) VALUES (1, $1::date, 5)', [
      ymd(ref),
    ]);
    const farFuture = ymd(shift(ref, 13));
    await expect(
      pool.query('INSERT INTO dev_metrics_monthly (dev_id, month, commits) VALUES (1, $1::date, 5)', [
        farFuture,
      ]),
    ).rejects.toThrow(/dev_metrics_monthly/);
  }, TEST_TIMEOUT_MS);

  it('#3: provisao de 13 particoes (mes corrente + 12 anteriores) e funcao idempotente', async () => {
    await truncateRows();

    const ref = await currentMonth();
    const expected: string[] = [];
    for (let delta = -12; delta <= 0; delta++) {
      expected.push(partName(shift(ref, delta)));
    }
    expect(await partitionNames()).toEqual(expected);

    // Reexecutar a funcao no mesmo instante: no-op total.
    const again = await pool.query('SELECT * FROM rotate_dev_metrics_monthly()');
    expect((again.rows[0] as { created: string[]; dropped: string[] }).created).toEqual([]);
    expect((again.rows[0] as { created: string[]; dropped: string[] }).dropped).toEqual([]);
  }, TEST_TIMEOUT_MS);

  it('#6: rotacao dropa a particao mais antiga alem de 12 meses e mantem 13 com dados intactos', async () => {
    await truncateRows();

    const ref = await currentMonth();
    const oldestKept = shift(ref, -12); // borda inferior da janela (fica)
    const extraOld = shift(ref, -13); // 14o mes, fora da janela (cai)

    // Simula dado historico alem da janela: particao criada manualmente,
    // o mesmo formato que a funcao usaria para um mes antigo. Literais de
    // data sao geradas pelo teste (formato YYYY-MM-01 controlado); CREATE
    // TABLE nao aceita placeholders ($1) em partition bound.
    await pool.query(
      `CREATE TABLE ${partName(extraOld)} PARTITION OF dev_metrics_monthly
       FOR VALUES FROM ('${ymd(extraOld)}') TO ('${ymd(shift(extraOld, 1))}')`,
    );

    // Um dev com 1 linha em cada um dos 14 meses (valores assertaveis).
    for (let delta = -13; delta <= 0; delta++) {
      const m = shift(ref, delta);
      await pool.query(
        'INSERT INTO dev_metrics_monthly (dev_id, month, commits) VALUES (1, $1::date, 100)',
        [ymd(m)],
      );
    }

    const result = await pool.query('SELECT * FROM rotate_dev_metrics_monthly()');
    expect((result.rows[0] as { dropped: string[] }).dropped).toEqual([partName(extraOld)]);
    expect((result.rows[0] as { created: string[] }).created).toEqual([]);

    // #6: sobram exatamente 13 particoes e a mais antiga sumiu.
    const remaining = await partitionNames();
    expect(remaining).toHaveLength(13);
    expect(remaining).not.toContain(partName(extraOld));
    expect(remaining[0]).toBe(partName(oldestKept));

    // Dados: a linha da particao dropada sumiu; as 13 restantes intactas.
    const totals = await pool.query('SELECT count(*)::int AS n, sum(commits)::int AS s FROM dev_metrics_monthly');
    expect((totals.rows[0] as { n: number; s: number }).n).toBe(13);
    expect((totals.rows[0] as { n: number; s: number }).s).toBe(1300);
    const gone = await pool.query('SELECT 1 FROM dev_metrics_monthly WHERE month = $1::date', [ymd(extraOld)]);
    expect(gone.rowCount).toBe(0);
    const kept = await pool.query('SELECT 1 FROM dev_metrics_monthly WHERE month = $1::date', [ymd(oldestKept)]);
    expect(kept.rowCount).toBe(1);
  }, TEST_TIMEOUT_MS);

  it('desliza a janela de 13 meses sem crescer nem encolher', async () => {
    await truncateRows();

    const ref = await currentMonth();

    // Rotaciona com referencia = proximo mes: a particao mais antiga sai,
    // o novo mes entra, e o total continua 13.
    const future = shift(ref, 1);
    const result = await pool.query('SELECT * FROM rotate_dev_metrics_monthly($1::date)', [ymd(future)]);
    expect((result.rows[0] as { created: string[] }).created).toEqual([partName(future)]);
    expect((result.rows[0] as { dropped: string[] }).dropped).toEqual([partName(shift(ref, -12))]);

    const after = await partitionNames();
    expect(after).toHaveLength(13);
    expect(after).toContain(partName(future));
    expect(after).not.toContain(partName(shift(ref, -12)));

    // Idempotente na nova referencia.
    const again = await pool.query('SELECT * FROM rotate_dev_metrics_monthly($1::date)', [ymd(future)]);
    expect((again.rows[0] as { created: string[] }).created).toEqual([]);
    expect((again.rows[0] as { dropped: string[] }).dropped).toEqual([]);
  }, TEST_TIMEOUT_MS);
});