// Cobertura de linguagem e gate de release (GU-205, Fase 2 do
// ADR-atribuicao-de-linguagem).
//
//   language_coverage_pct = commits em repos com language resolvida / commits
//   totais na janela de 24 meses (mesmo recorte do ranking de GU-201:
//   month >= toYYYYMM(now() - INTERVAL 24 MONTH) — manter a razao coerente com
//   a fila que o worker consome).
//
// Por que a razao e em COMMITS e nao em repos (ADR, secao 'Cobertura'):
//   a distribuicao de eventos e fortemente concentrada; o orcamento de API do
//   worker gasta onde cada request compra mais commits. A cobertura e o quanto
//   da MASSA de commits cai em repos com linguagem conhecida — um repo pequeno
//   resolvido vale o que os seus commits valem.
//
// Como e calculada (fonte dividida entre dois bancos):
//   * Commits por repo na janela moram no ClickHouse (mv_repo_commits_monthly).
//   * A resolucao de linguagem mora no Postgres (repo_languages).
//   O join nao existe em banco nenhum: a cobertura le os repos resolvidos do
//   Postgres e soma os seus commits na MV em chunks de `repo_id IN (...)` —
//   a MV e SummingMergeTree ORDER BY (repo_id, month), o filtro usa a chave
//   primaria e cada chunk custa milissegundos (mesma tecnica da etapa 2 do
//   ranking, medida em GU-201). Nada e amostrado: chunk vazio de repos com 0
//   commits na janela simplesmente nao devolve linha.
//
// Honestidade da metrica (ADR-20260802-re-sourcing-commits):
//   PushEvents do formato novo (>= ~2025-11) nao carregam distinct_size:
//   commits soma 0 na janela recente. coverage_pct e o calculo dos commits
//   DISPONIVEIS e vira NULL quando commits_total = 0 — nunca um numero
//   fabricado. O status da metrica de commits ('complete'|'partial'|
//   'unavailable') e o do GU-109 (commitCoverageFromRuns) e o gate so passa
//   com 'complete': com 'partial'/'unavailable' o build ABORTA com erro claro
//   em vez de publicar "85% maquiado" (decisao A/3 do ADR re-sourcing).
//
// O gate (assertLanguageCoverageGate) e uma funcao pura e reusavel: o
// build-universe (GU-605) chama computar + assertar antes de publicar.

import type { ClickHouseClient } from '@clickhouse/client';
import type { Pool } from 'pg';
import { commitCoverageFromRuns, type CommitCoverageStatus } from '../aggregate/coverage.js';
import { MV_REPO_COMMITS, RANKING_WINDOW_MONTHS, monthStartForWindow } from './ranking.js';

/** Limiar do gate de release (ADR-atribuicao: >= 85%). */
export const DEFAULT_COVERAGE_THRESHOLD_PCT = 85;

/** Tamanho do chunk de repo_id IN (...) levado ao ClickHouse. */
export const DEFAULT_RESOLVED_CHUNK_SIZE = 10_000;

/** Linha do breakdown por linguagem candidata (criterio #2). */
export interface LanguageCoverageByLanguage {
  language: string;
  commits: number;
  pushes: number;
}

/** Relatorio completo da cobertura de linguagem na janela. */
export interface LanguageCoverageReport {
  /** 'YYYY-MM' do mes-limite inferior da janela (incluso). */
  window_start: string;
  /** 'YYYY-MM' do mes atual (incluso — bias do recorte mensal, GU-201). */
  window_end: string;
  window_months: number;
  /** Commits na janela (soma de push_distinct_size) — 0 no formato novo. */
  commits_total: number;
  /** Commits dos repos com language resolvida na janela. */
  commits_resolved: number;
  commits_unresolved: number;
  /**
   * commits_resolved / commits_total * 100, 2 casas. NULL quando a metrica de
   * commits esta indisponivel na janela (commits_total = 0) — nunca inventado.
   */
  coverage_pct: number | null;
  /** PushEvents na janela (peso sempre disponivel, para observabilidade). */
  pushes_total: number;
  pushes_resolved: number;
  /** Apenas linguagens com commits > 0 na janela (as demais reportam 0). */
  by_language: LanguageCoverageByLanguage[];
  /** Repos em repo_languages com language resolvida (progresso cru do GU-204). */
  repos_resolved_with_language: number;
  /** Status da metrica de commits no checkpoint de ingestao (GU-109). */
  commit_metric_status: CommitCoverageStatus;
}

export interface ComputeLanguageCoverageOptions {
  clickhouse: ClickHouseClient;
  pool: Pool;
  windowMonths?: number;
  resolvedChunkSize?: number;
  now?: () => Date;
  log?: (message: string) => void;
}

/** Linha crua do total da janela (JSONEachRow: UInt64 serializa como string). */
interface TotalsRow {
  commits_total: string | number;
  pushes_total: string | number;
}

