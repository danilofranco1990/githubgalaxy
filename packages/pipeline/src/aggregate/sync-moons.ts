// Sync de luas dos planetas (ClickHouse -> Postgres) — GU-701 (L7): o delta
// de issues/PRs abertos por repo (repos.issues_open / repos.prs_open,
// migration 015) a partir das contagens brutas de mv_repo_moons.
//
// DECISOES CENTRAIS:
//
//  1. FONTE: mv_repo_moons (GU-701) — contagens BRUTAS countIf por
//     (event_type, action). SummingMergeTree: partes nao mergeadas podem
//     duplicar linhas do mesmo repo — a leitura consolida com GROUP BY +
//     sum (mesma mecanica do sync de metricas, GU-304). Paginacao por keyset
//     na PK (repo_id), pagina bounded de 50k — nada acumula em memoria.
//
//  2. FORMULA DO DELTA NO TS (regra inviolavel #2): o SQL so agrega contagens
//     brutas; o delta de abertos e computado AQUI:
//       * issues_open = opened + reopened - closed;
//       * prs_open = opened + reopened - closed - merged.
//     PR merged NAO emite 'closed' (medido em amostra real: 48 merged vs 8
//     closed numa hora) — por isso '- merged' alem de '- closed'.
//
//  3. VALOR NEGATIVO = ANOMALIA DE JANELA PARCIAL, NUNCA SILENCIOSA: o delta
//     so vale para a janela ingerida do GH Archive. Issues/PRs abertos antes
//     de 2011-02-12 nao tem 'opened' na fonte (subestimativa estrutural); com
//     janela local parcial (GU-108 bloqueia o backfill), 'closed'/'merged'
//     podem superar 'opened'. Negativo e fisicamente impossivel -> clamp em 0
//     com log ALTO + contagem no resultado (clamps) — o corte e registrado,
//     nunca em silencio (regra 6). A limitacao vai para o relatorio do build
//     como nota honesta (regra 7).
//
//  4. SEM STAGE PERSISTENTE — por construcao convergente (mesmo padrao do
//     sync-metrics): cada pagina e um UPDATE por repo_id (nunca append) e um
//     run completo reescreve a fatia inteira da MV. Crash no meio deixa
//     parcial, mas o run seguinte converge; nao existe duplicacao possivel.
//
//  5. REPO SEM LINHA EM `repos`: o sync-repos (GU-304) roda ANTES e cria os
//     planetas a partir de mv_repo_stars (Watch/Fork) — um repo com issues
//     mas ZERO Watch/ForkEvents nao existe em repos. O UPDATE nao acha a
//     linha: contado em unresolved + logado (nunca descartado em silencio).
//
//  6. CONTAGENS EM pipeline_runs (stage 'sync-moons', target 'repos'): lidos
//     = linhas da MV; atualizados = repos tocados pelo UPDATE; unresolved =
//     repos da MV sem linha em repos; inseridos/marcados/sem_login = 0 (nao
//     se aplicam); rows = lidos. clamps (delta negativo) nao tem coluna no
//     pipeline_runs — vai no log e no resultado.
//
//  7. VALIDACAO DE DOMINIO NA FRONTEIRA (padrao GU-303): contagens brutas sao
//     inteiros >= 0 dentro de UInt64 -> INT32 do Postgres; valor corrompido
//     LANCA com o repo_id — nunca lua negativa inventada em silencio.

import type { ClickHouseClient } from '@clickhouse/client';
import type { PoolClient } from 'pg';
import { MV_REPO_MOONS } from './mv.js';

/** Stage + target do run em pipeline_runs (padrao GU-303). */
export const SYNC_MOONS_STAGE = 'sync-moons';
export const SYNC_MOONS_TARGET = 'repos';

/** Tamanho da pagina de leitura (memoria por pagina fica bounded). */
export const SYNC_MOONS_PAGE_SIZE = 50_000;

/** Linha raw do ClickHouse (JSONEachRow: UInt64/32 serializam como string). */
export interface MoonsRowRaw {
  repo_id: string | number;
  issues_opened: string | number;
  issues_reopened: string | number;
  issues_closed: string | number;
  prs_opened: string | number;
  prs_reopened: string | number;
  prs_closed: string | number;
  prs_merged: string | number;
}

/** Delta de abertos de um repo, computado no TS (decisao 2). */
export interface MoonsDelta {
  repo_id: number;
  issuesOpen: number;
  prsOpen: number;
  /** true quando o delta bruto ficou negativo e foi cortado em 0 (decisao 3). */
  clamped: boolean;
}

/** Contagens do run (persistidas em pipeline_runs). */
export interface SyncMoonsResult {
  lidos: number;
  inseridos: number;
  atualizados: number;
  marcados: number;
  semLogin: number;
  unresolved: number;
  /** deltas negativos cortados em 0 (anomalia de janela parcial — log ALTO). */
  clamps: number;
  /** ultimo repo_id processado (retomada futura). */
  lastCursor: number;
  /** cursor no inicio do run (0 = scan completo do zero). */
  resumedFrom: number;
  elapsedMs: number;
}

