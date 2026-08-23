// Reconciliacao ClickHouse (mv_dev_totals) vs Postgres (devs) — GU-305 (L3-05).
//
// O ADR-20260728-divisao-de-armazenamento exige este teste na consequencia
// negativa da duplicacao deliberada: ClickHouse e o dono das agregacoes e o
// Postgres guarda a fatia curada copiada pelo sync (GU-303). Divergencia
// silenciosa e o risco R-08 do plano ("a UI mostra um numero e o universo
// mostra outro") — o pior tipo de bug de confianca.
//
// DECISOES CENTRAIS:
//
//  1. AMOSTRA NO CLICKHOUSE (o dono dos dados): 10.000 devs por padrao
//     (RECONCILE_SAMPLE_SIZE / --sample-size), lidos de mv_dev_totals com
//     `ORDER BY cityHash64(actor_id) LIMIT n`. Pseudo-aleatoria e
//     DETERMINISTICA para a mesma fatia: mesmo dado -> mesmo sample ->
//     diagnostico reproduzivel entre runs. cityHash64 distribui ids numericos
//     de forma uniforme, entao nenhuma regiao do espaco de actor_id e
//     favorecida (ao contrario de actor_id % k, que so amostraria numeros
//     multiplos de k). O tamanho real do sample vai SEMPRE para o log (regra
//     6 — corte silencioso proibido).
//
//  2. CONTRATO DO SAMPLE: compara os devs que o sync DEVERIA ter copiado.
//     O sync (GU-303) so grava devs COM login; criador sem push (nao tem
//     arquivo em mv_dev_commits_monthly) fica em devs_sync_unresolved e nunca
//     entra em devs. A classificacao de login vem do proprio ClickHouse
//     (mv_dev_commits_monthly via argMaxMerge — a MESMA fonte do sync):
//       * dev SEM login no sample -> EXCLUIDO da comparacao, contado e logado
//     (sampleWithoutLogin) — nunca divergencia falsa, nunca silencio.
//     * dev COM login ausente do Postgres -> divergencia 100% registrada com
//     metric='missing_in_postgres' (esperado = valor do CH, atual = 0): e o
//     caso exato do sync que parou no meio ou de delecao manual na fatia.
//     Os devs do Postgres sem linha no ClickHouse (orgs de sync-orgs, devs
//     marcados que nao sao deletados) NAO participam do sample — sao cobertos
//     pelas contagens (decisao 3) e sao divergencia estrutural legitima
//     (PG > CH e o desenho), por isso as contagens vao para o log sempre.
//
//  3. CONTAGENS (aceite #2 literal): count(devs) no Postgres vs count() em
//     mv_dev_totals — o refresh (totals.ts) TRUNCA e re-insere com GROUP BY
//     actor_id, entao ha UMA linha por actor_id por construcao e
//     count() == count distinct actor_id. A divergencia relativa usa a MESMA
//     funcao das metricas: |pg - ch| / ch (ch = 0 -> 100% se pg > 0).
//     A direcao PG < CH e o caso do sync que parou cedo; PG > CH acumula
//     orgs/ghosts legitimos, mas tambem alerta (fatia crescendo alem da fonte
//     sem explicacao tambem e sinal) — ambas as contagens sao registradas e
//     logadas para o operador ver a composicao do delta.
//
//  4. LIMIAR (aceite #3): 0,001 = 0,1% por padrao (RECONCILE_THRESHOLD /
//     --threshold). A fronteira e ESTRITA: divergencia == limiar passa, >
//     falha (testada nas bordas). A divergencia por dev e por agregado:
//     um dev isolado estourando o limiar ja falha (e registrado com o
//     dev_id) — o agregado nao mascara um unico maluco entre 10.000.
//
//  5. ALERTA SEM CRASH (aceite #5 + decisoes do CLI): divergencia grava
//     reconcile_runs.status='divergent' + reconcile_divergences (dev_id,
//     metrica, esperado, atual, divergencia — migration 008) e loga o alerta.
//     O run do pipeline TERMINA normalmente (o alerta nao derruba o build);
//     quem precisar abortar usa `pipeline reconcile --gate` (exit 1 quando
//     divergente) — o caminho do GU-1201 (build-universe verifica e aborta).
//
//  6. ONDE RODA (aceite #4): fim de runSyncDevs E fim de runSyncUniverse, por
//     default, jamais opt-in: sao os pontos onde devs acabou de ser
//     sincronizada e ClickHouse + Postgres estao frescos e no processo.
//     NAO no orquestrador de ingestao: ali o mv_dev_totals esta stale (o
//     refresh roda no sync) e devs nao foi tocada — reconciliar stores
//     defasadas produziria alerta falso permanente.
//
//  7. TAMANHO DA AMOSTRA vs FATIA: quando a fatia CH tem MENOS devs que o
//     sample pedido, o sample e a fatia inteira (o LIMIT nao inventa linhas);
//     o log sempre diz quantos foram comparados dos solicitados.

