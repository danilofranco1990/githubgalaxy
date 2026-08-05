// Compensacao do reparo de hora do loader para as materialized views
// derivadas de events_raw (GU-105 + GU-106 + GU-201):
//
//   mv_dev_commits_monthly   — commits por (actor_id, month)
//   mv_dev_language_monthly  — commits por (actor_id, repo_id, month)
//   mv_repo_stars            — stars/forks por repo_id
//   mv_repo_commits_monthly  — commits/pushes por (repo_id, month) — a fila
//                              de resolucao de linguagem (GU-201)
//
// As MVs sao incrementais: cada INSERT em events_raw dispara o bloco agregado
// dos grupos tocados. Elas NAO enxergam DELETE leve — medido no ClickHouse
// 24.8: ALTER TABLE events_raw DELETE nao propaga para a MV (nao existe
// apply_deleted_mask nesta versao). O reparo de hora do loader (GU-103) apaga
// as linhas parciais da hora e re-insere o arquivo inteiro: sem compensacao, a
// hora reparada fica contada duas vezes em cada MV.
//
// Padrao de compensacao: depois que a hora esta re-inserida em events_raw,
// apagar das MVs os grupos afetados pela hora e re-inserir o agregado real
// computado de events_raw. Repor o grupo INTEIRO (e nao so a hora) e
// obrigatorio: a linha da MV soma todos os eventos do mes (ou, em
// mv_repo_stars, da historia do repo) — apagar e re-inserir so a hora
// subestimaria o grupo. A reposicao e idempotente: rodar de novo sobre a mesma
// hora produz o mesmo resultado.
//
// Uma hora UTC e sempre contida em um unico mes (toYYYYMM e constante dentro
// da hora), entao os grupos afetados sao (actor_id, monthKey(hour)),
// (actor_id, repo_id, monthKey(hour)) e (repo_id, monthKey(hour)); para
// mv_repo_stars o grupo e o repo inteiro (a MV nao tem dimensao temporal).
// So as MVs presentes no banco sao compensadas; MV ausente loga a nota honesta
// e segue (o loader nao depende das MVs para funcionar).
//
// O re-INSERT de recomposicao espelha o WHERE da definicao de cada MV
// (event_type): sem isso, um grupo tocado pela hora mas sem eventos do tipo da
// MV ganharia uma linha que a MV nunca produziria (medido: actor so com
// WatchEvents gerava (actor, month, commits=0) na MV de commits). O DELETE
// apaga e o re-INSERT devolve exatamente o que a definicao da MV computaria.

import type { ClickHouseClient } from '@clickhouse/client';
import { formatUtcDateTime } from '../ingest/parser.js';

/** Nome da MV de commits por dev por mes (infra/clickhouse/...sql). */
export const MV_DEV_COMMITS_MONTHLY = 'mv_dev_commits_monthly';
/** Nome da MV de commits por (dev, repo, mes) — materia-prima da linguagem. */
export const MV_DEV_LANGUAGE_MONTHLY = 'mv_dev_language_monthly';
/** Nome da MV de stars/forks por repo. */
export const MV_REPO_STARS = 'mv_repo_stars';
/**
 * Nome da MV de commits/pushes por (repo, mes) — a fila de resolucao de
 * linguagem (GU-201): o ranking le esta MV (pre-agregada mensal) em vez de
 * varrer events_raw, e a compensacao do reparo a mantem consistente.
 */
export const MV_REPO_COMMITS_MONTHLY = 'mv_repo_commits_monthly';

/** Todas as MVs derivadas de events_raw que o reparo de hora deve recompor. */
export const REPAIRABLE_MVS: readonly string[] = [
  MV_DEV_COMMITS_MONTHLY,
  MV_DEV_LANGUAGE_MONTHLY,
  MV_REPO_STARS,
  MV_REPO_COMMITS_MONTHLY,
];

export interface MvCompensationResult {
  /** Grupos recompostos por MV presente no banco; 0 quando a hora nao tocou a MV. */
  groupsByMv: Record<string, number>;
  /** MVs presentes no banco neste momento, na ordem de REPAIRABLE_MVS. */
  mvsFound: string[];
}

/** Chave de mes no formato toYYYYMM do ClickHouse (ex.: 2025-06 -> 202506). */
export function monthKey(date: Date): number {
  return date.getUTCFullYear() * 100 + (date.getUTCMonth() + 1);
}

