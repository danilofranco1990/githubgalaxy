// Testes da reconciliacao ClickHouse (mv_dev_totals) vs Postgres (devs) —
// GU-305 (L3-05, exigido pelo ADR-20260728-divisao-de-armazenamento).
//
// Parte 1 — unit (fakes, sem rede): dividencia relativa e a fronteira do
//   limiar (0,1% com borda ESTRITA: == limiar passa, > falha), classificacao
//   do sample (saudavel, metrica defasada, dev com login ausente do postgres,
//   criador sem login fora do contrato), comparacao de contagens (PG > CH
//   tambem diverge — decisao 3 do header), shapes das SQLs, fluxo completo
//   com ClickHouse/Postgres fakes (registro ok/divergent + divergences com
//   unnest), parse do CLI (defaults, flags, invalidos) e env vars.
// Parte 2 — integracao contra ClickHouse + Postgres locais (skipIf probe de
//   2s, bancos proprios universe_test_reconcile*): sync de verdade via GU-303
//   num cenario saudavel, e depois 4 injecoes de divergencia artificial que o
//   teste TEM que detectar e registrar com o dev_id (aceite #6 — o teste do
//   proprio teste): UPDATE de commits_total, UPDATE de commits_12m, dev so no
//   Postgres (gate de contagem) e DELETE de dev com login (missing). Os it()
//   desta suite dependem sequencialmente do estado deixado pelo anterior
//   (mesmo padrao do sync-devs.test.ts): primeiro saudavel, depois as
//   injecoes em ordem crescente.

import { createClient, type ClickHouseClient } from '@clickhouse/client';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { defaultMigrationsDir, pgConfigFromEnv, runMigrations } from '../db/migrate.js';
import { clickhouseConfigFromEnv } from '../ingest/loader.js';
import type { EventRow } from '../ingest/parser.js';
import { parseReconcileArgs, runReconcileCli } from '../cli.js';
import { syncDevs } from './sync-devs.js';
import { MV_DEV_TOTALS, refreshDevTotals } from './totals.js';
import {
  CH_COUNT_SQL,
  DEFAULT_RECONCILE_SAMPLE_SIZE,
  DEFAULT_RECONCILE_THRESHOLD,
  INSERT_DIVERGENCE_SQL,
  INSERT_RUN_SQL,
  PG_COUNT_SQL,
  PG_LOOKUP_SQL,
  SAMPLE_LOGINS_SQL,
  SAMPLE_SQL,
  classifySample,
  compareCounts,
  exceedsThreshold,
  formatReconcileReport,
  reconcileSampleSizeFromEnv,
  reconcileThresholdFromEnv,
  relativeDivergence,
  runReconcile,
  type SamplePair,
} from './reconcile.js';

// ---------------------------------------------------------------------------
// Parte 1 — unit (sem rede)
// ---------------------------------------------------------------------------

describe('relativeDivergence — |atual - esperado| / esperado', () => {
  it('iguais: 0; divergencia NEUTRA em relacao a ordem dos lados', () => {
    expect(relativeDivergence(500, 500)).toBe(0);
    // 499 vs 500 = 1/500 = 0,002; a inversao muda o denominador, nao a ordem.
    expect(relativeDivergence(499, 500)).toBeCloseTo(0.002, 12);
    expect(relativeDivergence(500, 499)).toBeCloseTo(0.002004008016032064, 12);
  });

  it('expected 0: 0 se atual e 0; 100% se divergiu (valor sem fonte)', () => {
    expect(relativeDivergence(0, 0)).toBe(0);
    expect(relativeDivergence(100, 0)).toBe(1);
  });

  it('contagem corrompida (nao-inteiro, negativo) e RangeError — dominio do sync', () => {
    expect(() => relativeDivergence(NaN, 10)).toThrow(RangeError);
    expect(() => relativeDivergence(10, NaN)).toThrow(RangeError);
    expect(() => relativeDivergence(-1, 10)).toThrow(RangeError);
    expect(() => relativeDivergence(10, -1)).toThrow(RangeError);
    expect(() => relativeDivergence(1.5, 10)).toThrow(RangeError);
  });
});

describe('exceedsThreshold — a fronteira de 0,1% e ESTRITA (aceite #3)', () => {
  it('divergencia == limiar passa; 1 ulp mais ja diverge', () => {
    expect(exceedsThreshold(0.001, DEFAULT_RECONCILE_THRESHOLD)).toBe(false);
    expect(exceedsThreshold(0.0010000000001, DEFAULT_RECONCILE_THRESHOLD)).toBe(true);
    expect(exceedsThreshold(0.002, DEFAULT_RECONCILE_THRESHOLD)).toBe(true);
    expect(exceedsThreshold(0, DEFAULT_RECONCILE_THRESHOLD)).toBe(false);
  });

  it('limiar invalido e corrupcao de config: RangeError', () => {
    expect(() => exceedsThreshold(0.5, NaN)).toThrow(RangeError);
    expect(() => exceedsThreshold(0.5, -0.1)).toThrow(RangeError);
  });
});

