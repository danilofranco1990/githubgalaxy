// Sync de dev_metrics_monthly (ClickHouse -> Postgres) — GU-304 (L3): o
// historico mensal de commits por dev (12 meses rolantes + mes corrente),
// a partir de mv_dev_commits_monthly, com rotacao de particoes ao fim
// (migration 005 — DROP PARTITION alem de 12 meses, nunca DELETE).
//
// DECISOES CENTRAIS:
//
//  1. FONTE: mv_dev_commits_monthly (GU-105). SummingMergeTree: partes nao
//     mergeadas podem duplicar linhas do mesmo grupo — a leitura consolida com
//     GROUP BY actor_id, month + sum(commits), nunca leitura crua. Paginacao
//     por keyset sobre a tupla (actor_id, month) — a chave de ordenacao da MV
//     (a mesma mecanica de cursor do sync de devs/repos, mas em 2 colunas).
//
//  2. JANELA: [ref - 12 meses, ref] — o mes corrente (toYYYYMM(now()) no
//     ClickHouse, relogio do proprio pipeline) mais os 12 meses rolantes =
//     exatamente as 13 particoes que rotate_dev_metrics_monthly provis e
//     mantem (migration 005; aceite "so os 12 meses rolantes" = a janela de
//     retencao inteira). A referencia e calculada UMA vez e usada tanto no
//     filtro da fonte quanto na rotacao — uma unica fonte de verdade para a
//     janela (evita a divergencia de relogio local vs UTC na virada do mes).
//
//  3. SEM STAGE PERSISTENTE — por construcao convergente: cada pagina e um
//     UPSERT por (dev_id, month) (ON CONFLICT DO UPDATE), nunca um append, e
//     cada run bem-sucedido REESCREVE a janela inteira. Um crash no meio deixa
//     a janela parcial, mas o run seguinte re-upserta cada (dev_id, month) da
//     janela completa — nao existe caminho para duplicacao nem para valor
//     defasado permanente; a rotacao so roda no run completo. Diferente do
//     sync de devs/repos, nao ha mark para garantir: a fonte da janela e
//     exatamente o que a tabela deve conter ao fim de qualquer run completo.
//
//  4. ROTACAO AO FIM: SELECT rotate_dev_metrics_monthly(p_reference) — o
//     mes corrente (1o dia). DROP PARTITION das particoes fora da janela,
//     O(1) em dados (nunca DELETE de ~360M linhas — migration 005).
//
//  5. CONTAGENS EM pipeline_runs (stage 'sync-metrics', target
//     'dev_metrics_monthly'): lidos = linhas (dev, month) lidas do ClickHouse;
//     inseridos = pares novos; atualizados = pares ja existentes reescritos;
//     marcados/sem_login/unresolved = 0 (nao se aplicam). rows = lidos.
//
//  6. VALIDACAO DE DOMINIO NA FRONTEIRA (padrao GU-303): commits e inteiro >=
//     0 no dominio INT32 (a coluna e INT); corrompido LANCA com o par
//     (dev_id, month) — a lente Ascensao confia nesta fronteira.

import type { ClickHouseClient } from '@clickhouse/client';
import type { PoolClient } from 'pg';
import { MV_DEV_COMMITS_MONTHLY } from './mv.js';

/** Stage + target do run em pipeline_runs (padrao GU-303). */
export const SYNC_METRICS_STAGE = 'sync-metrics';
export const SYNC_METRICS_TARGET = 'dev_metrics_monthly';

/** Tamanho da pagina de leitura (memoria por pagina fica bounded). */
export const SYNC_METRICS_PAGE_SIZE = 50_000;

/** Janela rolante em meses (12 anteriores + mes corrente = 13 particoes). */
export const METRICS_WINDOW_MONTHS = 12;

/** Linha raw do ClickHouse (JSONEachRow: UInt64/32 serializam como string). */
export interface MetricsRowRaw {
  actor_id: string | number;
  month: string | number;
  commits: string | number;
}