import type { ClickHouseClient } from '@clickhouse/client';
import type { Pool } from 'pg';
import { MV_DEV_COMMITS_MONTHLY } from './mv.js';
import { MV_DEV_TOTALS } from './totals.js';

/** Tamanho da amostra por default (aceite #1). */
export const DEFAULT_RECONCILE_SAMPLE_SIZE = 10_000;

/** Limiar de divergencia relativa por default: 0,1% (aceite #3). */
export const DEFAULT_RECONCILE_THRESHOLD = 0.001;

/** Nome da variavel de ambiente do tamanho da amostra. */
export const RECONCILE_SAMPLE_SIZE_ENV = 'RECONCILE_SAMPLE_SIZE';
/** Nome da variavel de ambiente do limiar. */
export const RECONCILE_THRESHOLD_ENV = 'RECONCILE_THRESHOLD';

/** Metricas comparadas por dev (aceite #1 — as colunas que o sync copia). */
export type ReconcileMetric = 'commits_total' | 'commits_12m';

// ---------------------------------------------------------------------------
// Pure: divergencia relativa e fronteira (unit-testaveis sem rede)
// ---------------------------------------------------------------------------

/**
 * Divergencia relativa |actual - expected| / expected.
 *
 * expected = 0 (sem esperado no CH): 0 se atual tambem e 0, 100% (1) se o
 * atual divergiu — um valor no Postgres sem correspondencia na fonte nunca
 * passa em silencio. Ambos os lados sao contagens (inteiros >= 0, o dominio
 * que a fronteira do sync ja valida): entrada invalida e corrupcao, RangeError.
 */
export function relativeDivergence(actual: number, expected: number): number {
  if (!Number.isInteger(actual) || actual < 0) {
    throw new RangeError(`actual invalido: ${JSON.stringify(actual)} (esperado inteiro >= 0)`);
  }
  if (!Number.isInteger(expected) || expected < 0) {
    throw new RangeError(`expected invalido: ${JSON.stringify(expected)} (esperado inteiro >= 0)`);
  }
  if (expected === 0) {
    return actual === 0 ? 0 : 1;
  }
  return Math.abs(actual - expected) / expected;
}

/**
 * Fronteira do limiar (aceite #3): diverge somente se ESTRITAMENTE maior.
 * divergencia == limiar passa; +1 ulp depois falha. Limiar invalido e
 * corrupcao de config, RangeError.
 */
export function exceedsThreshold(divergence: number, threshold: number): boolean {
  if (!Number.isFinite(threshold) || threshold < 0) {
    throw new RangeError(`threshold invalido: ${JSON.stringify(threshold)} (esperado 0..1)`);
  }
  return divergence > threshold;
}

// ---------------------------------------------------------------------------
// Pure: classificacao do sample e das contagens
// ---------------------------------------------------------------------------

/** Par dev sampleado: valores do ClickHouse + registro do Postgres (se houver). */
export interface SamplePair {
  dev_id: number;
  /** Tem login no ClickHouse (dentro do contrato do sync GU-303). */
  hasLogin: boolean;
  chCommitsTotal: number;
  chCommits12m: number;
  /** null = dev com login SEM registro no Postgres (divergencia). */
  pg: { commitsTotal: number; commits12m: number } | null;
}

