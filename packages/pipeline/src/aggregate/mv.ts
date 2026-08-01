// Compensacao do reparo de hora do loader para a mv_dev_commits_monthly
// (GU-105).
//
// A MV de commits (infra/clickhouse/mv_dev_commits_monthly.sql) e incremental:
// cada INSERT em events_raw dispara o bloco agregado dos grupos
// (actor_id, month) tocados. Ela NAO enxerga DELETE leve — medido no ClickHouse
// 24.8: ALTER TABLE events_raw DELETE nao propaga para a MV (nao existe
// apply_deleted_mask nesta versao). O reparo de hora do loader (GU-103) apaga
// as linhas parciais da hora e re-insere o arquivo inteiro: sem compensacao, a
// hora reparada fica contada duas vezes na MV.
//
// Padrao de compensacao: depois que a hora esta re-inserida em events_raw,
// apagar da MV os grupos (actor_id, month) afetados pela hora e re-inserir o
// agregado real computado de events_raw. Repor o grupo INTEIRO (e nao so a
// hora) e obrigatorio: a linha (actor_id, month) da MV soma todos os eventos
// do mes, inclusive de outras horas — apagar e re-inserir so a hora
// subestimaria o mes. A reposicao e idempotente: rodar de novo sobre a mesma
// hora produz o mesmo resultado.
//
// Uma hora UTC e sempre contida em um unico mes (toYYYYMM e constante dentro
// da hora), entao os grupos afetados sao (actor_id, monthKey(hour)).

import type { ClickHouseClient } from '@clickhouse/client';
import { formatUtcDateTime } from '../ingest/parser.js';

/** Nome da MV de commits por dev por mes (infra/clickhouse/...sql). */
export const MV_DEV_COMMITS_MONTHLY = 'mv_dev_commits_monthly';

export interface MvCompensationResult {
  /** Grupos (actor_id, month) recompostos; 0 quando nada a fazer. */
  groups: number;
  /** false = MV nao existe neste banco — nada foi compensado (logado, honesto). */
  mvExists: boolean;
}

/** Chave de mes no formato toYYYYMM do ClickHouse (ex.: 2025-06 -> 202506). */
export function monthKey(date: Date): number {
  return date.getUTCFullYear() * 100 + (date.getUTCMonth() + 1);
}

/**
 * Recompõe na MV os grupos de commits afetados por uma hora reparada.
 *
 * Executar APOS a hora estar re-inserida em events_raw. Falha aqui relanca
 * (a hora fica com checkpoint 'error' e a retomada refaz o reparo do zero) —
 * nunca deixa um grupo inconsistente em silencio.
 */
export async function compensateRepairedHour(
  clickhouse: ClickHouseClient,
  hour: Date,
  log: (message: string) => void,
): Promise<MvCompensationResult> {
  const hourStart = hourStartUtc(hour);
  if (!(await materializedViewExists(clickhouse, MV_DEV_COMMITS_MONTHLY))) {
    log(
      `hora ${hourStart}: MV ${MV_DEV_COMMITS_MONTHLY} ausente neste banco — ` +
        `reparo sem compensacao de commits (grupos nao recompostos)`,
    );
    return { groups: 0, mvExists: false };
  }

  const actorIds = await distinctActorsInHour(clickhouse, hourStart);
  if (actorIds.length === 0) {
    log(`hora ${hourStart}: reparo sem eventos na hora — sem compensacao`);
    return { groups: 0, mvExists: true };
  }

  const month = monthKey(hour);
  await clickhouse.command({
    query:
      `ALTER TABLE ${MV_DEV_COMMITS_MONTHLY} DELETE ` +
      `WHERE actor_id IN ({ids:Array(UInt32)}) AND month = {month:UInt32} ` +
      `SETTINGS mutations_sync = 2`,
    query_params: { ids: actorIds, month },
  });
  await clickhouse.command({
    query:
      `INSERT INTO ${MV_DEV_COMMITS_MONTHLY} ` +
      `SELECT actor_id, toYYYYMM(created_at) AS month, ` +
      `sum(push_distinct_size) AS commits, argMaxState(actor_login, created_at) AS last_login ` +
      `FROM events_raw ` +
      `WHERE actor_id IN ({ids:Array(UInt32)}) AND toYYYYMM(created_at) = {month:UInt32} ` +
      `GROUP BY actor_id, month`,
    query_params: { ids: actorIds, month },
  });
  log(
    `hora ${hourStart}: ${actorIds.length} grupos (actor_id, month) ` +
      `recompostos na ${MV_DEV_COMMITS_MONTHLY}`,
  );
  return { groups: actorIds.length, mvExists: true };
}

/** 'YYYY-MM-DD HH:00:00' UTC do inicio da hora. */
function hourStartUtc(date: Date): string {
  const truncated = new Date(
    Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate(), date.getUTCHours()),
  );
  return formatUtcDateTime(truncated);
}

async function materializedViewExists(clickhouse: ClickHouseClient, table: string): Promise<boolean> {
  const result = await clickhouse.query({
    query:
      `SELECT count() AS c FROM system.tables ` +
      `WHERE database = currentDatabase() AND name = {table:String}`,
    query_params: { table },
    format: 'JSONEachRow',
  });
  const rows = await result.json<{ c: string }>();
  return Number(rows[0]?.c ?? '0') > 0;
}

async function distinctActorsInHour(clickhouse: ClickHouseClient, hourStart: string): Promise<number[]> {
  const result = await clickhouse.query({
    query:
      `SELECT DISTINCT actor_id FROM events_raw ` +
      `WHERE toStartOfHour(created_at) = toDateTime({hour:String}, 'UTC')`,
    query_params: { hour: hourStart },
    format: 'JSONEachRow',
  });
  const rows = await result.json<{ actor_id: string }>();
  return rows
    .map((row) => Number(row.actor_id))
    .filter((id) => Number.isInteger(id) && id > 0);
}
