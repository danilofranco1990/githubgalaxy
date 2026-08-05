// Fila de resolucao de linguagem — ranking de repos por peso de commits
// (GU-201, Fase 1 do ADR-atribuicao-de-linguagem).
//
// O worker de resolucao (GU-204) consome esta fila em ordem decrescente de
// peso: a cada pagina, o modulo busca a MV pre-agregada mensal
// (mv_repo_commits_monthly, GU-201) na janela de 24 meses, exclui os repos ja
// presentes em repo_languages (Postgres — cache permanente, a fila e sempre o
// que falta) e devolve um cursor keyset consumivel por worker sem carregar o
// ranking inteiro em memoria.
//
// POR QUE A MV E NAO events_raw (decisao medida, nao opiniao — evidencia no
// summary de GU-201):
//   A query direta sobre events_raw
//   (GROUP BY repo_id ORDER BY commits DESC LIMIT 1000 na janela de 24m) foi
//   MEDIDA em 9.2s sobre 110M push events (ClickHouse 24.8 local, servidor
//   limpido, dados reais de 30d). Escalando para a base completa (~1.5B+
//   PushEvents na janela de 24m) isso projeta ~2min+ — ESTOURA o criterio de
//   < 60s (GU-201 #4). A MV pre-agregada mensal reduz o trabalho do GROUP BY
//   de ~9B eventos bruto para o numero de grupos (repo_id, month) tocados —
//   o mesmo padrao de GU-105/GU-106.
//
// SEMANTICA DO CURSOR (keyset, consumivel sem estado central):
//   O ranking e ordenado por (commits DESC, repo_id DESC) — commits empata por
//   chave estavel repo_id (repos renomeiam; nunca chavear por repo_name). O
//   cursor guarda (commits, repo_id) da ultima linha processada e a proxima
//   varredura pede estritamente depois dele:
//     HAVING sum(commits) < {cursorCommits}
//         OR (sum(commits) = {cursorCommits} AND repo_id < {cursorRepoId})
//   Cada pagina varre em chunks (scanChunk) dentro de UMA chamada; linhas ja
//   resolvidas sao puladas (resolved_skipped, logada — corte nunca e
//   silencioso: o total varrido e o total pulado sao reportados na pagina).
//   Quando a pagina enche no meio de um chunk, o cursor volta para a ULTIMA
//   linha ENTREGUE — as nao-entregues do chunk sao re-varridas na proxima
//   pagina (corretas: ainda nao resolvidas). Quando o chunk inteiro foi
//   consumido, o cursor avanca para a ultima linha da varredura.
//
// NOTA HONESTA (ADR-20260802-re-sourcing-commits):
//   Dados no formato novo do GH Archive (>= ~2025-11) nao carregam
//   distinct_size: commits = sum(push_distinct_size) = 0 nessa janela e o
//   ranking ordena pelo peso DISPONIVEL (desempate por repo_id desc — chave
//   estavel, nao numero inventado). A cobertura da metrica e registrada no
//   manifest (GU-109); este modulo nunca fabrica contagem.

import type { ClickHouseClient } from '@clickhouse/client';
import type { Pool } from 'pg';
import { MV_REPO_COMMITS_MONTHLY } from '../aggregate/mv.js';

/** Janela do ranking em meses (criterio GU-201 #1: 24 meses). */
export const RANKING_WINDOW_MONTHS = 24;
/**
 * MV que alimenta o ranking — reexportada de aggregate/mv.ts (fonte unica:
 * o nome do objeto mora em um so lugar; duas constantes divergiriam em
 * silencio quando uma fosse renomeada).
 */
export const MV_REPO_COMMITS = MV_REPO_COMMITS_MONTHLY;

/** Linha do ranking: um repo com peso na janela de 24 meses. */
export interface RepoRankingRow {
  repo_id: number;
  repo_name: string;
  /** sum(push_distinct_size) na janela; 0 na janela do formato novo (honesto). */
  commits: number;
  /** count() de PushEvents na janela — peso disponivel do repo. */
  pushes: number;
}

