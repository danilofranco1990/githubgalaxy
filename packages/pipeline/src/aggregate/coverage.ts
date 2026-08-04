// Cobertura da metrica de commits por janela ingerida (GU-109, ADR-20260802).
//
// O GH Archive removeu `payload.distinct_size` do PushEvent em ~2025-11: a metrica
// de commits e oficialmente INDISPONIVEL nesses eventos, nunca inventada (regras
// 6/7). O loader grava por hora em `pipeline_runs` (migration 002) quantos
// PushEvents foram parseados (`pushes_total`) e quantos sem contagem conhecida
// (`pushes_without_count`). Esta funcao consolida a cobertura da janela de
// ingestao — e o insumo do `meta.commit_coverage` do manifest (schema, GU-109).
//
// Status (contrato com o schema do manifest):
//   * 'unavailable' — nada ingerido OU nenhum push com contagem conhecida (a
//     janela e 100% formato novo, como a de 2026-07..08 do GU-109);
//   * 'complete'    — todo push ingerido tem contagem conhecida;
//   * 'partial'     — mistura (janela atravessa a virada de formato 2025-10/11).
//
// Janela: a fatia 'YYYY-MM-DD' (0..10) do menor/maior target 'YYYY-MM-DD-HH' dos
// checkpoints 'done' de ingestao. Sem checkpoints, a janela fica VAZIA ('' e '')
// e o status 'unavailable' — honesto, sem inventar janela.

import type { Pool } from 'pg';

export type CommitCoverageStatus = 'complete' | 'partial' | 'unavailable';

export interface CommitCoverage {
  /** Menor 'YYYY-MM-DD' (UTC) entre os checkpoints 'done' — '' quando vazio. */
  window_start: string;
  /** Maior 'YYYY-MM-DD' (UTC) entre os checkpoints 'done' — '' quando vazio. */
  window_end: string;
  /** PushEvents com `payload.distinct_size` conhecido (total - sem contagem). */
  pushes_with_commit_count: number;
  /** PushEvents sem `payload.distinct_size` (formato novo >= 2025-11). */
  pushes_without_commit_count: number;
  status: CommitCoverageStatus;
}

interface CoverageRowDb {
  pushes_total: string;
  pushes_without_count: string;
  min_target: string | null;
  max_target: string | null;
}

/**
 * Consolida a cobertura da metrica de commits a partir dos checkpoints de
 * ingestao. Barato por construcao: agrega so `pipeline_runs` (Postgres, leitura
 * por chave — nunca ClickHouse), e a janela inteira e uma linha.
 */
export async function commitCoverageFromRuns(pool: Pool): Promise<CommitCoverage> {
  const result = await pool.query<CoverageRowDb>(
    `SELECT
       COALESCE(SUM(pushes_total), 0)::text AS pushes_total,
       COALESCE(SUM(pushes_without_count), 0)::text AS pushes_without_count,
       MIN(target) AS min_target,
       MAX(target) AS max_target
     FROM pipeline_runs
     WHERE stage = 'ingest' AND status = 'done'`,
  );
  const row = result.rows[0];

  if (row === undefined || row.min_target === null || row.max_target === null) {
    // Sem checkpoint 'done' de ingestao: janela vazia, nada a declarar alem de
    // 'unavailable'. Nao inventa janela nem contagens.
    return {
      window_start: '',
      window_end: '',
      pushes_with_commit_count: 0,
      pushes_without_commit_count: 0,
      status: 'unavailable',
    };
  }

  const pushesTotal = Number(row.pushes_total);
  const pushesWithout = Number(row.pushes_without_count);
  const pushesWith = pushesTotal - pushesWithout;

  let status: CommitCoverageStatus;
  if (pushesTotal === 0) {
    status = 'unavailable';
  } else if (pushesWithout === 0) {
    status = 'complete';
  } else if (pushesWith === 0) {
    status = 'unavailable';
  } else {
    status = 'partial';
  }

  return {
    // target e 'YYYY-MM-DD-HH'; a janela e a fatia de data (0..10).
    window_start: row.min_target.slice(0, 10),
    window_end: row.max_target.slice(0, 10),
    pushes_with_commit_count: pushesWith,
    pushes_without_commit_count: pushesWithout,
    status,
  };
}