/** Um dev divergente, pronto para o registro de diagnostico (aceite #5). */
export interface DivergentDev {
  dev_id: number;
  /** 'missing_in_postgres' = dev com login que a fatia PG nao tem. */
  metric: ReconcileMetric | 'missing_in_postgres';
  expected: number;
  actual: number;
  divergence: number;
}

/** Agregado de UMA metrica sobre o sample. */
export interface MetricAggregate {
  /** Devs comparados na metrica (com login e presentes nos 2 lados). */
  compared: number;
  sumExpected: number;
  sumActual: number;
  /** |sumActual - sumExpected| / sumExpected (0 quando nada comparado). */
  divergence: number;
  /** Falha se o agregado OU qualquer dev da metrica estourou o limiar. */
  divergent: boolean;
}

export interface SampleStatistics {
  /** Devs lidos do ClickHouse (<= solicitado — sem limite, sem inventar). */
  sampled: number;
  /** Devs comparados (com login, presentes nos 2 lados). */
  compared: number;
  /** Criadores sem push (fora do contrato do sync) — contados, nunca silenciados. */
  withoutLogin: number;
  /** Devs com login ausentes do Postgres — divergencia 100% cada um. */
  missingInPostgres: number;
  perMetric: Record<ReconcileMetric, MetricAggregate>;
  /** Todos os devs divergentes (metricas + missing), para o registro. */
  divergentDevs: DivergentDev[];
  /** Falha se QUALQUER metrica ou missing estourou o limiar. */
  divergent: boolean;
}

function emptyAggregate(): MetricAggregate {
  return { compared: 0, sumExpected: 0, sumActual: 0, divergence: 0, divergent: false };
}

/**
 * Classifica o sample contra o limiar (puro). Regras:
 *  * sem login -> withoutLogin, fora da comparacao (contrato do sync).
 *  * com login sem registro no PG -> missingInPostgres + DivergentDev
 *    (esperado do CH, atual 0, divergencia 100%).
 *  * com login com registro -> comparacao por metrica; o dev entra em
 *    divergentDevs para CADA metrica que estourou o limiar isoladamente
 *    (o agregado nao mascara um dev maluco entre 10.000).
 */
export function classifySample(pairs: SamplePair[], threshold: number): SampleStatistics {
  const stats: SampleStatistics = {
    sampled: pairs.length,
    compared: 0,
    withoutLogin: 0,
    missingInPostgres: 0,
    perMetric: { commits_total: emptyAggregate(), commits_12m: emptyAggregate() },
    divergentDevs: [],
    divergent: false,
  };
  for (const pair of pairs) {
    if (!pair.hasLogin) {
      stats.withoutLogin += 1;
      continue;
    }
    if (pair.pg === null) {
      stats.missingInPostgres += 1;
      stats.divergentDevs.push({
        dev_id: pair.dev_id,
        metric: 'missing_in_postgres',
        expected: pair.chCommitsTotal,
        actual: 0,
        divergence: 1,
      });
      continue;
    }
    stats.compared += 1;
    for (const metric of ['commits_total', 'commits_12m'] as const) {
      const expected = metric === 'commits_total' ? pair.chCommitsTotal : pair.chCommits12m;
      const actual = metric === 'commits_total' ? pair.pg.commitsTotal : pair.pg.commits12m;
      const aggregate = stats.perMetric[metric];
      aggregate.compared += 1;
      aggregate.sumExpected += expected;
      aggregate.sumActual += actual;
      const divergence = relativeDivergence(actual, expected);
      if (exceedsThreshold(divergence, threshold)) {
        aggregate.divergent = true;
        stats.divergentDevs.push({ dev_id: pair.dev_id, metric, expected, actual, divergence });
      }
    }
  }
  for (const metric of ['commits_total', 'commits_12m'] as const) {
    const aggregate = stats.perMetric[metric];
    aggregate.divergence =
      aggregate.sumExpected === 0
        ? aggregate.sumActual === 0
          ? 0
          : 1
        : Math.abs(aggregate.sumActual - aggregate.sumExpected) / aggregate.sumExpected;
    if (exceedsThreshold(aggregate.divergence, threshold)) {
      aggregate.divergent = true;
    }
  }
  stats.divergent =
    stats.missingInPostgres > 0 ||
    stats.perMetric.commits_total.divergent ||
    stats.perMetric.commits_12m.divergent;
  return stats;
}