/** Posicao no ranking (keyset): estritamente depois de (commits, repo_id). */
export interface RepoRankingCursor {
  commits: number;
  repo_id: number;
}

export interface RepoRankingPage {
  rows: RepoRankingRow[];
  /** Proxima posicao para o worker; null quando a fila terminou. */
  nextCursor: RepoRankingCursor | null;
  /** true quando a MV nao tem mais linhas na janela (fila acabou). */
  exhausted: boolean;
  /** Linhas varridas nesta pagina (entregues + ja resolvidas). */
  scanned: number;
  /** Linhas varridas e puladas porque ja estavam em repo_languages. */
  resolved_skipped: number;
}

export interface ListRepoRankingOptions {
  clickhouse: ClickHouseClient;
  pool: Pool;
  cursor?: RepoRankingCursor | null;
  /** Linhas entregues por pagina (respostas ao worker). Default 1000. */
  pageSize?: number;
  /** Linhas por varredura no ClickHouse. Default 10000. */
  scanChunk?: number;
  /** Janela em meses. Default RANKING_WINDOW_MONTHS (24). */
  windowMonths?: number;
  /** Log honesto da pagina (varridos, pulados, cursor) — opcional. */
  log?: (message: string) => void;
}

export const DEFAULT_PAGE_SIZE = 1000;
export const DEFAULT_SCAN_CHUNK = 10_000;

/**
 * toYYYYMM(now() - INTERVAL {months} MONTH), calculado TS-side e passado como
 * UInt32 em query_params — determinismo e testabilidade (a query em si nao
 * depende do relogio do servidor ClickHouse).
 *
 * Nota documentada (DDL de mv_repo_commits_monthly): a janela vai por MES; o
 * mes-limite entra inteiro (bias limitado ao mes de fronteira).
 */
export function monthStartForWindow(windowMonths: number, now: Date = new Date()): number {
  if (!Number.isInteger(windowMonths) || windowMonths < 1) {
    throw new RangeError(`windowMonths invalido: ${windowMonths}`);
  }
  const edge = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - windowMonths, 1));
  return edge.getUTCFullYear() * 100 + (edge.getUTCMonth() + 1);
}

/**
 * Entrega a proxima pagina da fila de repos nao resolvidos.
 *
 * Consumivel por worker (GU-204): o estado da fila esta no cursor devolvido,
 * nao em memoria do processo — sobrevive a restart (o cursor e derivado de
 * (commits, repo_id), que o worker persiste onde quiser).
 *
 * Nao carrega o ranking inteiro: varre a MV em chunks de scanChunk dentro desta
 * chamada e devolve no maximo pageSize linhas nao resolvidas.
 */