describe('compareCounts — contagens totais (aceite #2)', () => {
  it('iguais passam; 0,1% no limite passa (999/1000), 0,2% falha (998/1000)', () => {
    expect(compareCounts(1000, 1000, 0.001)).toMatchObject({ divergence: 0, divergent: false });
    expect(compareCounts(999, 1000, 0.001)).toMatchObject({ postgresDevs: 999, clickHouseDevs: 1000, divergent: false });
    expect(compareCounts(998, 1000, 0.001)).toMatchObject({ divergent: true });
  });

  it('PG > CH TAMBEM diverge (decisao 3: fatia crescendo alem da fonte e sinal)', () => {
    const result = compareCounts(1002, 1000, 0.001);
    expect(result.divergence).toBeCloseTo(0.002, 12);
    expect(result.divergent).toBe(true);
    expect(compareCounts(1001, 1000, 0.001).divergent).toBe(false);
  });

  it('CH vazio com PG populado: 100% de divergencia, nunca silencio', () => {
    expect(compareCounts(5, 0, 0.001)).toMatchObject({ divergence: 1, divergent: true });
  });

  it('contagem invalida: RangeError', () => {
    expect(() => compareCounts(-1, 10, 0.001)).toThrow(RangeError);
    expect(() => compareCounts(1.5, 10, 0.001)).toThrow(RangeError);
  });
});

describe('queries da reconciliacao — shape testavel', () => {
  it('SAMPLE_SQL: amostra pseudo-aleatoria deterministica por hash da PK', () => {
    expect(SAMPLE_SQL).toContain(`FROM ${MV_DEV_TOTALS}`);
    expect(SAMPLE_SQL).toContain('ORDER BY cityHash64(actor_id)');
    expect(SAMPLE_SQL).toContain('LIMIT {sampleSize:UInt32}');
  });

  it('SAMPLE_LOGINS_SQL: login dos ids do sample, a MESMA fonte do sync', () => {
    expect(SAMPLE_LOGINS_SQL).toContain('argMaxMerge(last_login)');
    expect(SAMPLE_LOGINS_SQL).toContain('actor_id IN ({ids:Array(UInt32)})');
    expect(SAMPLE_LOGINS_SQL).toContain('GROUP BY actor_id');
  });

  it('PG_LOOKUP_SQL: pares do sample no Postgres por dev_id (fatia mutavel, sem join)', () => {
    expect(PG_LOOKUP_SQL).toContain('FROM devs');
    expect(PG_LOOKUP_SQL).toContain('WHERE dev_id = ANY($1)');
  });

  it('contagens: count() do CH (1 linha por actor por construcao) e count(*)::text do PG', () => {
    expect(CH_COUNT_SQL).toContain(`count() AS n FROM ${MV_DEV_TOTALS}`);
    expect(PG_COUNT_SQL).toContain('count(*)::text AS n FROM devs');
  });

  it('registro: INSERT_RUN_SQL + INSERT_DIVERGENCE_SQL com unnest zipped e ON CONFLICT', () => {
    expect(INSERT_RUN_SQL).toContain('INSERT INTO reconcile_runs');
    expect(INSERT_RUN_SQL).toContain('RETURNING run_id::text');
    expect(INSERT_DIVERGENCE_SQL).toContain('INSERT INTO reconcile_divergences');
    expect(INSERT_DIVERGENCE_SQL).toContain('unnest($2::bigint[])');
    expect(INSERT_DIVERGENCE_SQL).toContain('ON CONFLICT (run_id, dev_id, metric) DO NOTHING');
  });
});