/** Linha crua de um chunk da MV (soma por repo). */
interface ChunkRow {
  repo_id: string | number;
  commits: string | number;
  pushes: string | number;
}

/**
 * Calcula a cobertura de linguagem na janela de 24 meses.
 *
 * Nada e amostrado nem truncado: o conjunto de repos resolvidos e varrido
 * inteiro, em chunks logados (regra 6 — progresso honesto).
 */
export async function computeLanguageCoverage(
  opts: ComputeLanguageCoverageOptions,
): Promise<LanguageCoverageReport> {
  const windowMonths = opts.windowMonths ?? RANKING_WINDOW_MONTHS;
  const chunkSize = opts.resolvedChunkSize ?? DEFAULT_RESOLVED_CHUNK_SIZE;
  const now = opts.now ?? (() => new Date());
  const log = opts.log ?? (() => {});
  if (!Number.isInteger(chunkSize) || chunkSize < 1) {
    throw new RangeError(`resolvedChunkSize invalido: ${chunkSize}`);
  }
  const monthStart = monthStartForWindow(windowMonths, now());
  const windowEnd = now().getUTCFullYear() * 100 + (now().getUTCMonth() + 1);

  // 1) Totais da janela: uma linha agregada da MV.
  const totalsResult = await opts.clickhouse.query({
    query:
      `SELECT sum(commits) AS commits_total, sum(pushes) AS pushes_total ` +
      `FROM ${MV_REPO_COMMITS} ` +
      `WHERE month >= {monthStart:UInt32}`,
    query_params: { monthStart },
    format: 'JSONEachRow',
  });
  const totalsRaw = (await totalsResult.json<TotalsRow>()).map((row) => ({
    commits_total: Number(row.commits_total),
    pushes_total: Number(row.pushes_total),
  }));
  const totals = totalsRaw[0] ?? { commits_total: 0, pushes_total: 0 };

  // 2) Repos resolvidos com linguagem (cache permanente do GU-204).
  const resolvedResult = await opts.pool.query<{ repo_id: string | number; language: string }>(
    `SELECT repo_id, language FROM repo_languages WHERE language IS NOT NULL ORDER BY repo_id`,
  );
  const languageByRepo = new Map<number, string>();
  for (const row of resolvedResult.rows) {
    languageByRepo.set(Number(row.repo_id), row.language);
  }

  // 3) Commits dos repos resolvidos, em chunks de IN na MV.
  let commitsResolved = 0;
  let pushesResolved = 0;
  const byLanguage = new Map<string, { commits: number; pushes: number }>();
  const repoIds = [...languageByRepo.keys()];
  const chunks = Math.ceil(repoIds.length / chunkSize);
  for (let i = 0; i < repoIds.length; i += chunkSize) {
    const ids = repoIds.slice(i, i + chunkSize);
    const chunkResult = await opts.clickhouse.query({
      query:
        `SELECT repo_id, sum(commits) AS commits, sum(pushes) AS pushes ` +
        `FROM ${MV_REPO_COMMITS} ` +
        `WHERE month >= {monthStart:UInt32} AND repo_id IN ({ids:Array(UInt32)}) ` +
        `GROUP BY repo_id`,
      query_params: { monthStart, ids },
      format: 'JSONEachRow',
    });
    const rows = await chunkResult.json<ChunkRow>();
    for (const row of rows) {
      const repoId = Number(row.repo_id);
      const language = languageByRepo.get(repoId);
      const commits = Number(row.commits);
      const pushes = Number(row.pushes);
      commitsResolved += commits;
      pushesResolved += pushes;
      if (language !== undefined) {
        const acc = byLanguage.get(language) ?? { commits: 0, pushes: 0 };
        acc.commits += commits;
        acc.pushes += pushes;
        byLanguage.set(language, acc);
      }
    }
    log(`chunk ${i / chunkSize + 1}/${chunks}: ${ids.length} repos, +${rows.length} com commits`);
  }

  // 4) Status da metrica de commits (mecanismo do GU-109, mesmo pool).
  const commitCoverage = await commitCoverageFromRuns(opts.pool);

  const commitsTotal = totals.commits_total;
  const coveragePct =
    commitsTotal > 0 ? Math.round((commitsResolved / commitsTotal) * 10_000) / 100 : null;

  const byLanguageSorted = [...byLanguage.entries()]
    .map(([language, sums]) => ({ language, ...sums }))
    .sort((a, b) => b.commits - a.commits || (a.language < b.language ? -1 : a.language > b.language ? 1 : 0));

  return {
    window_start: `${Math.floor(monthStart / 100)}-${String(monthStart % 100).padStart(2, '0')}`,
    window_end: `${Math.floor(windowEnd / 100)}-${String(windowEnd % 100).padStart(2, '0')}`,
    window_months: windowMonths,
    commits_total: commitsTotal,
    commits_resolved: commitsResolved,
    commits_unresolved: commitsTotal - commitsResolved,
    coverage_pct: coveragePct,
    pushes_total: totals.pushes_total,
    pushes_resolved: pushesResolved,
    by_language: byLanguageSorted,
    repos_resolved_with_language: repoIds.length,
    commit_metric_status: commitCoverage.status,
  };
}