/** Contagens do run (persistidas em pipeline_runs). */
export interface SyncMetricsResult {
  lidos: number;
  inseridos: number;
  atualizados: number;
  marcados: number;
  semLogin: number;
  unresolved: number;
  /** mes de referencia da janela (toYYYYMM). */
  refMonth: number;
  /** Meses varridos: [windowStart..refMonth]. */
  windowStart: number;
  windowEnd: number;
  elapsedMs: number;
}

export interface SyncMetricsOptions {
  clickhouse: ClickHouseClient;
  pool: {
    connect(): Promise<PoolClient>;
  };
  pageSize?: number;
  refMonth?: number;
  log?: (message: string) => void;
}

// ---------------------------------------------------------------------------
// Pure: janela e validacao
// ---------------------------------------------------------------------------

/**
 * Inicio da janela de 13 meses (ref - 12): aritmetica de meses REAL (nunca
 * base-100 — subtrair 100 de 202607 daria 201507, 11 anos). Ex.: ref 202607
 * -> 202507 (meses 202507..202607, 13 inclusivos).
 */
export function metricsWindowStartMonth(refMonth: number): number {
  if (!Number.isInteger(refMonth) || refMonth < 1) {
    throw new RangeError(`refMonth invalido: ${refMonth}`);
  }
  const year = Math.floor(refMonth / 100);
  const month = refMonth % 100;
  if (month < 1 || month > 12) {
    throw new RangeError(`refMonth invalido: ${refMonth}`);
  }
  const totalMonths = year * 12 + (month - 1) - METRICS_WINDOW_MONTHS;
  const startYear = Math.floor(totalMonths / 12);
  const startMonth = (totalMonths % 12) + 1;
  return startYear * 100 + startMonth;
}

/** 'YYYYMM' -> 'YYYY-MM-01' (primeiro dia do mes, formato DATE do Postgres). */
export function monthKeyToFirstDay(monthKey: number): string {
  const year = Math.floor(monthKey / 100);
  const month = monthKey % 100;
  return `${year}-${String(month).padStart(2, '0')}-01`;
}

/** Mes de referencia: o mes corrente do relogio do ClickHouse (UTC). */
export const REF_MONTH_SQL = 'SELECT toYYYYMM(now()) AS ref';

function toNonNegativeInteger(value: string | number, field: string): number {
  const number = typeof value === 'string' ? Number(value) : value;
  if (!Number.isInteger(number) || number < 0) {
    throw new TypeError(
      `valor corrompido em ${field}: ${JSON.stringify(value)} ` +
        `(esperado inteiro >= 0) — build abortado, nunca metrica inventada`,
    );
  }
  return number;
}

/** Valida e normaliza uma linha de mv_dev_commits_monthly (janela ja filtrada). */
export function normalizeMetricsRow(raw: MetricsRowRaw): {
  dev_id: number;
  monthKey: number;
  commits: number;
} {
  const devId = toNonNegativeInteger(raw.actor_id, 'actor_id');
  if (!Number.isInteger(devId) || devId < 1 || devId > 4_294_967_295) {
    throw new TypeError(
      `valor corrompido em actor_id: ${JSON.stringify(raw.actor_id)} ` +
        `(esperado u32 em 1..4294967295) — build abortado, nunca metrica inventada`,
    );
  }
  const monthKey = toNonNegativeInteger(raw.month, `month do dev ${devId}`);
  if (monthKey < 1) {
    throw new TypeError(`valor corrompido em month do dev ${devId}: ${JSON.stringify(raw.month)}`);
  }
  const commits = toNonNegativeInteger(raw.commits, `commits de (${devId}, ${monthKey})`);
  if (commits > 2_147_483_647) {
    throw new TypeError(
      `commits fora do dominio INT32 em (${devId}, ${monthKey}): ${JSON.stringify(raw.commits)} ` +
        `— build abortado, nunca mes inventado`,
    );
  }
  return { dev_id: devId, monthKey, commits };
}