describe('classifySample — contrato do sample (decisao 2 do header)', () => {
  const threshold = DEFAULT_RECONCILE_THRESHOLD;
  const pair = (
    over: Omit<Partial<SamplePair>, 'dev_id'> & { dev_id: number },
  ): SamplePair => {
    const { dev_id, ...rest } = over;
    return {
      dev_id,
      hasLogin: true,
      chCommitsTotal: 12,
      chCommits12m: 5,
      pg: { commitsTotal: 12, commits12m: 5 },
      ...rest,
    };
  };

  it('sample saudavel: devs iguais nos 2 lados, zero divergencia', () => {
    const stats = classifySample(
      [
        pair({ dev_id: 101 }),
        pair({ dev_id: 102, hasLogin: false }), // criador sem push: fora do contrato
        pair({ dev_id: 103 }),
      ],
      threshold,
    );
    expect(stats).toMatchObject({
      sampled: 3,
      compared: 2,
      withoutLogin: 1,
      missingInPostgres: 0,
      divergentDevs: [],
      divergent: false,
    });
    expect(stats.perMetric.commits_total).toMatchObject({ divergence: 0, divergent: false, compared: 2, sumExpected: 24, sumActual: 24 });
    expect(stats.perMetric.commits_12m).toMatchObject({ divergence: 0, divergent: false });
  });

  it('dev com metrica defasada falha ISOLADO e vai para divergentDevs (agregado nao mascara)', () => {
    const stats = classifySample([pair({ dev_id: 101, chCommitsTotal: 12, pg: { commitsTotal: 12000, commits12m: 5 } })], threshold);
    expect(stats.divergent).toBe(true);
    expect(stats.perMetric.commits_total.divergent).toBe(true);
    expect(stats.divergentDevs).toEqual([
      { dev_id: 101, metric: 'commits_total', expected: 12, actual: 12000, divergence: 999 },
    ]);
    // Agregado da metrica tambem estoura: |11988|/12 = 999.
    expect(stats.perMetric.commits_total.divergence).toBe(999);
  });

  it('fronteira por dev: divergencia == limiar nao falha (1000 vs 1001)', () => {
    const stats = classifySample(
      [pair({ dev_id: 101, chCommitsTotal: 1000, pg: { commitsTotal: 1001, commits12m: 5 } })],
      threshold,
    );
    expect(stats.divergentDevs).toEqual([]);
    expect(stats.divergent).toBe(false);
    // Dois devs a 0,2% de um lado so: agregado |4|/4000 = 0,001 — a fronteira
    // do agregado TAMBEM e estrita: == limiar passa.
    const aggregateOnly = classifySample(
      [
        pair({ dev_id: 101, chCommitsTotal: 2000, pg: { commitsTotal: 2002, commits12m: 5 } }),
        pair({ dev_id: 102, chCommitsTotal: 2000, pg: { commitsTotal: 2002, commits12m: 5 } }),
      ],
      threshold,
    );
    expect(aggregateOnly.perMetric.commits_total.divergence).toBeCloseTo(0.001, 12);
    expect(aggregateOnly.divergent).toBe(false);
  });

  it('dev com login AUSENTE do Postgres = divergencia 100% registrada (sync parado no meio)', () => {
    const stats = classifySample([pair({ dev_id: 101, pg: null })], threshold);
    expect(stats.missingInPostgres).toBe(1);
    expect(stats.divergent).toBe(true);
    expect(stats.divergentDevs).toEqual([
      { dev_id: 101, metric: 'missing_in_postgres', expected: 12, actual: 0, divergence: 1 },
    ]);
  });

  it('dev sem login NAO e divergencia (contrato do sync GU-303), so contagem honesta', () => {
    const stats = classifySample([pair({ dev_id: 104, hasLogin: false, pg: null })], threshold);
    expect(stats.withoutLogin).toBe(1);
    expect(stats.missingInPostgres).toBe(0);
    expect(stats.divergentDevs).toEqual([]);
    expect(stats.divergent).toBe(false);
  });
});

/** ClickHouse fake: contagem, amostra e logins servidos por conteúdo. */
class FakeClickHouse {
  count = 3;
  sample: Array<Record<string, string | number>> = [];
  logins: Set<number> = new Set();
  queries: string[] = [];

  close(): void {
    this.queries.push('close');
  }

  async query(params: { query: string; query_params?: Record<string, unknown>; format?: string }): Promise<{
    json: <T>() => Promise<T>;
  }> {
    this.queries.push(params.query);
    if (params.query === CH_COUNT_SQL) {
      return { json: async <T>() => [{ n: String(this.count) }] as T };
    }
    if (params.query === SAMPLE_SQL) {
      return { json: async <T>() => this.sample as T };
    }
    // SAMPLE_LOGINS_SQL
    const ids = (params.query_params?.['ids'] as number[] | undefined) ?? [];
    return {
      json: async <T>() =>
        ids
          .filter((id) => this.logins.has(id))
          .map((id) => ({ actor_id: String(id), login: `login-${id}` })) as T,
    };
  }
}

/** Pool fake: contagem, lookup do sample e registro (captura os INSERTs). */
class FakePool {
  pgCount = 3;
  pgRows: Map<number, { commitsTotal: number; commits12m: number }> = new Map();
  queries: string[] = [];
  insertedRunParams: unknown[] = [];
  insertedDivergenceParams: unknown[] = [];
  released = 0;

  release(): void {
    this.released += 1;
  }

  async end(): Promise<void> {
    this.queries.push('end');
  }

  async connect(): Promise<FakePool> {
    return this;
  }

  query(sql: string, params?: unknown[]): { rows: Array<Record<string, string>> } {
    this.queries.push(sql);
    if (sql === PG_COUNT_SQL) {
      return { rows: [{ n: String(this.pgCount) }] };
    }
    if (sql === PG_LOOKUP_SQL) {
      const ids = (params?.[0] ?? []) as number[];
      return {
        rows: ids
          .filter((id) => this.pgRows.has(id))
          .map((id) => {
            const row = this.pgRows.get(id)!;
            return {
              dev_id: String(id),
              commits_total: String(row.commitsTotal),
              commits_12m: String(row.commits12m),
            };
          }),
      };
    }
    // SQLs do registro comecam com newline no arquivo — trim antes de casar.
    const trimmed = sql.trimStart();
    if (trimmed.startsWith('INSERT INTO reconcile_runs')) {
      this.insertedRunParams = params ?? [];
      return { rows: [{ run_id: '7' }] };
    }
    if (trimmed.startsWith('INSERT INTO reconcile_divergences')) {
      this.insertedDivergenceParams = params ?? [];
      return { rows: [] };
    }
    return { rows: [] };
  }
}