/**
 * Recompõe nas MVs os grupos afetados por uma hora reparada.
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

  const mvsFound = await existingMvs(clickhouse);
  if (mvsFound.length === 0) {
    log(
      `hora ${hourStart}: nenhuma MV derivada de events_raw existe neste banco — ` +
        `reparo sem compensacao (grupos nao recompostos)`,
    );
    return { groupsByMv: {}, mvsFound: [] };
  }

  const month = monthKey(hour);
  const actorIds = await distinctKeyInHour(clickhouse, hourStart, 'actor_id');
  const repoIds = await distinctKeyInHour(clickhouse, hourStart, 'repo_id');
  if (actorIds.length === 0 && repoIds.length === 0) {
    log(`hora ${hourStart}: reparo sem eventos na hora — sem compensacao`);
    return { groupsByMv: {}, mvsFound };
  }

  const groupsByMv: Record<string, number> = {};
  for (const mv of mvsFound) {
    groupsByMv[mv] = await compensateOneMv(
      clickhouse,
      mv,
      actorIds,
      repoIds,
      month,
      hourStart,
      log,
    );
  }
  return { groupsByMv, mvsFound };
}

/** Recompõe os grupos de uma MV especifica; retorna quantos grupos foram tocados. */
async function compensateOneMv(
  clickhouse: ClickHouseClient,
  mv: string,
  actorIds: number[],
  repoIds: number[],
  month: number,
  hourStart: string,
  log: (message: string) => void,
): Promise<number> {
  switch (mv) {
    case MV_DEV_COMMITS_MONTHLY: {
      if (actorIds.length === 0) {
        log(`hora ${hourStart}: sem eventos de push na hora — ${mv} inalterada`);
        return 0;
      }
      await clickhouse.command({
        query:
          `ALTER TABLE ${mv} DELETE ` +
          `WHERE actor_id IN ({ids:Array(UInt32)}) AND month = {month:UInt32} ` +
          `SETTINGS mutations_sync = 2`,
        query_params: { ids: actorIds, month },
      });
      await clickhouse.command({
        query:
          `INSERT INTO ${mv} ` +
          `SELECT actor_id, toYYYYMM(created_at) AS month, ` +
          `sum(push_distinct_size) AS commits, argMaxState(actor_login, created_at) AS last_login ` +
          `FROM events_raw ` +
          `WHERE actor_id IN ({ids:Array(UInt32)}) AND toYYYYMM(created_at) = {month:UInt32} ` +
          `AND event_type = 'PushEvent' ` +
          `GROUP BY actor_id, month`,
        query_params: { ids: actorIds, month },
      });
      log(
        `hora ${hourStart}: ${actorIds.length} grupos (actor_id, month) ` +
          `recompostos na ${mv}`,
      );
      return actorIds.length;
    }

    case MV_DEV_LANGUAGE_MONTHLY: {
      if (actorIds.length === 0) {
        log(`hora ${hourStart}: sem eventos de push na hora — ${mv} inalterada`);
        return 0;
      }
      await clickhouse.command({
        query:
          `ALTER TABLE ${mv} DELETE ` +
          `WHERE actor_id IN ({ids:Array(UInt32)}) AND month = {month:UInt32} ` +
          `SETTINGS mutations_sync = 2`,
        query_params: { ids: actorIds, month },
      });
      await clickhouse.command({
        query:
          `INSERT INTO ${mv} ` +
          `SELECT actor_id, repo_id, toYYYYMM(created_at) AS month, ` +
          `sum(push_distinct_size) AS commits ` +
          `FROM events_raw ` +
          `WHERE actor_id IN ({ids:Array(UInt32)}) AND toYYYYMM(created_at) = {month:UInt32} ` +
          `AND event_type = 'PushEvent' ` +
          `GROUP BY actor_id, repo_id, month`,
        query_params: { ids: actorIds, month },
      });
      log(
        `hora ${hourStart}: ${actorIds.length} grupos (actor_id, repo_id, month) ` +
          `recompostos na ${mv}`,
      );
      return actorIds.length;
    }

    case MV_REPO_STARS: {
      if (repoIds.length === 0) {
        log(`hora ${hourStart}: sem repos tocados na hora — ${mv} inalterada`);
        return 0;
      }
      // Sem dimensao de mes: o grupo e o repo inteiro, que soma todos os
      // Watch/ForkEvents da historia do repo.
      await clickhouse.command({
        query:
          `ALTER TABLE ${mv} DELETE ` +
          `WHERE repo_id IN ({ids:Array(UInt32)}) ` +
          `SETTINGS mutations_sync = 2`,
        query_params: { ids: repoIds },
      });
      await clickhouse.command({
        query:
          `INSERT INTO ${mv} ` +
          `SELECT repo_id, ` +
          `countIf(event_type = 'WatchEvent') AS stars, ` +
          `countIf(event_type = 'ForkEvent') AS forks ` +
          `FROM events_raw ` +
          `WHERE repo_id IN ({ids:Array(UInt32)}) ` +
          `AND event_type IN ('WatchEvent', 'ForkEvent') ` +
          `GROUP BY repo_id`,
        query_params: { ids: repoIds },
      });
      log(
        `hora ${hourStart}: ${repoIds.length} grupos repo_id ` +
          `recompostos na ${mv}`,
      );
      return repoIds.length;
    }

    case MV_REPO_COMMITS_MONTHLY: {
      if (repoIds.length === 0) {
        log(`hora ${hourStart}: sem repos tocados na hora — ${mv} inalterada`);
        return 0;
      }
      // Grupo (repo_id, month), como MV_DEV_LANGUAGE_MONTHLY mas por chave de
      // repo (chave estavel — repos renomeiam, sempre chavear por repo_id).
      await clickhouse.command({
        query:
          `ALTER TABLE ${mv} DELETE ` +
          `WHERE repo_id IN ({ids:Array(UInt32)}) AND month = {month:UInt32} ` +
          `SETTINGS mutations_sync = 2`,
        query_params: { ids: repoIds, month },
      });
      // Re-select de MES INTEIRO: o DELETE apaga o grupo e o re-INSERT
      // recompoe do events_raw completo do mes — idempotente.
      await clickhouse.command({
        query:
          `INSERT INTO ${mv} ` +
          `SELECT repo_id, toYYYYMM(created_at) AS month, ` +
          `sum(push_distinct_size) AS commits, count() AS pushes, ` +
          `argMaxState(repo_name, created_at) AS repo_name_state ` +
          `FROM events_raw ` +
          `WHERE repo_id IN ({ids:Array(UInt32)}) AND toYYYYMM(created_at) = {month:UInt32} ` +
          `AND event_type = 'PushEvent' ` +
          `GROUP BY repo_id, month`,
        query_params: { ids: repoIds, month },
      });
      log(
        `hora ${hourStart}: ${repoIds.length} grupos (repo_id, month) ` +
          `recompostos na ${mv}`,
      );
      return repoIds.length;
    }

    default:
      // MV desconhecida: loga em vez de quebrar o reparo — outra MV pode ter
      // sido criada fora deste arquivo e nao segue este padrao de reposicao.
      log(
        `hora ${hourStart}: MV ${mv} sem reposicao conhecida — grupo nao recomposto`,
      );
      return 0;
  }
}

