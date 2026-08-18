// Loader de arquivo horario do GH Archive para o ClickHouse (GU-103).
//
// Fluxo por hora (target = 'YYYY-MM-DD-HH' UTC):
//   1. Checkpoint em pipeline_runs (Postgres, GU-203). Status 'done' -> a hora
//      ja foi processada e nunca reprocessa (idempotencia).
//   2. Marca 'running' (rows 0).
//   3. Reparo: se o checkpoint tinha rows > 0 (falha no meio de um run
//      anterior) OU o ClickHouse tem linhas da hora (insercao parcial de um
//      run interrompido antes de gravar o checkpoint de erro), apaga as linhas
//      da hora antes de reprocessar. O checkpoint e a granularidade do dedup
//      por hora; o dedup por event_id dentro do arquivo e o Set abaixo; um
//      straggler entre arquivos (mesmo event_id em duas horas) e raro e
//      aceito/documentado — o GH Archive publica cada evento uma unica vez.
//      Apos re-inserir uma hora reparada, as MVs derivadas de events_raw
//      (commits, language, stars, repo_commits) sao compensadas
//      (compensateRepairedHour, GU-105/GU-106/GU-201) — o DELETE leve do
//      reparo nao propaga para materialized views no ClickHouse 24.8.
//   4. Stream .json.gz linha a linha (createReadStream -> createGunzip ->
//      readline): nunca carrega o arquivo inteiro em memoria; o for await
//      exerce backpressure natural sobre o pipe.
//   5. Linhas malformadas/filtradas NUNCA abortam o arquivo: contam e seguem.
//      Toda estatistica (malformed, filtered, duplicateIds, clamps) vai para o
//      resultado E para o log — corte silencioso e proibido.
//   6. Insercao em batch >= 100k linhas por INSERT (JSONEachRow).
//   7. Sucesso -> checkpoint 'done' com rows inseridas. Erro -> checkpoint
//      'error' com rows parciais e RELANCA: a retomada repara a hora (passo 3)
//      e reprocessa do zero, sem duplicar nada.
//
// Premissa de timezone: o client ClickHouse deve operar em sessao UTC (o
// compose do repo roda o servidor com TZ=UTC). created_at e gravado como
// 'YYYY-MM-DD HH:MM:SS' UTC e as queries de reparo comparam
// toStartOfHour(created_at) com toDateTime('...', 'UTC') — o argumento 'UTC'
// blinda o lado direito contra fuso do servidor; o lado esquerdo segue o fuso
// da sessao, por isso a premissa.

import type { ClickHouseClient } from '@clickhouse/client';
import { createReadStream } from 'node:fs';
import { createInterface } from 'node:readline';
import { createGunzip } from 'node:zlib';
import type { Pool } from 'pg';
import { compensateRepairedHour } from '../aggregate/mv.js';
import { getCheckpoint, upsertCheckpoint } from './checkpoint.js';
import { formatUtcDateTime, parseEventLine, type EventRow } from './parser.js';

/** Nome do stage no pipeline_runs. */
export const INGEST_STAGE = 'ingest';

/** Tamanho minimo de batch por INSERT (criterio de aceite de GU-103: >= 100k). */
export const DEFAULT_BATCH_SIZE = 100_000;

export interface LoaderOptions {
  clickhouse: ClickHouseClient;
  pool: Pool;
  batchSize?: number;
  log?: (message: string) => void;
}

export interface HourLoadResult {
  target: string;
  skipped: boolean;
  repaired: boolean;
  lines: number;
  parsed: number;
  filtered: number;
  malformed: number;
  duplicateIds: number;
  clampedDistinctSize: number;
  inserted: number;
  batches: number;
  /**
   * Cobertura da metrica de commits (GU-109, ADR-20260802): PushEvents parseados
   * na hora e, desses, quantos sem `payload.distinct_size` (formato novo >=
   * 2025-11) — metrica oficialmente indisponivel. Vai para o checkpoint e o
   * manifest; nunca para o ClickHouse.
   */
  pushesTotal: number;
  pushesWithoutCount: number;
  elapsedMs: number;
}

interface Counters {
  lines: number;
  parsed: number;
  filtered: number;
  malformed: number;
  duplicateIds: number;
  clampedDistinctSize: number;
  inserted: number;
  batches: number;
  pushesTotal: number;
  pushesWithoutCount: number;
}

export interface ClickHouseConfig {
  url: string;
  username: string;
  password: string;
  database: string;
}

/** Config de conexao do ClickHouse por env, com defaults do compose local. */
export function clickhouseConfigFromEnv(): ClickHouseConfig {
  return {
    url: process.env.CLICKHOUSE_URL ?? 'http://localhost:8123',
    username: process.env.CLICKHOUSE_USER ?? 'clickhouse',
    password: process.env.CLICKHOUSE_PASSWORD ?? 'clickhouse',
    database: process.env.CLICKHOUSE_DATABASE ?? 'default',
  };
}