function fakeOptions(ch: FakeClickHouse, pg: FakePool, over: Record<string, unknown> = {}) {
  return {
    clickhouse: ch as unknown as ClickHouseClient,
    pool: pg as unknown as Pool,
    ...over,
  };
}

describe('runReconcile — fluxo completo com fakes', () => {
  it('saudavel: passed, registro ok, amostra contada e logada (sem divergences)', async () => {
    const ch = new FakeClickHouse();
    ch.sample = [
      { actor_id: 101, commits_total: 12, commits_12m: 12 },
      { actor_id: 102, commits_total: 8, commits_12m: 8 },
      { actor_id: 104, commits_total: 0, commits_12m: 0 },
    ];
    ch.logins = new Set([101, 102]);
    const pg = new FakePool();
    pg.pgRows.set(101, { commitsTotal: 12, commits12m: 12 });
    pg.pgRows.set(102, { commitsTotal: 8, commits12m: 8 });

    const logged: string[] = [];
    const result = await runReconcile(fakeOptions(ch, pg, { log: (m: string) => logged.push(m) }));

    expect(result.passed).toBe(true);
    expect(result.sampleRequested).toBe(DEFAULT_RECONCILE_SAMPLE_SIZE);
    expect(result.threshold).toBe(DEFAULT_RECONCILE_THRESHOLD);
    expect(result.sample.sampled).toBe(3);
    expect(result.sample.compared).toBe(2);
    expect(result.sample.withoutLogin).toBe(1);
    expect(result.sample.divergentDevs).toEqual([]);
    expect(result.counts).toMatchObject({ postgresDevs: 3, clickHouseDevs: 3, divergent: false });
    expect(result.recordedRunId).toBe(7);
    expect(logged.some((message) => message.includes('amostra: 3 devs lidos'))).toBe(true);
    expect(logged.some((message) => message.includes('contagens: pg=3 devs, ch=3'))).toBe(true);
    // Registro: run 'ok', nenhuma linha de divergencia (sem unnest chamado).
    expect(pg.insertedRunParams[0]).toBe('ok');
    expect(pg.insertedDivergenceParams).toEqual([]);
    expect(pg.queries.filter((sql) => sql.startsWith('INSERT INTO reconcile_divergences'))).toHaveLength(0);
  });

  it('divergencia injetada no fake: passed=false, divergentDevs registrados com unnest', async () => {
    const ch = new FakeClickHouse();
    ch.sample = [{ actor_id: 101, commits_total: 12, commits_12m: 5 }];
    ch.logins = new Set([101]);
    const pg = new FakePool();
    pg.pgRows.set(101, { commitsTotal: 12000, commits12m: 5 });

    const result = await runReconcile(fakeOptions(ch, pg));

    expect(result.passed).toBe(false);
    expect(result.sample.divergentDevs).toEqual([
      { dev_id: 101, metric: 'commits_total', expected: 12, actual: 12000, divergence: 999 },
    ]);
    // Run 'divergent' + divergences zipadas por indice (mesmo tamanho).
    expect(pg.insertedRunParams[0]).toBe('divergent');
    expect(pg.insertedDivergenceParams).toEqual([
      7,
      [101],
      ['commits_total'],
      [12],
      [12000],
      [999],
    ]);
    expect(formatReconcileReport(result)).toContain('dev 101 commits_total esperado 12 atual 12000');
    expect(formatReconcileReport(result)).toContain('ALERTA: 1 dev(s) divergente(s)');
  });

  it('dev com login ausente do Postgres: missing_in_postgres registrada (sync parado)', async () => {
    const ch = new FakeClickHouse();
    ch.sample = [{ actor_id: 101, commits_total: 12, commits_12m: 5 }];
    ch.logins = new Set([101]);
    const pg = new FakePool(); // sem pgRows: ausente do Postgres

    const result = await runReconcile(fakeOptions(ch, pg));

    expect(result.passed).toBe(false);
    expect(result.sample.missingInPostgres).toBe(1);
    expect(pg.insertedDivergenceParams).toEqual([7, [101], ['missing_in_postgres'], [12], [0], [1]]);
  });

  it('contagem divergente (PG > CH): passed=false sem divergentDevs (decisao 3)', async () => {
    const ch = new FakeClickHouse();
    ch.sample = [{ actor_id: 101, commits_total: 12, commits_12m: 5 }];
    ch.logins = new Set([101]);
    const pg = new FakePool();
    pg.pgRows.set(101, { commitsTotal: 12, commits12m: 5 });
    pg.pgCount = 4; // 4 vs 3: 33,3%

    const result = await runReconcile(fakeOptions(ch, pg));

    expect(result.passed).toBe(false);
    expect(result.counts.divergent).toBe(true);
    // Amostra saudavel: so a CONTAGEM divergiu (nenhum dev registrado).
    expect(result.sample.divergentDevs).toEqual([]);
    expect(pg.insertedRunParams[0]).toBe('divergent');
  });

  it('record=false nao persiste nada (teste seco)', async () => {
    const ch = new FakeClickHouse();
    ch.sample = [{ actor_id: 101, commits_total: 12, commits_12m: 5 }];
    ch.logins = new Set([101]);
    const pg = new FakePool();
    pg.pgRows.set(101, { commitsTotal: 12, commits12m: 5 });

    const result = await runReconcile(fakeOptions(ch, pg, { record: false }));
    expect(result.passed).toBe(true);
    expect(result.recordedRunId).toBeNull();
    expect(pg.queries.filter((sql) => sql.startsWith('INSERT INTO reconcile_runs'))).toHaveLength(0);
  });

  it('sampleSize/threshold invalidos: RangeError', async () => {
    const ch = new FakeClickHouse();
    const pg = new FakePool();
    await expect(runReconcile(fakeOptions(ch, pg, { sampleSize: 0 }))).rejects.toThrow(RangeError);
    await expect(runReconcile(fakeOptions(ch, pg, { sampleSize: 1.5 }))).rejects.toThrow(RangeError);
    await expect(runReconcile(fakeOptions(ch, pg, { threshold: -0.1 }))).rejects.toThrow(RangeError);
    await expect(runReconcile(fakeOptions(ch, pg, { threshold: 2 }))).rejects.toThrow(RangeError);
  });
});