/** Comparacao de contagens totais (aceite #2) — pura. */
export interface CountsComparison {
  postgresDevs: number;
  clickHouseDevs: number;
  divergence: number;
  divergent: boolean;
}

export function compareCounts(postgresDevs: number, clickHouseDevs: number, threshold: number): CountsComparison {
  if (!Number.isInteger(postgresDevs) || postgresDevs < 0) {
    throw new RangeError(`postgresDevs invalido: ${JSON.stringify(postgresDevs)}`);
  }
  if (!Number.isInteger(clickHouseDevs) || clickHouseDevs < 0) {
    throw new RangeError(`clickHouseDevs invalido: ${JSON.stringify(clickHouseDevs)}`);
  }
  const divergence = relativeDivergence(postgresDevs, clickHouseDevs);
  return { postgresDevs, clickHouseDevs, divergence, divergent: exceedsThreshold(divergence, threshold) };
}

// ---------------------------------------------------------------------------
// SQL (constantes testaveis)
// ---------------------------------------------------------------------------

/**
 * Amostra pseudo-aleatoria deterministica (decisao 1): ordena a fatia inteira
 * por hash da PK e corta no LIMIT. Mesma fatia -> mesmo sample; o custo do
 * sort e a pegada de um teste por run (cadencia diaria), nao de um serviço.
 */
export const SAMPLE_SQL =
  `SELECT actor_id, commits_total, commits_12m ` +
  `FROM ${MV_DEV_TOTALS} ` +
  `ORDER BY cityHash64(actor_id) ` +
  `LIMIT {sampleSize:UInt32}`;

/** Logins dos ids do sample — a MESMA fonte de login que o sync usa (GU-303). */
export const SAMPLE_LOGINS_SQL =
  `SELECT actor_id, argMaxMerge(last_login) AS login ` +
  `FROM ${MV_DEV_COMMITS_MONTHLY} ` +
  `WHERE actor_id IN ({ids:Array(UInt32)}) ` +
  `GROUP BY actor_id`;

/** Registro do Postgres para os ids do sample (int8 serializa como texto). */
export const PG_LOOKUP_SQL =
  `SELECT dev_id::text, commits_total::text, commits_12m::text ` +
  `FROM devs WHERE dev_id = ANY($1)`;

/** Contagem do ClickHouse: UMA linha por actor em mv_dev_totals por construcao
 *  (refresh TRUNCATE + INSERT com GROUP BY actor_id) — count() ==
 *  count(distinct actor_id), o que o aceite #2 pede. */
export const CH_COUNT_SQL = `SELECT count() AS n FROM ${MV_DEV_TOTALS}`;

/** Contagem da fatia curada. */
export const PG_COUNT_SQL = `SELECT count(*)::text AS n FROM devs`;

/** Registro do run (migration 008). started_at/finished_at medem a execucao. */
export const INSERT_RUN_SQL = `
INSERT INTO reconcile_runs
  (status, threshold, sample_size, compared_devs, missing_in_postgres,
   without_login, pg_dev_count, ch_dev_count, counts_divergence,
   commits_total_divergence, commits_12m_divergence, divergent_rows,
   started_at, finished_at)
VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)
RETURNING run_id::text`;