/** Erro do gate: mensagem clara para quem opera o build (criterio #5). */
export class CoverageGateError extends Error {}

export interface LanguageCoverageGateOptions {
  thresholdPct?: number;
  /** false desliga a exigencia de metrica completa (uso interno/testes). */
  requireCompleteCommitMetric?: boolean;
}

/**
 * Gate de release: lanca CoverageGateError com erro claro quando o universo
 * nao pode ser publicado com galaxias honestas.
 *
 *   * metrica de commits != 'complete' -> NAO VERIFICADO (ADR re-sourcing: o
 *     gate nunca passa com "85% maquiado" sobre a janela sem contagem);
 *   * coverage_pct == null                  -> NAO VERIFICADO;
 *   * coverage_pct < threshold              -> REPROVADO, com os numeros.
 *
 * Sem lanco: PASS. Funcao pura sobre o relatorio — o build-universe (GU-605)
 * a chama com o relatorio computado antes de publicar.
 */
export function assertLanguageCoverageGate(
  report: LanguageCoverageReport,
  options: LanguageCoverageGateOptions = {},
): void {
  const thresholdPct = options.thresholdPct ?? DEFAULT_COVERAGE_THRESHOLD_PCT;
  const requireComplete = options.requireCompleteCommitMetric !== false;
  if (!Number.isFinite(thresholdPct) || thresholdPct < 0 || thresholdPct > 100) {
    throw new CoverageGateError(`thresholdPct invalido: ${thresholdPct} (esperado 0..100)`);
  }
  if (requireComplete && report.commit_metric_status !== 'complete') {
    throw new CoverageGateError(
      `gate de cobertura de linguagem NAO VERIFICADO: cobertura da metrica de commits ` +
        `e '${report.commit_metric_status}' (esperado 'complete'). A janela contem eventos ` +
        `do formato novo do GH Archive sem contagem de commits (ADR-20260802) — re-source a ` +
        `metrica antes de publicar; o gate nunca passa com "85% maquiado".`,
    );
  }
  if (report.coverage_pct === null) {
    throw new CoverageGateError(
      `gate de cobertura de linguagem NAO VERIFICADO: commits_total = 0 na janela ` +
        `(${report.window_start}..${report.window_end}) — metrica de commits indisponivel.`,
    );
  }
  if (report.coverage_pct < thresholdPct) {
    throw new CoverageGateError(
      `gate de cobertura de linguagem REPROVADO: coverage ${report.coverage_pct.toFixed(2)}% ` +
        `< ${thresholdPct}% (commits_resolved ${report.commits_resolved} / commits_total ` +
        `${report.commits_total} na janela ${report.window_start}..${report.window_end}).`,
    );
  }
}

/** Persistencia historica (criterio #4): um registro por execucao. */
export async function recordLanguageCoverage(
  pool: Pool,
  report: LanguageCoverageReport,
): Promise<void> {
  await pool.query(
    `INSERT INTO language_coverage_history
       (window_start, window_end, window_months, commit_metric_status, commits_total,
        commits_resolved, coverage_pct, pushes_total, pushes_resolved,
        repos_resolved_with_language, by_language)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
    [
      `${report.window_start}-01`,
      `${report.window_end}-01`,
      report.window_months,
      report.commit_metric_status,
      report.commits_total,
      report.commits_resolved,
      report.coverage_pct,
      report.pushes_total,
      report.pushes_resolved,
      report.repos_resolved_with_language,
      JSON.stringify(report.by_language),
    ],
  );
}

/** Formato de texto do relatorio para o CLI (padrao do formatStatsReport). */
export function formatCoverageReport(report: LanguageCoverageReport): string {
  const coverage = report.coverage_pct === null ? 'INDISPONIVEL' : `${report.coverage_pct.toFixed(2)}%`;
  const lines = [
    `cobertura de linguagem (janela ${report.window_start}..${report.window_end}, ${report.window_months} meses)`,
    `  commits: ${report.commits_resolved}/${report.commits_total} resolvidos -> ${coverage}`,
    `  pushes:  ${report.pushes_resolved}/${report.pushes_total} resolvidos (peso sempre disponivel)`,
    `  metrica de commits (GU-109): ${report.commit_metric_status}`,
    `  repos com language resolvida: ${report.repos_resolved_with_language}`,
    `  por linguagem (somente com commits > 0 na janela):`,
  ];
  if (report.by_language.length === 0) {
    lines.push('    (nenhuma)');
  } else {
    for (const entry of report.by_language) {
      lines.push(
        `    ${entry.language}: ${entry.commits} commits (${entry.pushes} pushes)`,
      );
    }
  }
  return lines.join('\n');
}