describe('reconcileSampleSizeFromEnv / reconcileThresholdFromEnv', () => {
  it('defaults sem env: 10.000 devs, limiar 0,1%', () => {
    expect(reconcileSampleSizeFromEnv({})).toBe(DEFAULT_RECONCILE_SAMPLE_SIZE);
    expect(reconcileThresholdFromEnv({})).toBe(DEFAULT_RECONCILE_THRESHOLD);
    expect(reconcileSampleSizeFromEnv({ RECONCILE_SAMPLE_SIZE: '' })).toBe(DEFAULT_RECONCILE_SAMPLE_SIZE);
  });

  it('env valida sobrescreve; invalida e RangeError (nunca default silencioso)', () => {
    expect(reconcileSampleSizeFromEnv({ RECONCILE_SAMPLE_SIZE: '500' })).toBe(500);
    expect(() => reconcileSampleSizeFromEnv({ RECONCILE_SAMPLE_SIZE: '0' })).toThrow(RangeError);
    expect(() => reconcileSampleSizeFromEnv({ RECONCILE_SAMPLE_SIZE: 'abc' })).toThrow(RangeError);
    expect(reconcileThresholdFromEnv({ RECONCILE_THRESHOLD: '0.05' })).toBe(0.05);
    expect(() => reconcileThresholdFromEnv({ RECONCILE_THRESHOLD: '-1' })).toThrow(RangeError);
    expect(() => reconcileThresholdFromEnv({ RECONCILE_THRESHOLD: '2' })).toThrow(RangeError);
  });
});

describe('parseReconcileArgs — parse puro da CLI', () => {
  const previous = { sample: process.env.RECONCILE_SAMPLE_SIZE, threshold: process.env.RECONCILE_THRESHOLD };
  afterAll(() => {
    if (previous.sample === undefined) delete process.env.RECONCILE_SAMPLE_SIZE;
    else process.env.RECONCILE_SAMPLE_SIZE = previous.sample;
    if (previous.threshold === undefined) delete process.env.RECONCILE_THRESHOLD;
    else process.env.RECONCILE_THRESHOLD = previous.threshold;
  });

  it('defaults: sem gate, amostra e limiar dos defaults', () => {
    delete process.env.RECONCILE_SAMPLE_SIZE;
    delete process.env.RECONCILE_THRESHOLD;
    expect(parseReconcileArgs([])).toEqual({
      gate: false,
      sampleSize: DEFAULT_RECONCILE_SAMPLE_SIZE,
      threshold: DEFAULT_RECONCILE_THRESHOLD,
    });
  });

  it('flags --gate, --sample-size e --threshold; env vira default quando presente', () => {
    process.env.RECONCILE_SAMPLE_SIZE = '500';
    process.env.RECONCILE_THRESHOLD = '0.05';
    expect(parseReconcileArgs([])).toEqual({ gate: false, sampleSize: 500, threshold: 0.05 });
    expect(parseReconcileArgs(['--gate', '--sample-size', '2000', '--threshold', '0.01'])).toEqual({
      gate: true,
      sampleSize: 2000,
      threshold: 0.01,
    });
  });

  it('argumentos invalidos: RangeError', () => {
    expect(() => parseReconcileArgs(['--sample-size', '0'])).toThrow(RangeError);
    expect(() => parseReconcileArgs(['--sample-size', 'abc'])).toThrow(RangeError);
    expect(() => parseReconcileArgs(['--threshold', '2'])).toThrow(RangeError);
    expect(() => parseReconcileArgs(['--threshold', '-1'])).toThrow(RangeError);
    expect(() => parseReconcileArgs(['--threshold', 'abc'])).toThrow(RangeError);
    expect(() => parseReconcileArgs(['--nope'])).toThrow(RangeError);
  });
});