export async function listRepoRankingPage(
  opts: ListRepoRankingOptions,
): Promise<RepoRankingPage> {
  const {
    clickhouse,
    pool,
    cursor = null,
    pageSize = DEFAULT_PAGE_SIZE,
    scanChunk = DEFAULT_SCAN_CHUNK,
    windowMonths = RANKING_WINDOW_MONTHS,
    log,
  } = opts;

  if (!Number.isInteger(pageSize) || pageSize < 1) {
    throw new RangeError(`pageSize invalido: ${pageSize}`);
  }
  if (!Number.isInteger(scanChunk) || scanChunk < 1) {
    throw new RangeError(`scanChunk invalido: ${scanChunk}`);
  }
  const monthStart = monthStartForWindow(windowMonths);

  const rows: RepoRankingRow[] = [];
  let scanned = 0;
  let resolvedSkipped = 0;
  let lastDeliveredCursor: RepoRankingCursor | null = null;
  let scanCursor: RepoRankingCursor | null = cursor;
  let exhausted = false;

  while (rows.length < pageSize) {
    const chunk = await scanChunkFromMv(
      clickhouse,
      monthStart,
      scanCursor,
      scanChunk,
    );
    if (chunk.length === 0) {
      // MV sem mais linhas na janela: a fila acabou (criterio exhausted).
      exhausted = true;
      break;
    }
    scanned += chunk.length;

    const resolved = await resolvedRepoIds(
      pool,
      chunk.map((row) => row.repo_id),
    );
    for (const row of chunk) {
      if (resolved.has(row.repo_id)) {
        resolvedSkipped += 1;
        continue;
      }
      rows.push(row);
      lastDeliveredCursor = { commits: row.commits, repo_id: row.repo_id };
      if (rows.length >= pageSize) {
        // Pagina cheia no MEIO do chunk: para de entregar aqui — as linhas
        // restantes do chunk (ainda nao confirmadas resolvidas) serao
        // re-varridas na proxima pagina a partir da ultima ENTREGUE.
        break;
      }
    }
    if (rows.length >= pageSize) {
      break;
    }
    // Chunk inteiro consumido (entregue ou confirmado resolvido): o cursor da
    // varredura avanca para a ultima linha do chunk. O break de chunk vazio
    // acima garante chunk.length > 0 aqui.
    const last = chunk[chunk.length - 1]!;
    scanCursor = { commits: last.commits, repo_id: last.repo_id };
  }

  // Cursor de saida: pagina cheia no meio de um chunk -> ultima linha
  // ENTREGUE (as nao-entregues do chunk serao re-varridas na proxima pagina —
  // ainda nao resolvidas). Fila exausta -> null. Chunk inteiro consumido e
  // pagina cheia na borda -> a ultima entregue e tambem a ultima varrida;
  // ambas as regras convergem para o mesmo valor.
  const nextCursor = exhausted ? null : lastDeliveredCursor;

  if (log) {
    const c = nextCursor;
    const cursorLabel = c === null ? 'fim' : `(${c.commits},${c.repo_id})`;
    log(
      `pagina ${rows.length}: ${scanned} varridos, ${resolvedSkipped} ja ` +
        `resolvidos, cursor ${cursorLabel}`,
    );
  }

  return { rows, nextCursor, exhausted, scanned, resolved_skipped: resolvedSkipped };
}

/**
 * Varre um chunk do ranking na MV com cursor keyset. SEM cursor: primeira
 * pagina (sem HAVING). COM cursor: estritamente depois de (cursor.commits,
 * cursor.repo_id).
 *
 * DUAS ETAPAS (medida, nao opiniao — evidencia no summary de GU-201):
 *  etapa 1 ordena/soma SEM argMaxMerge(repo_name_state): o merge dos estados
 *  argMax custa ~47s sobre 7.4M grupos (ClickHouse 24.8 local) — sozinho
 *  estouraria o criterio < 60s na base completa (~50M grupos na janela). O
 *  GROUP BY + ORDER BY + LIMIT sem o state custa ~3.7s.
 *  etapa 2 resolve os nomes com point lookup por repo_id IN (...): a MV e
 *  SummingMergeTree ORDER BY (repo_id, month) — a chave primaria filtra so as
 *  linhas dos repos do chunk; argMaxMerge sobre ~dezenas de milhares de grupos
 *  custa milissegundos. Mesmo WHERE month >= da etapa 1 (nome observado NA
 *  JANELA, nunca de fora dela).
 */