/** Devs divergentes do run (unnest zipped por indice — arrays de tamanho igual). */
export const INSERT_DIVERGENCE_SQL = `
INSERT INTO reconcile_divergences
  (run_id, dev_id, metric, expected, actual, divergence)
SELECT $1, unnest($2::bigint[]), unnest($3::text[]), unnest($4::bigint[]),
       unnest($5::bigint[]), unnest($6::float8[])
ON CONFLICT (run_id, dev_id, metric) DO NOTHING`;

// ---------------------------------------------------------------------------
// Leitura dos stores
// ---------------------------------------------------------------------------

/** Amostra do ClickHouse (decisao 1). UInt64/32 de JSONEachRow vem como string. */
export async function sampleFromClickHouse(
  clickhouse: ClickHouseClient,
  sampleSize: number,
): Promise<Array<{ actor_id: string | number; commits_total: string | number; commits_12m: string | number }>> {
  const result = await clickhouse.query({
    query: SAMPLE_SQL,
    query_params: { sampleSize },
    format: 'JSONEachRow',
  });
  return result.json();
}

/** Login (presente/ausente) dos ids do sample, do proprio ClickHouse. */
export async function sampleLogins(
  clickhouse: ClickHouseClient,
  ids: number[],
): Promise<Map<number, string>> {
  const result = await clickhouse.query({
    query: SAMPLE_LOGINS_SQL,
    query_params: { ids },
    format: 'JSONEachRow',
  });
  const rows = await result.json<{ actor_id: string | number; login?: string }>();
  const logins = new Map<number, string>();
  for (const row of rows) {
    if (row.login !== undefined && row.login !== null) {
      logins.set(Number(row.actor_id), row.login);
    }
  }
  return logins;
}

/** Registros do Postgres para os ids do sample (ausente = fora do map). */
export async function lookupPostgresDevs(
  pool: Pool,
  ids: number[],
): Promise<Map<number, { commitsTotal: number; commits12m: number }>> {
  if (ids.length === 0) {
    return new Map();
  }
  const result = await pool.query<{
    dev_id: string;
    commits_total: string;
    commits_12m: string;
  }>(PG_LOOKUP_SQL, [ids]);
  const rows = new Map<number, { commitsTotal: number; commits12m: number }>();
  for (const row of result.rows) {
    rows.set(Number(row.dev_id), {
      commitsTotal: Number(row.commits_total),
      commits12m: Number(row.commits_12m),
    });
  }
  return rows;
}

/** Contagem do ClickHouse (aceite #2). */
export async function countClickHouseDevs(clickhouse: ClickHouseClient): Promise<number> {
  const result = await clickhouse.query({ query: CH_COUNT_SQL, format: 'JSONEachRow' });
  const rows = await result.json<{ n: string }>();
  return Number(rows[0]?.n ?? 0);
}

/** Contagem do Postgres (aceite #2). */
export async function countPostgresDevs(pool: Pool): Promise<number> {
  const result = await pool.query<{ n: string }>(PG_COUNT_SQL);
  return Number(result.rows[0]?.n ?? 0);
}

// ---------------------------------------------------------------------------
// Registro (migration 008) e formato do alerta
// ---------------------------------------------------------------------------

export interface ReconcileResult {
  threshold: number;
  sampleRequested: number;
  sample: SampleStatistics;
  counts: CountsComparison;
  /** true = nada estourou o limiar (contagens + sample). */
  passed: boolean;
  /** run_id em reconcile_runs (null se record=false ou o registro falhou). */
  recordedRunId: number | null;
  elapsedMs: number;
}

/**
 * Persiste o run + devs divergentes em transacao (aceite #5). Nunca lanca por
 * dados (unnest nunca falha aqui); falha de banco relanca — o chamador decide
 * se isso derruba o run (CLI standalone sim, auto-sync loga e segue).
 */