/** 'YYYY-MM-DD HH:00:00' UTC do inicio da hora. */
function hourStartUtc(date: Date): string {
  const truncated = new Date(
    Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate(), date.getUTCHours()),
  );
  return formatUtcDateTime(truncated);
}

async function existingMvs(clickhouse: ClickHouseClient): Promise<string[]> {
  const result = await clickhouse.query({
    query:
      `SELECT name FROM system.tables ` +
      `WHERE database = currentDatabase() AND name IN ({mvs:Array(String)})`,
    query_params: { mvs: [...REPAIRABLE_MVS] },
    format: 'JSONEachRow',
  });
  const rows = await result.json<{ name: string }>();
  const found = new Set(rows.map((row) => row.name));
  return REPAIRABLE_MVS.filter((name) => found.has(name));
}

async function distinctKeyInHour(
  clickhouse: ClickHouseClient,
  hourStart: string,
  keyColumn: 'actor_id' | 'repo_id',
): Promise<number[]> {
  const result = await clickhouse.query({
    query:
      `SELECT DISTINCT ${keyColumn} FROM events_raw ` +
      `WHERE toStartOfHour(created_at) = toDateTime({hour:String}, 'UTC')`,
    query_params: { hour: hourStart },
    format: 'JSONEachRow',
  });
  const rows = await result.json<Record<string, string>>();
  return rows
    .map((row) => Number(row[keyColumn]))
    .filter((id) => Number.isInteger(id) && id > 0);
}