async function scanChunkFromMv(
  clickhouse: ClickHouseClient,
  monthStart: number,
  cursor: RepoRankingCursor | null,
  scanChunk: number,
): Promise<RepoRankingRow[]> {
  // ALIASES DISTINTOS das colunas da MV, de proposito: nomear o somatorio
  // `commits` (igual a coluna) faz o ClickHouse 24.8 resolver sum(commits) no
  // HAVING como sum(alias) -> "aggregate found inside another aggregate"
  // (ILLEGAL_AGGREGATION — MEDIDO em GU-201; nao acontece com literal, so com
  // a colisao alias/coluna). commits_total/pushes_total nunca colidem.
  //
  // HAVING usa a EXPRESSAO literal sum(commits), nunca o alias. A condicao
  // keyset fica: sum(commits) < cursor OU (sum(commits) = cursor AND repo_id <
  // cursor) — validada com parametros tipados UInt64/UInt32 no 24.8.
  const having =
    cursor === null
      ? ''
      : ` HAVING sum(commits) < {cursorCommits:UInt64}` +
        ` OR (sum(commits) = {cursorCommits:UInt64} AND repo_id < {cursorRepoId:UInt32})`;
  const query =
    `SELECT repo_id, sum(commits) AS commits_total, sum(pushes) AS pushes_total ` +
    `FROM ${MV_REPO_COMMITS} ` +
    `WHERE month >= {monthStart:UInt32} ` +
    `GROUP BY repo_id` +
    having +
    ` ORDER BY commits_total DESC, repo_id DESC` +
    ` LIMIT {scanChunk:UInt32}`;
  const query_params: Record<string, unknown> =
    cursor === null
      ? { monthStart, scanChunk }
      : { monthStart, scanChunk, cursorCommits: cursor.commits, cursorRepoId: cursor.repo_id };

  const result = await clickhouse.query({ query, query_params, format: 'JSONEachRow' });
  // json<T>() com JSONEachRow ja devolve T[] (o generico e a LINHA).
  const raw = await result.json<RankRow>();
  if (raw.length === 0) {
    return [];
  }
  const names = await repoNamesById(clickhouse, monthStart, raw.map((row) => Number(row.repo_id)));
  return raw.map((row) => ({
    repo_id: Number(row.repo_id),
    repo_name: names.get(Number(row.repo_id)) ?? '',
    commits: Number(row.commits_total),
    pushes: Number(row.pushes_total),
  }));
}

/** Linha crua da etapa 1 (JSONEachRow: UInt64 serializa como string). */
interface RankRow {
  repo_id: string | number;
  commits_total: string | number;
  pushes_total: string | number;
}

/**
 * Nomes dos repos de um chunk: point lookup por repo_id IN (...). A MV e
 * SummingMergeTree ORDER BY (repo_id, month) — o filtro usa a chave primaria,
 * e argMaxMerge sobre os grupos do chunk custa milissegundos (medido; o merge
 * sobre o ranking INTEIRO custaria ~47s).
 */
async function repoNamesById(
  clickhouse: ClickHouseClient,
  monthStart: number,
  repoIds: number[],
): Promise<Map<number, string>> {
  const result = await clickhouse.query({
    query:
      `SELECT repo_id, argMaxMerge(repo_name_state) AS repo_name ` +
      `FROM ${MV_REPO_COMMITS} ` +
      `WHERE month >= {monthStart:UInt32} AND repo_id IN ({ids:Array(UInt32)}) ` +
      `GROUP BY repo_id`,
    query_params: { monthStart, ids: repoIds },
    format: 'JSONEachRow',
  });
  const raw = await result.json<{ repo_id: string | number; repo_name: string }>();
  const names = new Map<number, string>();
  for (const row of raw) {
    names.set(Number(row.repo_id), row.repo_name);
  }
  return names;
}

/** Repos ja resolvidos (presentes em repo_languages); tabela vazia => set vazio. */
async function resolvedRepoIds(pool: Pool, repoIds: number[]): Promise<Set<number>> {
  if (repoIds.length === 0) {
    return new Set();
  }
  const result = await pool.query<{ repo_id: number | string }>(
    'SELECT repo_id FROM repo_languages WHERE repo_id = ANY($1)',
    [repoIds],
  );
  // repo_id e BIGINT no Postgres: node-postgres serializa int8 como string —
  // Number() defensivo nos dois casos.
  const resolved = new Set<number>();
  for (const row of result.rows) {
    resolved.add(Number(row.repo_id));
  }
  return resolved;
}