export async function recordReconcileRun(pool: Pool, result: ReconcileResult): Promise<number> {
  const startedAt = new Date(Date.now() - result.elapsedMs);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const run = await client.query<{ run_id: string }>(INSERT_RUN_SQL, [
      result.passed ? 'ok' : 'divergent',
      result.threshold,
      result.sampleRequested,
      result.sample.compared,
      result.sample.missingInPostgres,
      result.sample.withoutLogin,
      result.counts.postgresDevs,
      result.counts.clickHouseDevs,
      result.counts.divergence,
      result.sample.perMetric.commits_total.divergence,
      result.sample.perMetric.commits_12m.divergence,
      result.sample.divergentDevs.length,
      startedAt,
      new Date(),
    ]);
    const runId = Number(run.rows[0]?.run_id);
    if (result.sample.divergentDevs.length > 0) {
      await client.query(INSERT_DIVERGENCE_SQL, [
        runId,
        result.sample.divergentDevs.map((dev) => dev.dev_id),
        result.sample.divergentDevs.map((dev) => dev.metric),
        result.sample.divergentDevs.map((dev) => dev.expected),
        result.sample.divergentDevs.map((dev) => dev.actual),
        result.sample.divergentDevs.map((dev) => dev.divergence),
      ]);
    }
    await client.query('COMMIT');
    return runId;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

/** Relatorio legivel do run para o CLI/sync (contagens SEMPRE no log). */
export function formatReconcileReport(result: ReconcileResult): string {
  const sample = result.sample;
  const lines = [
    `${result.passed ? 'reconcile ok' : 'reconcile DIVERGENTE'} ` +
      `(limiar ${result.threshold}, ${result.elapsedMs}ms)`,
    `  contagens: pg=${result.counts.postgresDevs} ch=${result.counts.clickHouseDevs} ` +
      `(divergencia ${(result.counts.divergence * 100).toFixed(4)}%)`,
    `  amostra: ${sample.compared}/${sample.sampled} devs comparados ` +
      `(solicitados ${result.sampleRequested}; ${sample.withoutLogin} sem login fora do contrato; ` +
      `${sample.missingInPostgres} ausentes do postgres)`,
    `  commits_total: ${sample.perMetric.commits_total.divergence === 0 ? '0' : (sample.perMetric.commits_total.divergence * 100).toFixed(4)}% ` +
      `(sum ${sample.perMetric.commits_total.sumActual}/${sample.perMetric.commits_total.sumExpected})`,
    `  commits_12m:   ${sample.perMetric.commits_12m.divergence === 0 ? '0' : (sample.perMetric.commits_12m.divergence * 100).toFixed(4)}% ` +
      `(sum ${sample.perMetric.commits_12m.sumActual}/${sample.perMetric.commits_12m.sumExpected})`,
  ];
  if (result.sample.divergentDevs.length > 0) {
    const examples = result.sample.divergentDevs
      .slice(0, 5)
      .map((dev) => `dev ${dev.dev_id} ${dev.metric} esperado ${dev.expected} atual ${dev.actual} (${(dev.divergence * 100).toFixed(2)}%)`)
      .join('; ');
    lines.push(
      `  ALERTA: ${result.sample.divergentDevs.length} dev(s) divergente(s) — ${examples}` +
        (result.sample.divergentDevs.length > 5
          ? ` ... (todos registrados em reconcile_divergences, run ${result.recordedRunId})`
          : ` (registrados em reconcile_divergences, run ${result.recordedRunId})`),
    );
  }
  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// Fluxo principal
// ---------------------------------------------------------------------------

export interface ReconcileOptions {
  clickhouse: ClickHouseClient;
  pool: Pool;
  /** Default: RECONCILE_SAMPLE_SIZE env || 10.000 (aceite #1). */
  sampleSize?: number;
  /** Default: RECONCILE_THRESHOLD env || 0,001 = 0,1% (aceite #3). */
  threshold?: number;
  log?: (message: string) => void;
  /** Persistir o run + divergencias (default true; falso so para testes secos). */
  record?: boolean;
}

/** Env -> tamanho da amostra (RECONCILE_SAMPLE_SIZE), com validacao. */
export function reconcileSampleSizeFromEnv(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env[RECONCILE_SAMPLE_SIZE_ENV];
  if (raw === undefined || raw === '') {
    return DEFAULT_RECONCILE_SAMPLE_SIZE;
  }
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1) {
    throw new RangeError(
      `${RECONCILE_SAMPLE_SIZE_ENV} invalido: ${JSON.stringify(raw)} (esperado inteiro >= 1)`,
    );
  }
  return value;
}

/** Env -> limiar (RECONCILE_THRESHOLD), com validacao. */
export function reconcileThresholdFromEnv(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env[RECONCILE_THRESHOLD_ENV];
  if (raw === undefined || raw === '') {
    return DEFAULT_RECONCILE_THRESHOLD;
  }
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0 || value > 1) {
    throw new RangeError(
      `${RECONCILE_THRESHOLD_ENV} invalido: ${JSON.stringify(raw)} (esperado 0..1)`,
    );
  }
  return value;
}