describe('runReconcileCli — caminho do gate (padrao coverage --gate)', () => {
  it('saudavel com --gate: report na saida, exit code intacto', async () => {
    const ch = new FakeClickHouse();
    ch.sample = [{ actor_id: 101, commits_total: 12, commits_12m: 5 }];
    ch.logins = new Set([101]);
    const pg = new FakePool();
    pg.pgRows.set(101, { commitsTotal: 12, commits12m: 5 });

    const codes: number[] = [];
    const outputs: string[] = [];
    const errors: string[] = [];
    await runReconcileCli(['--gate'], {
      clickhouse: ch as unknown as ClickHouseClient,
      pool: pg as unknown as Pool,
      out: (m: string) => outputs.push(m),
      err: (m: string) => errors.push(m),
      setExitCode: (code: number) => codes.push(code),
    });
    expect(outputs.some((line) => line.includes('reconcile ok'))).toBe(true);
    expect(outputs.some((line) => line.includes('gate PASS'))).toBe(true);
    expect(codes).toEqual([]);
    expect(errors).toEqual([]);
  });

  it('divergente com --gate: gate REPROVADO e exit 1 (GU-1201 aborta)', async () => {
    const ch = new FakeClickHouse();
    ch.sample = [{ actor_id: 101, commits_total: 12, commits_12m: 5 }];
    ch.logins = new Set([101]);
    const pg = new FakePool();
    pg.pgRows.set(101, { commitsTotal: 12000, commits12m: 5 });

    const codes: number[] = [];
    const errors: string[] = [];
    await runReconcileCli(['--gate'], {
      clickhouse: ch as unknown as ClickHouseClient,
      pool: pg as unknown as Pool,
      err: (m: string) => errors.push(m),
      setExitCode: (code: number) => codes.push(code),
    });
    expect(errors.some((line) => line.includes('gate REPROVADO'))).toBe(true);
    expect(codes).toEqual([1]);
  });
});

// ---------------------------------------------------------------------------
// Parte 2 — integracao ClickHouse + Postgres locais (teste do proprio teste)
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

const CH_TEST_DATABASE = 'universe_test_reconcile';
const PG_TEST_DATABASE = 'universe_test_reconcile_pg';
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

function pushRow(id: number, actorId: number, login: string, createdAt: string, distinct: number): EventRow {
  return {
    event_id: id,
    event_type: 'PushEvent',
    actor_id: actorId,
    actor_login: login,
    repo_id: actorId,
    repo_name: `owner/repo_${actorId}`,
    org_id: null,
    created_at: createdAt,
    push_distinct_size: distinct,
    push_size: distinct,
    ref: 'refs/heads/main',
    action: '',
  };
}

function createRepoRow(id: number, actorId: number, login: string, createdAt: string): EventRow {
  return {
    event_id: id,
    event_type: 'CreateEvent',
    actor_id: actorId,
    actor_login: login,
    repo_id: actorId,
    repo_name: `owner/repo_${actorId}`,
    org_id: null,
    created_at: createdAt,
    push_distinct_size: 0,
    push_size: 0,
    ref: '',
    action: '',
  };
}