// ---------------------------------------------------------------------------
// SQL (constantes testaveis)
// ---------------------------------------------------------------------------

/**
 * Pagina do keyset sobre a tupla (actor_id, month) com consolidacao de
 * SummingMergeTree (sum + GROUP BY). WHERE month na janela para o filtro
 * temporal ser aplicado ANTES da pagina (e o sync nunca le fora da janela).
 */
export const METRICS_PAGE_SQL = `
SELECT actor_id, month, sum(commits) AS commits
FROM ${MV_DEV_COMMITS_MONTHLY}
WHERE month >= {windowStart:UInt32}
  AND month <= {refMonth:UInt32}
  AND (actor_id, month) > ({cursorId:UInt32}, {cursorMonth:UInt32})
GROUP BY actor_id, month
ORDER BY actor_id, month
LIMIT {pageSize:UInt32}`;

/** Upsert de uma pagina (unnest zipped — tamanhos iguais por pagina). */
export const UPSERT_METRICS_SQL = `
INSERT INTO dev_metrics_monthly (dev_id, month, commits)
SELECT unnest($1::bigint[]), unnest($2::date[]), unnest($3::int[])
ON CONFLICT (dev_id, month) DO UPDATE SET commits = EXCLUDED.commits`;

/** Contagem de pares ja existentes da pagina (distingue inserido de atualizado). */
export const COUNT_EXISTING_METRICS_SQL = `
SELECT count(*)::text AS existing
FROM dev_metrics_monthly d
JOIN unnest($1::bigint[], $2::date[]) AS p(dev_id, month)
  ON p.dev_id = d.dev_id AND p.month = d.month`;

/** Rotacao ao fim do run: DROP PARTITION alem de 12 meses (migration 005). */
export const ROTATE_SQL = 'SELECT * FROM rotate_dev_metrics_monthly($1::date)';

// ---------------------------------------------------------------------------
// Fluxo principal
// ---------------------------------------------------------------------------

