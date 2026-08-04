// Checkpoint de etapas longas em pipeline_runs (Postgres, GU-203).
//
// O checkpoint e a granularidade do dedup por hora (GU-103): stage='ingest',
// target='YYYY-MM-DD-HH'. Reprocessar a mesma hora nunca duplica linhas porque
// o loader so insere depois de (a) verificar o status 'done' e (b) reparar
// qualquer linha parcial da hora (ver loader.ts).

import type { Pool } from 'pg';

export type CheckpointStatus = 'running' | 'done' | 'error';

export interface CheckpointRow {
  run_id: number;
  stage: string;
  target: string;
  status: CheckpointStatus;
  rows: number;
  started_at: Date;
  finished_at: Date | null;
  error: string | null;
  /**
   * Cobertura da metrica de commits desta hora (GU-109, ADR-20260802).
   * `pushes_total`: PushEvents parseados; `pushes_without_count`: desses, quantos
   * nao carregavam `payload.distinct_size` (formato novo >= 2025-11) — metrica
   * oficialmente indisponivel. Default 0 (runs anteriores a migration 002).
   */
  pushes_total: number;
  pushes_without_count: number;
}

export interface UpsertCheckpointInput {
  stage: string;
  target: string;
  status: CheckpointStatus;
  rows: number;
  error?: string;
  /** PushEvents parseados na hora (default 0). Cobertura de GU-109. */
  pushesTotal?: number;
  /** PushEvents parseados sem `payload.distinct_size` (default 0). */
  pushesWithoutCount?: number;
}

/** Linha crua do pg (int8 vem como string; timestamptz como Date). */
interface CheckpointRowDb {
  run_id: string;
  stage: string;
  target: string;
  status: string;
  rows: string;
  started_at: Date;
  finished_at: Date | null;
  error: string | null;
  pushes_total: string;
  pushes_without_count: string;
}

export async function getCheckpoint(pool: Pool, stage: string, target: string): Promise<CheckpointRow | null> {
  const result = await pool.query<CheckpointRowDb>(
    `SELECT run_id::text, stage, target, status, rows::text, started_at, finished_at, error, pushes_total::text, pushes_without_count::text
     FROM pipeline_runs
     WHERE stage = $1 AND target = $2`,
    [stage, target],
  );
  const row = result.rows[0];
  return row === undefined ? null : mapCheckpointRow(row);
}

/**
 * INSERT ... ON CONFLICT (stage, target) DO UPDATE.
 *
 * Decisoes:
 *  * started_at vem de new Date() no INSERT e NAO aparece no DO UPDATE — o
 *    primeiro run da hora preserva seu started_at (retomadas nao reescrevem).
 *  * status 'running' limpa finished_at e error: uma execucao em andamento nao
 *    tem nem fim nem erro anterior (a mensagem de erro pertence a execucao que
 *    terminou; a retomada vai gravar a propria se falhar de novo).
 *  * status 'done' grava finished_at e limpa error; 'error' grava finished_at
 *    e a mensagem. Todos os timestamps usam new Date() (o relogio do processo
 *    e a fonte — padrao do pipeline, evita depender do relogio do banco).
 */
export async function upsertCheckpoint(
  pool: Pool,
  input: UpsertCheckpointInput,
): Promise<void> {
  const now = new Date();
  const finishedAt = input.status === 'running' ? null : now;
  const error = input.status === 'running' ? null : (input.error ?? null);
  const pushesTotal = input.pushesTotal ?? 0;
  const pushesWithoutCount = input.pushesWithoutCount ?? 0;
  await pool.query(
    `INSERT INTO pipeline_runs (stage, target, status, rows, started_at, finished_at, error, pushes_total, pushes_without_count)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
     ON CONFLICT (stage, target) DO UPDATE SET
       status = EXCLUDED.status,
       rows = EXCLUDED.rows,
       finished_at = EXCLUDED.finished_at,
       error = EXCLUDED.error,
       pushes_total = EXCLUDED.pushes_total,
       pushes_without_count = EXCLUDED.pushes_without_count`,
    [input.stage, input.target, input.status, input.rows, now, finishedAt, error, pushesTotal, pushesWithoutCount],
  );
}

function mapCheckpointRow(row: CheckpointRowDb): CheckpointRow {
  const status = row.status;
  if (status !== 'running' && status !== 'done' && status !== 'error') {
    throw new Error(`status desconhecido no checkpoint: ${status}`);
  }
  return {
    run_id: Number(row.run_id),
    stage: row.stage,
    target: row.target,
    status,
    rows: Number(row.rows),
    started_at: row.started_at,
    finished_at: row.finished_at,
    error: row.error,
    pushes_total: Number(row.pushes_total),
    pushes_without_count: Number(row.pushes_without_count),
  };
}
