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
}

export interface UpsertCheckpointInput {
  stage: string;
  target: string;
  status: CheckpointStatus;
  rows: number;
  error?: string;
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
}

export async function getCheckpoint(pool: Pool, stage: string, target: string): Promise<CheckpointRow | null> {
  const result = await pool.query<CheckpointRowDb>(
    `SELECT run_id::text, stage, target, status, rows::text, started_at, finished_at, error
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
  await pool.query(
    `INSERT INTO pipeline_runs (stage, target, status, rows, started_at, finished_at, error)
     VALUES ($1, $2, $3, $4, $5, $6, $7)
     ON CONFLICT (stage, target) DO UPDATE SET
       status = EXCLUDED.status,
       rows = EXCLUDED.rows,
       finished_at = EXCLUDED.finished_at,
       error = EXCLUDED.error`,
    [input.stage, input.target, input.status, input.rows, now, finishedAt, error],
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
  };
}