export async function syncMetrics(options: SyncMetricsOptions): Promise<SyncMetricsResult> {
  const pageSize = options.pageSize ?? SYNC_METRICS_PAGE_SIZE;
  if (!Number.isInteger(pageSize) || pageSize < 1) {
    throw new RangeError(`pageSize invalido: ${pageSize}`);
  }
  const log = options.log ?? (() => {});
  const startedAt = Date.now();
  const runStartedAt = new Date();

  let refMonth = options.refMonth;
  if (refMonth === undefined) {
    const refResult = await options.clickhouse.query({ query: REF_MONTH_SQL, format: 'JSONEachRow' });
    const refRows = await refResult.json<{ ref: string }>();
    refMonth = Number(refRows[0]?.ref ?? 0);
    if (!Number.isInteger(refMonth) || refMonth < 1) {
      throw new TypeError(
        `refMonth corrompido vindo do ClickHouse: ${JSON.stringify(refRows[0]?.ref)}`,
      );
    }
  }
  const windowStart = metricsWindowStartMonth(refMonth);
  const windowEnd = refMonth;
  log(`janela de metricas: ${windowStart}..${windowEnd} (${METRICS_WINDOW_MONTHS + 1} meses)`);

  const client = await options.pool.connect();
  try {
    await client.query(
      `INSERT INTO pipeline_runs (stage, target, status, rows, started_at)
       VALUES ($1, $2, 'running', 0, $3)
       ON CONFLICT (stage, target) DO UPDATE SET
         status = 'running', rows = 0, error = NULL, finished_at = NULL,
         started_at = EXCLUDED.started_at`,
      [SYNC_METRICS_STAGE, SYNC_METRICS_TARGET, runStartedAt],
    );

    let lidos = 0;
    let inseridos = 0;
    let atualizados = 0;
    let cursorId = 0;
    let cursorMonth = 0;

    for (;;) {
      const pageResult = await options.clickhouse.query({
        query: METRICS_PAGE_SQL,
        query_params: {
          windowStart,
          refMonth: windowEnd,
          cursorId,
          cursorMonth,
          pageSize,
        },
        format: 'JSONEachRow',
      });
      const rows = await pageResult.json<MetricsRowRaw>();
      if (rows.length === 0) {
        break;
      }

      const devIds: number[] = [];
      const monthKeys: number[] = [];
      const commits: number[] = [];
      let pageLidos = 0;
      let pageMaxId = cursorId;
      let pageMaxMonth = cursorMonth;
      for (const raw of rows) {
        const row = normalizeMetricsRow(raw);
        devIds.push(row.dev_id);
        monthKeys.push(row.monthKey);
        commits.push(row.commits);
        pageLidos += 1;
        pageMaxId = Math.max(pageMaxId, row.dev_id);
        pageMaxMonth = Math.max(pageMaxMonth, row.monthKey);
      }

      // Pagina -> upsert na tabela servida (convergente — decisao 3).
      const dates = monthKeys.map((monthKey) => monthKeyToFirstDay(monthKey));
      const existingResult = await client.query<{ existing: string }>(
        COUNT_EXISTING_METRICS_SQL,
        [devIds, dates],
      );
      const existing = Number(existingResult.rows[0]?.existing ?? 0);
      inseridos += Math.max(0, pageLidos - existing);
      atualizados += Math.min(existing, pageLidos);
      await client.query(UPSERT_METRICS_SQL, [devIds, dates, commits]);

      lidos += pageLidos;
      cursorId = pageMaxId;
      cursorMonth = pageMaxMonth;
      log(
        `pagina completa: ${pageLidos} lidos (${lidos} acumulados), cursor (${cursorId}, ${cursorMonth})`,
      );
    }

    // Rotacao ao fim do run completo (aceite #6): DROP PARTITION fora da janela.
    const rotateResult = await client.query<{ created: string[]; dropped: string[] }>(ROTATE_SQL, [
      monthKeyToFirstDay(refMonth),
    ]);
    const rotate = rotateResult.rows[0];
    if (rotate !== undefined && (rotate.created.length > 0 || rotate.dropped.length > 0)) {
      log(
        `rotacao: criadas ${rotate.created.join(', ') || 'nenhuma'}, ` +
          `dropadas ${rotate.dropped.join(', ') || 'nenhuma'}`,
      );
    }

    await client.query(
      `INSERT INTO pipeline_runs
         (stage, target, status, rows, started_at, finished_at, error,
          lidos, inseridos, atualizados, marcados, sem_login, unresolved)
       VALUES ($1, $2, 'done', $3, $4, now(), NULL, $5, $6, $7, 0, 0, 0)
       ON CONFLICT (stage, target) DO UPDATE SET
         status = 'done',
         rows = EXCLUDED.rows,
         finished_at = now(),
         error = NULL,
         started_at = EXCLUDED.started_at,
         lidos = EXCLUDED.lidos,
         inseridos = EXCLUDED.inseridos,
         atualizados = EXCLUDED.atualizados,
         marcados = 0,
         sem_login = 0,
         unresolved = 0`,
      [
        SYNC_METRICS_STAGE,
        SYNC_METRICS_TARGET,
        lidos,
        runStartedAt,
        lidos,
        inseridos,
        atualizados,
      ],
    );
    log(
      `sync de metricas concluido: ${lidos} lidos, ${inseridos} inseridos, ` +
        `${atualizados} atualizados (janela ${windowStart}..${windowEnd})`,
    );
    return {
      lidos,
      inseridos,
      atualizados,
      marcados: 0,
      semLogin: 0,
      unresolved: 0,
      refMonth,
      windowStart,
      windowEnd,
      elapsedMs: Date.now() - startedAt,
    };
  } finally {
    client.release();
  }
}