describe.skipIf(!clickHouseAvailable || !postgresAvailable)('runReconcile — integracao ClickHouse + Postgres locais', () => {
  let ch: ClickHouseClient;
  let adminPg: Pool;
  let pool: Pool;

  beforeAll(async () => {
    const adminCh = createClient(clickhouseConfigFromEnv());
    await adminCh.command({ query: 'DROP DATABASE IF EXISTS universe_test_reconcile' });
    await adminCh.command({ query: 'CREATE DATABASE universe_test_reconcile' });
    await adminCh.close();
    ch = createClient({ ...clickhouseConfigFromEnv(), database: CH_TEST_DATABASE });
    await ch.command({ query: await readFile(SCHEMA_SQL_PATH, 'utf8') });
    await ch.command({ query: await readFile(MV_COMMITS_SQL_PATH, 'utf8') });
    await ch.command({ query: await readFile(MV_LANGUAGE_SQL_PATH, 'utf8') });
    await ch.command({ query: await readFile(MV_STARS_SQL_PATH, 'utf8') });
    for (const statement of splitSqlStatements(await readFile(TOTALS_SQL_PATH, 'utf8'))) {
      await ch.command({ query: statement });
    }

    adminPg = new Pool({ ...pgConfigFromEnv(), database: 'postgres', max: 1 });
    await adminPg.query(`DROP DATABASE IF EXISTS ${PG_TEST_DATABASE} WITH (FORCE)`);
    await adminPg.query(`CREATE DATABASE ${PG_TEST_DATABASE}`);
    pool = new Pool({ ...pgConfigFromEnv(), database: PG_TEST_DATABASE, max: 4 });
    await runMigrations(pool, defaultMigrationsDir(import.meta.url));
  }, TEST_TIMEOUT_MS);

  afterAll(async () => {
    if (ch) await ch.close();
    const adminCh = createClient(clickhouseConfigFromEnv());
    await adminCh.command({ query: 'DROP DATABASE IF EXISTS universe_test_reconcile' });
    await adminCh.close();
    if (pool) await pool.end();
    await adminPg.query(`DROP DATABASE IF EXISTS ${PG_TEST_DATABASE} WITH (FORCE)`);
    await adminPg.end();
  }, TEST_TIMEOUT_MS);

  /** Estado base saudavel: 101 alice (12/12), 102 bob (8/8), 104 dani criador
   *  sem push (no CH, sem login), 999 ghost so no PG (marcado pelo sync). */
  async function seedAndSync(): Promise<void> {
    await ch.insert({
      table: 'events_raw',
      values: [
        createRepoRow(1, 101, 'alice', '2026-06-01 08:00:00'),
        createRepoRow(2, 101, 'alice', '2026-06-28 09:00:00'),
        pushRow(3, 101, 'alice', '2026-06-10 10:00:00', 4),
        pushRow(4, 101, 'alice', '2026-06-30 23:50:00', 6),
        pushRow(5, 101, 'alice', '2026-07-01 00:10:00', 2),
        createRepoRow(6, 102, 'bob', '2026-06-02 08:00:00'),
        pushRow(7, 102, 'bob', '2026-06-15 08:00:00', 7),
        pushRow(8, 102, 'bob', '2026-07-05 08:00:00', 1),
        // 104 dani: cria 998 SEM nunca dar push — linha no CH (criador),
        // sem login — nunca entra em devs (contrato do sync GU-303).
        createRepoRow(9, 104, 'dani', '2026-06-05 10:00:00'),
      ],
      format: 'JSONEachRow',
    });
    await refreshDevTotals(ch, () => undefined);
    await pool.query(
      `INSERT INTO devs (dev_id, login, commits_total, commits_12m, repos_count, stars_received)
       VALUES (999, 'ghost', 5, 5, 1, 0)`,
    );
    await syncDevs({ clickhouse: ch, pool, pageSize: 2, log: () => undefined });
  }

  it(
    'saudavel: passed=true, contagens iguais (3/3 — ghost equivale ao sem-login), sample sem divergencia, registro ok e estavel entre runs',
    async () => {
      await seedAndSync();
      const result = await runReconcile({ clickhouse: ch, pool, log: () => undefined });

      expect(result.passed).toBe(true);
      // CH = {101, 102, 104}; PG = {101, 102, 999}: 3 vs 3, delta estrutural 0.
      expect(result.counts).toMatchObject({ postgresDevs: 3, clickHouseDevs: 3, divergence: 0, divergent: false });
      expect(result.sample.sampled).toBe(3);
      expect(result.sample.compared).toBe(2); // 101 alice, 102 bob
      expect(result.sample.withoutLogin).toBe(1); // 104 dani, fora do contrato
      expect(result.sample.missingInPostgres).toBe(0);
      expect(result.sample.divergentDevs).toEqual([]);

      const recorded = await pool.query(
        `SELECT status, threshold, sample_size::int, compared_devs::int, missing_in_postgres::int,
                without_login::int, pg_dev_count::bigint::text, ch_dev_count::bigint::text,
                counts_divergence, divergent_rows::int
         FROM reconcile_runs ORDER BY run_id DESC LIMIT 1`,
      );
      // int4 vem como number do driver pg; bigint como texto (cast explicito).
      expect(recorded.rows[0]).toMatchObject({
        status: 'ok',
        sample_size: DEFAULT_RECONCILE_SAMPLE_SIZE,
        compared_devs: 2,
        missing_in_postgres: 0,
        without_login: 1,
        pg_dev_count: '3',
        ch_dev_count: '3',
        counts_divergence: 0,
        divergent_rows: 0,
        threshold: DEFAULT_RECONCILE_THRESHOLD,
      });
      const divergences = await pool.query('SELECT count(*)::int AS n FROM reconcile_divergences');
      expect(divergences.rows[0]?.n).toBe(0);

      // Segundo run imediato: mesmo resultado, novo registro (auditoria acumula).
      const second = await runReconcile({ clickhouse: ch, pool, log: () => undefined });
      expect(second.passed).toBe(true);
      const runs = await pool.query('SELECT count(*)::int AS n FROM reconcile_runs');
      expect(runs.rows[0]?.n).toBe(2);
    },
    TEST_TIMEOUT_MS,
  );

  it(
    'teste do proprio teste #1: UPDATE em commits_total do dev 101 e DETECTADO e registrado com o dev_id',
    async () => {
      // Injeta divergencia artificial: a fatia PG passa a mostrar 5012 commits
      // onde o ClickHouse (fonte da verdade das agregacoes) tem 12.
      await pool.query('UPDATE devs SET commits_total = commits_total + 5000 WHERE dev_id = 101');

      const result = await runReconcile({ clickhouse: ch, pool, log: () => undefined });

      expect(result.passed).toBe(false);
      expect(result.sample.divergentDevs).toEqual([
        { dev_id: 101, metric: 'commits_total', expected: 12, actual: 5012, divergence: 5012 / 12 - 1 },
      ]);
      // Contagens intactas: a divergencia e de METRICA, nao de presenca.
      expect(result.counts.divergent).toBe(false);

      const recorded = await pool.query(
        `SELECT status, divergent_rows::int FROM reconcile_runs ORDER BY run_id DESC LIMIT 1`,
      );
      expect(recorded.rows[0]).toMatchObject({ status: 'divergent', divergent_rows: 1 });
      const divergence = await pool.query(
        `SELECT dev_id::bigint::text, metric, expected::bigint::text, actual::bigint::text, divergence
         FROM reconcile_divergences ORDER BY run_id DESC LIMIT 1`,
      );
      expect(divergence.rows[0]).toMatchObject({
        dev_id: '101',
        metric: 'commits_total',
        expected: '12',
        actual: '5012',
      });
      expect(divergence.rows[0]?.divergence).toBeCloseTo(5000 / 12, 9);
    },
    TEST_TIMEOUT_MS,
  );

  it(
    'teste do proprio teste #2: UPDATE em commits_12m do dev 102 e DETECTADO na segunda metrica',
    async () => {
      await pool.query('UPDATE devs SET commits_12m = commits_12m + 500 WHERE dev_id = 102');

      const result = await runReconcile({ clickhouse: ch, pool, log: () => undefined });

      expect(result.passed).toBe(false);
      const dev = result.sample.divergentDevs.find((row) => row.dev_id === 102 && row.metric === 'commits_12m');
      expect(dev).toEqual({ dev_id: 102, metric: 'commits_12m', expected: 8, actual: 508, divergence: 508 / 8 - 1 });
      // 101 continua divergente em commits_total; agora sao 2 devs no run.
      expect(result.sample.divergentDevs).toHaveLength(2);
      const recorded = await pool.query(
        `SELECT status, divergent_rows::int FROM reconcile_runs ORDER BY run_id DESC LIMIT 1`,
      );
      expect(recorded.rows[0]).toMatchObject({ status: 'divergent', divergent_rows: 2 });
    },
    TEST_TIMEOUT_MS,
  );

  it(
    'teste do proprio teste #3: dev so no Postgres estoura o gate de CONTAGEM (aceite #2)',
    async () => {
      await pool.query(
        `INSERT INTO devs (dev_id, login, commits_total, commits_12m, repos_count, stars_received)
         VALUES (777, 'pg-only', 99, 99, 0, 0)`,
      );

      const result = await runReconcile({ clickhouse: ch, pool, log: () => undefined });

      expect(result.passed).toBe(false);
      // PG = {101, 102, 777, 999} = 4 vs CH = 3: |1|/3 = 33,3%.
      expect(result.counts).toMatchObject({ postgresDevs: 4, clickHouseDevs: 3, divergent: true });
      expect(result.counts.divergence).toBeCloseTo(1 / 3, 12);
      // O sample continua intacto (777 nao existe no ClickHouse — nao faz
      // parte do contrato do sample): a deteccao e da contagem, registrada.
      expect(result.sample.divergentDevs).toHaveLength(2);
      const recorded = await pool.query(
        `SELECT status, pg_dev_count::bigint::text, ch_dev_count::bigint::text,
                counts_divergence, divergent_rows::int
         FROM reconcile_runs ORDER BY run_id DESC LIMIT 1`,
      );
      expect(recorded.rows[0]).toMatchObject({
        status: 'divergent',
        pg_dev_count: '4',
        ch_dev_count: '3',
        divergent_rows: 2,
      });
      expect(recorded.rows[0]?.counts_divergence).toBeCloseTo(1 / 3, 12);
    },
    TEST_TIMEOUT_MS,
  );

  it(
    'teste do proprio teste #4: dev com login DELETADO do Postgres vira missing_in_postgres (sync parado no meio)',
    async () => {
      await pool.query('DELETE FROM devs WHERE dev_id = 102');

      const result = await runReconcile({ clickhouse: ch, pool, log: () => undefined });

      expect(result.passed).toBe(false);
      expect(result.sample.missingInPostgres).toBe(1);
      expect(result.sample.divergentDevs).toContainEqual({
        dev_id: 102,
        metric: 'missing_in_postgres',
        expected: 8,
        actual: 0,
        divergence: 1,
      });
      const recorded = await pool.query(
        `SELECT status, missing_in_postgres::int FROM reconcile_runs ORDER BY run_id DESC LIMIT 1`,
      );
      expect(recorded.rows[0]).toMatchObject({ status: 'divergent', missing_in_postgres: 1 });
    },
    TEST_TIMEOUT_MS,
  );
});