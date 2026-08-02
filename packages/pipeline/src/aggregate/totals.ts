// mv_dev_totals — totais correntes por dev (GU-107).
//
// Diferente das MVs irmais (mv_dev_commits_monthly, mv_dev_language_monthly,
// mv_repo_stars), que sao disparadas por INSERT e somam monotonamente, esta
// e uma tabela MATERIALIZADA POR REFRESH: o refresh recomputa do zero a cada
// build L3 (GU-303 chama refreshDevTotals no inicio do sync para o Postgres).
//
// Por que refresh e nao MV incremental:
//  * commits_12m (janela rolante de 12 meses) nao cabe em MV incremental — o
//    mes antigo nunca expira e o acumulado cresceria sem limite (num backfill
//    completo, commits_12m viraria commits_total para todo dev). So e exata
//    com os dados completos em maos, a cada refresh.
//  * stars_received exige o mapa repo -> criador (CreateEvent) + join com
//    mv_repo_stars — indisponivel por bloco de INSERT; join por bloco com
//    tabela completa inviabilizaria a ingestao.
//  * repos_count cumulativo (uniqExact de repos distintos) idem.
// Ver o header de infra/clickhouse/mv_dev_totals.sql para as decisoes.
//
// A atomicidade do refresh usa EXCHANGE TABLES: o leitor (GU-303) nunca ve a
// tabela vazia nem meio-atualizada — refresh que falha deixa a versao anterior
// servida e a excecao relanca (build L3 falha alto, nunca estado parcial em
// silencio).

import type { ClickHouseClient } from '@clickhouse/client';

/** Tabela servida (leitura de GU-303/GU-305). */
export const MV_DEV_TOTALS = 'mv_dev_totals';
/** Tabua de trabalho do refresh (EXCHANGE TABLES exige estrutura identica). */
export const MV_DEV_TOTALS_STAGE = 'mv_dev_totals_stage';

/** Janela rolante de commits_12m, em meses. */
export const TOTALS_WINDOW_MONTHS = 12;

export interface DevTotalsRefreshResult {
  /** Linhas (devs) na tabela apos o refresh. */
  devs: number;
  /** Tempo total do refresh em ms (TRUNCATE + INSERT + EXCHANGE + count). */
  elapsedMs: number;
}

/**
 * Inicio da janela no formato toYYYYMM: o mes `maxMonth` menos (window-1) meses.
 * Aritmetica de meses REAL (nao base-100: subtrair 100 de 202607 daria 201507,
 * 11 anos, nao 11 meses). Ex.: maxMonth 202607 com janela de 12 meses -> 202508
 * (meses 202508..202607, 12 meses inclusivos).
 */
export function windowStartMonth(maxMonth: number): number {
  const year = Math.floor(maxMonth / 100);
  const month = maxMonth % 100;
  const totalMonths = year * 12 + (month - 1) - (TOTALS_WINDOW_MONTHS - 1);
  const startYear = Math.floor(totalMonths / 12);
  const startMonth = (totalMonths % 12) + 1;
  return startYear * 100 + startMonth;
}

/**
 * SQL do refresh: recomputa os totais por dev a partir das MVs irmais
 * (commits_total/commits_12m de mv_dev_commits_monthly, repos_count de
 * mv_dev_language_monthly, stars_received de mv_repo_stars + criacao via
 * CreateEvent ref='') e da base pushers UNION DISTINCT criadores.
 *
 * A janela de 12 meses ancora no ultimo mes com push (max(month) de
 * mv_dev_commits_monthly) — em producao coincide com o mes corrente; ver
 * header do DDL para a nota honesta.
 */
export const REFRESH_DEV_TOTALS_SQL = `
INSERT INTO ${MV_DEV_TOTALS_STAGE}
SELECT
    a.actor_id,
    coalesce(c.commits_total, 0) AS commits_total,
    coalesce(c.commits_12m, 0) AS commits_12m,
    coalesce(r.repos_count, 0) AS repos_count,
    coalesce(s.stars_received, 0) AS stars_received
FROM
(
    SELECT actor_id FROM mv_dev_commits_monthly GROUP BY actor_id
    UNION DISTINCT
    SELECT actor_id FROM events_raw WHERE event_type = 'CreateEvent' AND ref = '' GROUP BY actor_id
) AS a
LEFT JOIN
(
    SELECT
        g.actor_id AS actor_id,
        sum(g.commits) AS commits_total,
        sumIf(g.commits, g.month >= toYYYYMM(w.window_start)) AS commits_12m
    FROM mv_dev_commits_monthly AS g
    CROSS JOIN (
        SELECT toDate(toString(max(month) * 100 + 1), '%Y%m%d') - INTERVAL ${TOTALS_WINDOW_MONTHS - 1} MONTH AS window_start
        FROM mv_dev_commits_monthly
    ) AS w
    GROUP BY g.actor_id
) AS c ON c.actor_id = a.actor_id
LEFT JOIN
(
    SELECT actor_id, uniqExact(repo_id) AS repos_count
    FROM mv_dev_language_monthly
    GROUP BY actor_id
) AS r ON r.actor_id = a.actor_id
LEFT JOIN
(
    SELECT
        creator.actor_id AS actor_id,
        sum(star.stars) AS stars_received
    FROM
    (
        SELECT DISTINCT actor_id, repo_id
        FROM events_raw
        WHERE event_type = 'CreateEvent' AND ref = ''
    ) AS creator
    LEFT JOIN mv_repo_stars AS star ON star.repo_id = creator.repo_id
    GROUP BY creator.actor_id
) AS s ON s.actor_id = a.actor_id
`;

/**
 * Recompoe mv_dev_totals do zero. Executar na cadencia L3 (build diario),
 * ANTES do sync ClickHouse -> Postgres (GU-303).
 *
 * Sequencia atomica: TRUNCATE da stage (heranca de run anterior abortado),
 * INSERT SELECT completo, EXCHANGE TABLES (troca os nomes atomicamente — o
 * leitor nunca ve tabela vazia), TRUNCATE da stage (agora a tabela velha).
 * Falha em qualquer passo relanca: o build L3 aborta com a versao anterior
 * intacta na tabela servida.
 */
export async function refreshDevTotals(
  clickhouse: ClickHouseClient,
  log: (message: string) => void,
): Promise<DevTotalsRefreshResult> {
  const startedAt = Date.now();

  await clickhouse.command({ query: `TRUNCATE TABLE ${MV_DEV_TOTALS_STAGE}` });
  await clickhouse.command({ query: REFRESH_DEV_TOTALS_SQL });
  await clickhouse.command({
    query: `EXCHANGE TABLES ${MV_DEV_TOTALS} AND ${MV_DEV_TOTALS_STAGE}`,
  });
  await clickhouse.command({ query: `TRUNCATE TABLE ${MV_DEV_TOTALS_STAGE}` });

  const result = await clickhouse.query({
    query: `SELECT count() AS devs FROM ${MV_DEV_TOTALS}`,
    format: 'JSONEachRow',
  });
  const rows = await result.json<{ devs: string }>();
  const devs = Number(rows[0]?.devs ?? 0);

  const elapsedMs = Date.now() - startedAt;
  log(`${MV_DEV_TOTALS}: ${devs} devs recomputados em ${elapsedMs}ms`);
  return { devs, elapsedMs };
}