export interface SyncMoonsOptions {
  clickhouse: ClickHouseClient;
  pool: {
    connect(): Promise<PoolClient>;
  };
  pageSize?: number;
  log?: (message: string) => void;
}

// ---------------------------------------------------------------------------
// Pure: formula do delta e validacao (fronteira do agregador — padrao GU-303)
// ---------------------------------------------------------------------------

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

/**
 * Computa o delta de abertos de uma linha bruta da MV. A formula (decisao 2)
 * vive AQUI — nunca no SQL. Delta negativo e clamp com sinalizacao (decisao 3).
 */
export function moonsDeltaFromRow(raw: MoonsRowRaw): MoonsDelta {
  const repoId = toNonNegativeInteger(raw.repo_id, 'repo_id');
  if (!Number.isInteger(repoId) || repoId < 1 || repoId > 4_294_967_295) {
    throw new TypeError(
      `valor corrompido em repo_id: ${JSON.stringify(raw.repo_id)} ` +
        `(esperado u32 em 1..4294967295) — build abortado, nunca repo inventado`,
    );
  }
  const issuesOpened = toNonNegativeInteger(raw.issues_opened, `issues_opened do repo ${repoId}`);
  const issuesReopened = toNonNegativeInteger(raw.issues_reopened, `issues_reopened do repo ${repoId}`);
  const issuesClosed = toNonNegativeInteger(raw.issues_closed, `issues_closed do repo ${repoId}`);
  const prsOpened = toNonNegativeInteger(raw.prs_opened, `prs_opened do repo ${repoId}`);
  const prsReopened = toNonNegativeInteger(raw.prs_reopened, `prs_reopened do repo ${repoId}`);
  const prsClosed = toNonNegativeInteger(raw.prs_closed, `prs_closed do repo ${repoId}`);
  const prsMerged = toNonNegativeInteger(raw.prs_merged, `prs_merged do repo ${repoId}`);
  // As colunas do Postgres sao INT (dominio INT32); contagem bruta de eventos
  // nunca chega perto de 2^31, mas a fronteira garante o contrato da tabela.
  for (const [field, value] of [
    ['issues_opened', issuesOpened],
    ['issues_reopened', issuesReopened],
    ['issues_closed', issuesClosed],
    ['prs_opened', prsOpened],
    ['prs_reopened', prsReopened],
    ['prs_closed', prsClosed],
    ['prs_merged', prsMerged],
  ] as const) {
    if (value > 2_147_483_647) {
      throw new TypeError(
        `valor fora do dominio INT32 de repos em repo ${repoId}: ` +
          `${field}=${value} — build abortado, nunca lua de tamanho inventado`,
      );
    }
  }
  const issuesDelta = issuesOpened + issuesReopened - issuesClosed;
  const prsDelta = prsOpened + prsReopened - prsClosed - prsMerged;
  const clamped = issuesDelta < 0 || prsDelta < 0;
  return {
    repo_id: repoId,
    issuesOpen: Math.max(0, issuesDelta),
    prsOpen: Math.max(0, prsDelta),
    clamped,
  };
}

// ---------------------------------------------------------------------------
// SQL (constantes testaveis)
// ---------------------------------------------------------------------------

/**
 * Pagina do keyset sobre mv_repo_moons com consolidacao de SummingMergeTree
 * (sum + GROUP BY) — a mesma mecanica do sync de metricas (GU-304).
 */
export const MOONS_PAGE_SQL = `
SELECT repo_id,
       sum(issues_opened) AS issues_opened,
       sum(issues_reopened) AS issues_reopened,
       sum(issues_closed) AS issues_closed,
       sum(prs_opened) AS prs_opened,
       sum(prs_reopened) AS prs_reopened,
       sum(prs_closed) AS prs_closed,
       sum(prs_merged) AS prs_merged
FROM ${MV_REPO_MOONS}
WHERE repo_id > {cursor:UInt32}
GROUP BY repo_id
ORDER BY repo_id
LIMIT {pageSize:UInt32}`;

/** UPDATE dos deltas da pagina (unnest zipped — tamanhos iguais por pagina). */
export const UPDATE_REPOS_MOONS_SQL = `
UPDATE repos
SET issues_open = d.issues_open, prs_open = d.prs_open
FROM (
  SELECT unnest($1::bigint[]) AS repo_id,
         unnest($2::int[]) AS issues_open,
         unnest($3::int[]) AS prs_open
) AS d
WHERE repos.repo_id = d.repo_id`;

// ---------------------------------------------------------------------------
// Fluxo principal
// ---------------------------------------------------------------------------