/** Target do checkpoint para um Date: 'YYYY-MM-DD-HH' em UTC. */
export function hourTarget(date: Date): string {
  if (Number.isNaN(date.getTime())) {
    throw new RangeError(`data invalida: ${date}`);
  }
  const year = date.getUTCFullYear();
  const month = String(date.getUTCMonth() + 1).padStart(2, '0');
  const day = String(date.getUTCDate()).padStart(2, '0');
  const hour = String(date.getUTCHours()).padStart(2, '0');
  return `${year}-${month}-${day}-${hour}`;
}

export async function loadHourFile(
  filePath: string,
  hour: Date,
  opts: LoaderOptions,
): Promise<HourLoadResult> {
  const target = hourTarget(hour);
  const batchSize = opts.batchSize ?? DEFAULT_BATCH_SIZE;
  if (!Number.isInteger(batchSize) || batchSize < DEFAULT_BATCH_SIZE) {
    throw new RangeError(`batchSize deve ser inteiro >= ${DEFAULT_BATCH_SIZE}, recebido ${batchSize}`);
  }
  const log = opts.log ?? ((message: string) => console.log(`[ingest] ${message}`));
  const startedAt = Date.now();

  // Idempotencia: hora com checkpoint 'done' nunca reprocessa — nem abre o
  // arquivo. O teste cobre isso passando um caminho inexistente.
  const existing = await getCheckpoint(opts.pool, INGEST_STAGE, target);
  if (existing !== null && existing.status === 'done') {
    log(`hora ${target} ja processada (checkpoint done, ${existing.rows} linhas) — pulando`);
    return emptyResult(target, true, Date.now() - startedAt);
  }

  await upsertCheckpoint(opts.pool, { stage: INGEST_STAGE, target, status: 'running', rows: 0 });

  // Reparo de hora: apaga qualquer linha parcial antes de reprocessar.
  // Dispara se um run anterior deixou checkpoint com rows > 0 (falhou no
  // meio) ou se o ClickHouse tem linhas da hora (insert parcial de um run
  // interrompido antes de gravar o checkpoint de erro).
  const hourStart = hourStartUtc(hour);
  const partialFromCheckpoint = existing !== null && existing.rows > 0;
  const partialInClickHouse = (await countHourRows(opts.clickhouse, hourStart)) > 0;
  let repaired = false;
  if (partialFromCheckpoint || partialInClickHouse) {
    log(
      `reparando hora ${target}: checkpoint com ${existing?.rows ?? 0} linhas e/ou ` +
        `linhas no ClickHouse — apagando a hora antes de reprocessar`,
    );
    await opts.clickhouse.command({
      query:
        `ALTER TABLE events_raw DELETE ` +
        `WHERE toStartOfHour(created_at) = toDateTime('${hourStart}', 'UTC') ` +
        `SETTINGS mutations_sync = 2`,
    });
    repaired = true;
  }

  const counters: Counters = {
    lines: 0,
    parsed: 0,
    filtered: 0,
    malformed: 0,
    duplicateIds: 0,
    clampedDistinctSize: 0,
    inserted: 0,
    batches: 0,
    pushesTotal: 0,
    pushesWithoutCount: 0,
  };
  // Dedup intra-arquivo: ~2M eventos/hora cabem num Set de ~32 MB (2M x 8B
  // para number). O GH Archive nao repete ids dentro de um arquivo; o Set
  // protege contra arquivos re-publicados com edicao (caso raro, logado).
  const seenEventIds = new Set<number>();
  const batch: EventRow[] = [];
  let firstDuplicateLogged = false;

  const flushBatch = async (): Promise<void> => {
    await opts.clickhouse.insert({ table: 'events_raw', values: batch, format: 'JSONEachRow' });
    counters.inserted += batch.length;
    counters.batches += 1;
    batch.length = 0;
  };

  try {
    const input = createReadStream(filePath);
    const lines = createInterface({ input: input.pipe(createGunzip()), crlfDelay: Infinity });
    for await (const line of lines) {
      counters.lines += 1;
      const parsed = parseEventLine(line);
      if (parsed.kind === 'filtered') {
        counters.filtered += 1;
        continue;
      }
      if (parsed.kind === 'malformed') {
        counters.malformed += 1;
        continue;
      }
      counters.parsed += 1;
      if (parsed.clampedDistinctSize) {
        counters.clampedDistinctSize += 1;
      }
      // Cobertura da metrica de commits (GU-109): so PushEvents parseados contam.
      // A flag so existe no resultado do parse — nunca vai para o ClickHouse.
      if (parsed.row.event_type === 'PushEvent') {
        counters.pushesTotal += 1;
        if (parsed.pushCommitCountKnown === false) {
          counters.pushesWithoutCount += 1;
        }
      }
      if (seenEventIds.has(parsed.row.event_id)) {
        counters.duplicateIds += 1;
        if (!firstDuplicateLogged) {
          log(
            `event_id duplicado dentro do arquivo ${target}: ${parsed.row.event_id} ` +
              `(primeira ocorrencia)`,
          );
          firstDuplicateLogged = true;
        }
        continue;
      }
      seenEventIds.add(parsed.row.event_id);
      batch.push(parsed.row);
      if (batch.length >= batchSize) {
        await flushBatch();
      }
    }
    if (batch.length > 0) {
      await flushBatch();
    }

    // GU-105/GU-106/GU-201/GU-701: as MVs derivadas de events_raw (commits,
    // language, stars, repo_commits, repo_moons) nao enxergam o DELETE leve do
    // reparo (medido no ClickHouse 24.8) — sem compensacao, uma hora reparada
    // soma duas vezes em cada MV. A compensacao repoe os grupos afetados a
    // partir de events_raw; falha aqui falha a hora (checkpoint 'error') e a
    // retomada refaz o reparo do zero — nunca duplica. Sem MV no banco, loga
    // e segue.
    if (repaired) {
      await compensateRepairedHour(opts.clickhouse, hour, log);
    }

    await upsertCheckpoint(opts.pool, {
      stage: INGEST_STAGE,
      target,
      status: 'done',
      rows: counters.inserted,
      pushesTotal: counters.pushesTotal,
      pushesWithoutCount: counters.pushesWithoutCount,
    });
    // Log honesto (regras 6/7, ADR-20260802): corte/metrica indisponivel nunca em
    // silencio. Formato novo >= 2025-11 removeu distinct_size — o zero continua
    // sendo a fonte, mas a cobertura da hora fica registrada e visivel.
    const coverageNote =
      counters.pushesWithoutCount > 0
        ? `; AVISO: ${counters.pushesWithoutCount} PushEvents sem payload.distinct_size ` +
          `(formato novo >= 2025-11) — metrica de commits indisponivel para estes ` +
          `eventos (ADR-20260802, regra 7)`
        : '';
    log(
      `hora ${target}: ${counters.inserted} linhas em ${counters.batches} batches ` +
        `(${counters.filtered} filtradas, ${counters.malformed} malformadas, ` +
        `${counters.duplicateIds} duplicatas, ${counters.clampedDistinctSize} clamps de ` +
        `distinct_size, ${counters.pushesTotal} pushes, ` +
        `${counters.pushesWithoutCount} sem contagem)${coverageNote}`,
    );
    return { target, skipped: false, repaired, ...counters, elapsedMs: Date.now() - startedAt };
  } catch (error) {
    // Nunca engole: grava o checkpoint de erro com as rows parciais e relanca.
    // A retomada repara a hora inteira (passo acima) e reprocessa sem duplicar.
    const message = error instanceof Error ? error.message : String(error);
    try {
      await upsertCheckpoint(opts.pool, {
        stage: INGEST_STAGE,
        target,
        status: 'error',
        rows: counters.inserted,
        error: message,
        pushesTotal: counters.pushesTotal,
        pushesWithoutCount: counters.pushesWithoutCount,
      });
    } catch (checkpointError) {
      log(
        `falha ao gravar checkpoint de erro para ${target}: ` +
          `${checkpointError instanceof Error ? checkpointError.message : String(checkpointError)}`,
      );
    }
    log(
      `hora ${target} falhou em ${counters.lines} linhas (${counters.inserted} inseridas) — ` +
        `retomada vai reparar e reprocessar`,
    );
    throw error;
  }
}

function emptyResult(target: string, skipped: boolean, elapsedMs: number): HourLoadResult {
  return {
    target,
    skipped,
    repaired: false,
    lines: 0,
    parsed: 0,
    filtered: 0,
    malformed: 0,
    duplicateIds: 0,
    clampedDistinctSize: 0,
    inserted: 0,
    batches: 0,
    pushesTotal: 0,
    pushesWithoutCount: 0,
    elapsedMs,
  };
}

/** 'YYYY-MM-DD HH:00:00' UTC do inicio da hora do arquivo. */
function hourStartUtc(date: Date): string {
  const truncated = new Date(
    Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate(), date.getUTCHours()),
  );
  return formatUtcDateTime(truncated);
}

async function countHourRows(clickhouse: ClickHouseClient, hourStart: string): Promise<number> {
  const result = await clickhouse.query({
    query: `SELECT count() AS c FROM events_raw WHERE toStartOfHour(created_at) = toDateTime('${hourStart}', 'UTC')`,
    format: 'JSONEachRow',
  });
  const rows = await result.json<{ c: string }>();
  const count = Number(rows[0]?.c ?? '0');
  return Number.isFinite(count) ? count : 0;
}