/**
 * Executa a reconciliacao completa: contagens -> amostra (CH) -> logins ->
 * lookup (PG) -> classificacao -> registro + log. Falha de store relanca;
 * divergencia NUNCA lanca — ela passa no resultado (passed=false) e vira
 * alerta registrado (aceite #5).
 */
export async function runReconcile(options: ReconcileOptions): Promise<ReconcileResult> {
  const sampleSize = options.sampleSize ?? reconcileSampleSizeFromEnv();
  const threshold = options.threshold ?? reconcileThresholdFromEnv();
  if (!Number.isInteger(sampleSize) || sampleSize < 1) {
    throw new RangeError(`sampleSize invalido: ${sampleSize}`);
  }
  // exceedsThreshold valida threshold (0..infinito? nao: 0..1 no RangeError e
  // aqui o limite superior segue o mesmo contrato do env/CLI).
  if (!Number.isFinite(threshold) || threshold < 0 || threshold > 1) {
    throw new RangeError(`threshold invalido: ${JSON.stringify(threshold)} (esperado 0..1)`);
  }
  const log = options.log ?? (() => {});
  const startedAt = Date.now();

  const clickHouseDevs = await countClickHouseDevs(options.clickhouse);
  const postgresDevs = await countPostgresDevs(options.pool);
  log(
    `contagens: pg=${postgresDevs} devs, ch=${clickHouseDevs} ` +
      `(divergencia ${relativeDivergence(postgresDevs, clickHouseDevs).toFixed(6)})`,
  );

  const sampleRows = await sampleFromClickHouse(options.clickhouse, sampleSize);
  log(
    `amostra: ${sampleRows.length} devs lidos do ClickHouse (solicitados ${sampleSize}; ` +
      `fonte tem ${clickHouseDevs})`,
  );
  const ids = sampleRows.map((row) => Number(row.actor_id));
  const logins = await sampleLogins(options.clickhouse, ids);
  const pgRows = await lookupPostgresDevs(options.pool, ids);

  const pairs: SamplePair[] = sampleRows.map((row) => {
    const devId = Number(row.actor_id);
    const pg = pgRows.get(devId);
    return {
      dev_id: devId,
      hasLogin: logins.has(devId),
      chCommitsTotal: Number(row.commits_total),
      chCommits12m: Number(row.commits_12m),
      pg: pg === undefined ? null : { commitsTotal: pg.commitsTotal, commits12m: pg.commits12m },
    };
  });

  const sample = classifySample(pairs, threshold);
  const counts = compareCounts(postgresDevs, clickHouseDevs, threshold);
  const result: ReconcileResult = {
    threshold,
    sampleRequested: sampleSize,
    sample,
    counts,
    passed: !counts.divergent && !sample.divergent,
    recordedRunId: null,
    elapsedMs: Date.now() - startedAt,
  };

  if (options.record !== false) {
    try {
      result.recordedRunId = await recordReconcileRun(options.pool, result);
      log(`run ${result.recordedRunId} registrado em reconcile_runs (status ${result.passed ? 'ok' : 'divergent'})`);
    } catch (error) {
      // Registro e auditoria; falhar o registro nao muda a medicao. Log alto e
      // o run segue — o proximo run registra. (regra 6: nada de silencio.)
      log(
        `aviso: registro do run nao persistido: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  return result;
}