export async function syncMoons(options: SyncMoonsOptions): Promise<SyncMoonsResult> {
  const pageSize = options.pageSize ?? SYNC_MOONS_PAGE_SIZE;
  if (!Number.isInteger(pageSize) || pageSize < 1) {
    throw new RangeError(`pageSize invalido: ${pageSize}`);
  }
  const log = options.log ?? (() => {});
  const startedAt = Date.now();
  const runStartedAt = new Date();

  const client = await options.pool.connect();
  try {
    await client.query(
      `INSERT INTO pipeline_runs (stage, target, status, rows, started_at)
       VALUES ($1, $2, 'running', 0, $3)
       ON CONFLICT (stage, target) DO UPDATE SET
         status = 'running', rows = 0, error = NULL, finished_at = NULL,
         started_at = EXCLUDED.started_at`,
      [SYNC_MOONS_STAGE, SYNC_MOONS_TARGET, runStartedAt],
    );

    let lidos = 0;
    let atualizados = 0;
    let unresolved = 0;
    let clamps = 0;
    let lastCursor = 0;

    for (;;) {
      const pageResult = await options.clickhouse.query({
        query: MOONS_PAGE_SQL,
        query_params: { cursor: lastCursor, pageSize },
        format: 'JSONEachRow',
      });
      const rows = await pageResult.json<MoonsRowRaw>();
      if (rows.length === 0) {
        break;
      }

      const repoIds: number[] = [];
      const issuesOpen: number[] = [];
      const prsOpen: number[] = [];
      let pageLidos = 0;
      let pageMaxId = lastCursor;
      for (const raw of rows) {
        const delta = moonsDeltaFromRow(raw);
        repoIds.push(delta.repo_id);
        issuesOpen.push(delta.issuesOpen);
        prsOpen.push(delta.prsOpen);
        pageLidos += 1;
        pageMaxId = Math.max(pageMaxId, delta.repo_id);
        if (delta.clamped) {
          clamps += 1;
          // Anomalia de janela parcial (decisao 3): log ALTO com a formula
          // bruta — nunca corte silencioso (regra 6).
          log(
            `ANOMALIA de janela parcial no repo ${delta.repo_id}: ` +
              `issues delta bruto ${raw.issues_opened} + ${raw.issues_reopened} - ${raw.issues_closed} ` +
              `e/ou prs delta bruto ${raw.prs_opened} + ${raw.prs_reopened} - ${raw.prs_closed} - ${raw.prs_merged} ` +
              `negativos — clamp em 0 (GH Archive comeca em 2011-02-12; a janela ingerida e parcial ` +
              `enquanto o gate GU-108 nao liberar o backfill completo)`,
          );
        }
      }

      // Pagina -> UPDATE nos planetas (convergente — decisao 4). O rowCount
      // do UPDATE distingue repos tocados de repos sem linha em `repos`
      // (decisao 5: unresolved, nunca descartado em silencio).
      const updateResult = await client.query(UPDATE_REPOS_MOONS_SQL, [
        repoIds,
        issuesOpen,
        prsOpen,
      ]);
      const updated = updateResult.rowCount ?? 0;
      const missing = repoIds.length - updated;
      if (missing > 0) {
        unresolved += missing;
        log(
          `${missing} repo(s) da MV sem linha em repos (issues/PRs sem Watch/ForkEvent — ` +
            `o sync-repos nao os criou) — contados em unresolved`,
        );
      }

      lidos += pageLidos;
      atualizados += updated;
      lastCursor = pageMaxId;
      log(`pagina completa: ${pageLidos} lidos (${lidos} acumulados), cursor ${lastCursor}`);
    }

    await client.query(
      `INSERT INTO pipeline_runs
         (stage, target, status, rows, started_at, finished_at, error,
          lidos, inseridos, atualizados, marcados, sem_login, unresolved)
       VALUES ($1, $2, 'done', $3, $4, now(), NULL, $5, 0, $6, 0, 0, $7)
       ON CONFLICT (stage, target) DO UPDATE SET
         status = 'done',
         rows = EXCLUDED.rows,
         finished_at = now(),
         error = NULL,
         started_at = EXCLUDED.started_at,
         lidos = EXCLUDED.lidos,
         inseridos = 0,
         atualizados = EXCLUDED.atualizados,
         marcados = 0,
         sem_login = 0,
         unresolved = EXCLUDED.unresolved`,
      [SYNC_MOONS_STAGE, SYNC_MOONS_TARGET, lidos, runStartedAt, lidos, atualizados, unresolved],
    );
    log(
      `sync de luas concluido: ${lidos} lidos, ${atualizados} atualizados, ` +
        `${unresolved} unresolved, ${clamps} clamps de delta negativo (anomalia de janela parcial)`,
    );
    return {
      lidos,
      inseridos: 0,
      atualizados,
      marcados: 0,
      semLogin: 0,
      unresolved,
      clamps,
      lastCursor,
      resumedFrom: 0,
      elapsedMs: Date.now() - startedAt,
    };
  } finally {
    client.release();
  }
}