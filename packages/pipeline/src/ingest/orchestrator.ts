// Orquestrador de ingestao (GU-104): percorre a janela de horas UTC, baixa cada
// arquivo horario do GH Archive e carrega no ClickHouse via loadHourFile (GU-103).
//
// Fluxo por hora (SEQUENCIAL — o pipeline e build local, nao servico; os ~135k
// arquivos do backfill sao processados um a um, sem concorrencia):
//   1. Checkpoint 'done' -> pula (idempotencia; nem consulta o downloader).
//   2. downloader.download(formatHourUrl(...), dataDir/<target>.json.gz):
//      * 'downloaded' -> loadHourFile (que cuida do reparo de hora, do insert
//        em batch e do checkpoint 'done' — GU-103);
//      * 'gap' (HTTP 404) -> contabiliza hoursGap e segue: lacuna conhecida do
//        GH Archive (GU-102), nao e erro fatal. NAO grava checkpoint: um re-run
//        re-testa a hora (o Archive pode ter publicado o arquivo atrasado);
//      * 'error' -> contabiliza hoursFailed com a mensagem e segue: uma hora
//        com falha de rede nao derruba as outras ~130k. Tudo vai para o log e
//        para o relatorio final — corte silencioso e proibido.
//   3. Progresso a cada hora concluida (opts.progress, ou linha de log quando
//      nao injetado) com ETA (horas restantes x tempo medio por hora) e taxa de
//      eventos/s.
//   4. Relatorio final SEMPRE no log (tambem em dry-run e em lock em uso).
//
// Lock: advisory lock do Postgres em conexao DEDICADA do pool — ver
// INGEST_LOCK_KEY. dry-run NAO adquire lock nem escreve nada (o verify da task
// roda `pnpm pipeline ingest --window 24h --dry-run` sem efeitos colaterais).
//
// Janela: horas UTC de from (inclusive) a to (inclusive). Nenhum branch
// condicional por ambiente no fluxo — so a janela muda (ADR-escala-github-
// completo: dev=24h, staging=30d, prod=2011-02-12->hoje).

import type { ClickHouseClient } from '@clickhouse/client';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { Pool, PoolClient } from 'pg';
import { getCheckpoint } from './checkpoint.js';
import { formatHourUrl, type DownloadResult } from './downloader.js';
import { hourTarget, INGEST_STAGE, loadHourFile } from './loader.js';

/**
 * Chave fixa do advisory lock de ingestao.
 *
 * DIVERGENCIA REGISTRADA com o acceptance #5 de GU-104 ("Lock via Redis"): o
 * ADR-20260728-hospedagem eliminou o Redis da arquitetura ("Redis | cache e
 * rate limit | eliminado — nao ha API para limitar") e o GU-007 registrou a
 * mesma divergencia no docker compose (3 servicos, sem Redis). O lock passa a
 * ser um advisory lock do Postgres: pipeline_runs ja vive no Postgres e o lock
 * precisa ser visivel entre processos — exatamente o que o advisory lock faz.
 *
 * 0x47554e49 = 1.195.720.265 = ASCII "GUNI". Valor arbitrario e documentado;
 * so precisa ser estavel entre processos para que dois runs se excluam.
 */
export const INGEST_LOCK_KEY = 0x47554e49;

/** Inicio do GH Archive: 2011-02-12T00:00:00Z (primeiro arquivo publicado). */
export const GH_ARCHIVE_START = new Date(Date.UTC(2011, 1, 12));

/** Uma hora = 3.600.000 ms. */
const HOUR_MS = 3600_000;

export interface IngestOptions {
  clickhouse: ClickHouseClient;
  pool: Pool;
  downloader: { download(url: string, destination: string): Promise<DownloadResult> };
  from: Date;
  to: Date;
  dataDir: string;
  dryRun?: boolean;
  log?: (message: string) => void;
  progress?: (update: ProgressUpdate) => void;
}

export interface ProgressUpdate {
  hourTarget: string;
  doneHours: number;
  totalHours: number;
  inserted: number;
  elapsedMs: number;
  etaMs: number;
  eventsPerSec: number;
  status: 'downloaded' | 'gap' | 'error' | 'skipped' | 'dry-run';
}

export interface IngestReport {
  hoursPlanned: number;
  hoursProcessed: number;
  hoursSkipped: number;
  hoursGap: number;
  hoursFailed: number;
  linesInserted: number;
  durationMs: number;
  locked: boolean;
  lockHeldByOther: boolean;
  dryRun: boolean;
  windowFrom: string;
  windowTo: string;
}

/** Trunca um Date para o inicio da hora UTC (minutos/segundos zerados). */
export function truncateHourUtc(date: Date): Date {
  if (Number.isNaN(date.getTime())) {
    throw new RangeError(`data invalida: ${date}`);
  }
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate(), date.getUTCHours()));
}

/**
 * Horas UTC de from (inclusive) a to (inclusive), truncadas para o inicio da
 * hora.
 *
 * from > to -> [] (janela vazia), NAO RangeError: o modo incremental
 * (--since-last) pode legitimamente nao ter horas novas (checkpoint na hora
 * corrente). A janela vazia aparece no log e no relatorio final — nada de
 * silencio. Data invalida (NaN) -> RangeError.
 */
export function hoursInRange(from: Date, to: Date): Date[] {
  if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime())) {
    throw new RangeError(`datas invalidas: from=${from}, to=${to}`);
  }
  const start = truncateHourUtc(from);
  const end = truncateHourUtc(to);
  const hours: Date[] = [];
  for (let t = start.getTime(); t <= end.getTime(); t += HOUR_MS) {
    hours.push(new Date(t));
  }
  return hours;
}

/**
 * Janela por ambiente (ADR-20260728-escala-github-completo): dev = ultimas
 * 24h, staging = ultimos 30d, prod = 2011-02-12 -> agora. `to` = agora truncado
 * para a hora UTC. So a janela muda — o codigo de ingestao e identico em todos
 * os ambientes (nenhum branch condicional por ambiente no fluxo).
 */
export function ingestWindowFromEnv(): { from: Date; to: Date } {
  const env = process.env.GU_ENV ?? 'dev';
  const to = truncateHourUtc(new Date());
  switch (env) {
    case 'dev':
      return { from: new Date(to.getTime() - 24 * HOUR_MS), to };
    case 'staging':
      return { from: new Date(to.getTime() - 30 * 24 * HOUR_MS), to };
    case 'prod':
      return { from: new Date(GH_ARCHIVE_START.getTime()), to };
    default:
      throw new RangeError(`GU_ENV invalido: ${env} (esperado dev | staging | prod)`);
  }
}

/**
 * Maior target (stage='ingest') em pipeline_runs. MAX sobre texto funciona
 * porque 'YYYY-MM-DD-HH' e zero-padded: ordem lexicografica == cronologica.
 * null = nenhum checkpoint de ingestao gravado ainda.
 */
export async function lastIngestTarget(pool: Pool): Promise<string | null> {
  const result = await pool.query<{ last: string | null }>(
    'SELECT MAX(target) AS last FROM pipeline_runs WHERE stage = $1',
    [INGEST_STAGE],
  );
  return result.rows[0]?.last ?? null;
}

/**
 * Executa a ingestao da janela [from, to] (horas UTC, inclusive).
 *
 * Retorna SEMPRE um relatorio (exit 0): lock em uso, dry-run, lacunas e falhas
 * sao resultados esperados, registrados no relatorio e no log — nunca erro
 * fatal. Erro fatal real (config invalida, conexao caida, lock query falha)
 * relanca.
 */
export async function ingestWindow(opts: IngestOptions): Promise<IngestReport> {
  const log = opts.log ?? ((message: string) => console.log(`[ingest] ${message}`));
  const dryRun = opts.dryRun ?? false;
  const startedAt = Date.now();
  const hours = hoursInRange(opts.from, opts.to);
  const totalHours = hours.length;
  const windowFrom = truncateHourUtc(opts.from).toISOString();
  const windowTo = truncateHourUtc(opts.to).toISOString();

  log(
    `ingestao ${dryRun ? '(dry-run — nada sera baixado, inserido nem gravado) ' : ''}` +
      `de ${windowFrom} a ${windowTo}: ${totalHours} horas`,
  );

  const report: IngestReport = {
    hoursPlanned: totalHours,
    hoursProcessed: 0,
    hoursSkipped: 0,
    hoursGap: 0,
    hoursFailed: 0,
    linesInserted: 0,
    durationMs: 0,
    locked: false,
    lockHeldByOther: false,
    dryRun,
    windowFrom,
    windowTo,
  };

  // Lock (somente em modo real). O advisory lock e POR SESSAO: precisa viver
  // numa conexao dedicada, segurada ate o fim do run. Usar pool.query direto
  // seria um bug classico — cada query pode cair numa conexao diferente do
  // pool, o lock "sumiria" e o unlock falharia silenciosamente (ou, pior, um
  // segundo run conseguiria o lock numa conexao "nova").
  let lockClient: PoolClient | null = null;
  let lockAcquired = false;
  if (!dryRun) {
    lockClient = await opts.pool.connect();
    try {
      const lockResult = await lockClient.query<{ locked: boolean }>(
        'SELECT pg_try_advisory_lock($1) AS locked',
        [INGEST_LOCK_KEY],
      );
      lockAcquired = lockResult.rows[0]?.locked === true;
    } catch (error) {
      lockClient.release();
      lockClient = null;
      throw new Error(`falha ao adquirir o lock de ingestao: ${messageOf(error)}`, { cause: error });
    }
    if (!lockAcquired) {
      // Resultado esperado, nao erro: outro run esta ativo. Sem ingestao,
      // relatorio com lockHeldByOther — exit code 0. A conexao dedicada e
      // devolvida ao pool ANTES do return: segurar conexao aqui vazaria o
      // pool (e pool.end() do processo penduraria esperando esta conexao).
      lockClient.release();
      lockClient = null;
      log('outro run de ingestao esta ativo — saindo (lock em uso; resultado esperado, exit 0)');
      report.lockHeldByOther = true;
      report.durationMs = Date.now() - startedAt;
      log(formatFinalReport(report));
      return report;
    }
    report.locked = true;
    log(`lock de ingestao adquirido (advisory lock do Postgres, chave 0x47554e49 = "GUNI")`);
  }

  try {
    if (!dryRun) {
      await mkdir(opts.dataDir, { recursive: true });
    }
    // hoursDone conta horas ITERADAS (processadas + puladas + lacunas + falhas
    // + dry-run): alimenta o progresso. No dry-run os contadores do relatorio
    // nao avancam (nada foi processado), mas a varredura anda — o progresso
    // precisa refletir isso.
    let hoursDone = 0;
    for (const hour of hours) {
      const target = hourTarget(hour);
      const outcome = await processHour(opts, hour, target, report, log);
      hoursDone += 1;
      const elapsedMs = Date.now() - startedAt;
      // ETA = horas restantes x tempo medio por hora; taxa = eventos/s.
      const avgMsPerHour = hoursDone > 0 ? elapsedMs / hoursDone : 0;
      const etaMs = avgMsPerHour * Math.max(0, totalHours - hoursDone);
      const eventsPerSec = elapsedMs > 0 ? (report.linesInserted / elapsedMs) * 1000 : 0;
      const progress: ProgressUpdate = {
        hourTarget: target,
        doneHours: hoursDone,
        totalHours,
        inserted: report.linesInserted,
        elapsedMs,
        etaMs,
        eventsPerSec,
        status: outcome,
      };
      if (opts.progress !== undefined) {
        opts.progress(progress);
      } else {
        log(
          `hora ${target}: ${outcome} — ${hoursDone}/${totalHours} horas concluidas | ` +
            `${report.linesInserted} eventos | ${formatRate(eventsPerSec)} | ETA ${formatEtaMs(etaMs)}`,
        );
      }
    }
  } finally {
    if (lockClient !== null) {
      try {
        const unlockResult = await lockClient.query<{ unlocked: boolean }>(
          'SELECT pg_advisory_unlock($1) AS unlocked',
          [INGEST_LOCK_KEY],
        );
        if (unlockResult.rows[0]?.unlocked === true) {
          log('lock de ingestao liberado');
        } else {
          log('aviso: pg_advisory_unlock retornou false — o lock nao pertencia a esta sessao');
        }
      } catch (error) {
        log(`falha ao liberar o lock de ingestao: ${messageOf(error)}`);
      } finally {
        lockClient.release();
      }
    }
  }

  report.durationMs = Date.now() - startedAt;
  if (dryRun) {
    log(
      `dry-run: ${report.hoursPlanned - report.hoursSkipped} horas seriam baixadas e processadas ` +
        `(${report.hoursSkipped} ja processadas, seriam puladas)`,
    );
  }
  log(formatFinalReport(report));
  return report;
}

type HourOutcome = ProgressUpdate['status'];

/** Processa uma hora: checkpoint -> download -> load. Nunca lanca por hora ruim. */
async function processHour(
  opts: IngestOptions,
  hour: Date,
  target: string,
  report: IngestReport,
  log: (message: string) => void,
): Promise<HourOutcome> {
  const dryRun = opts.dryRun ?? false;
  const checkpoint = await getCheckpoint(opts.pool, INGEST_STAGE, target);
  if (checkpoint !== null && checkpoint.status === 'done') {
    report.hoursSkipped += 1;
    log(`hora ${target} ja processada (checkpoint done, ${checkpoint.rows} linhas) — pulando`);
    return 'skipped';
  }
  if (checkpoint !== null) {
    log(
      `hora ${target}: checkpoint ${checkpoint.status} de run anterior — reprocessando ` +
        `(o loader repara linhas parciais, GU-103)`,
    );
  }
  if (dryRun) {
    // Nenhum efeito colateral: sem download, sem insert, sem checkpoint.
    log(`hora ${target}: seria processada (checkpoint: ${checkpoint === null ? 'nenhum' : checkpoint.status})`);
    return 'dry-run';
  }

  const destination = join(opts.dataDir, `${target}.json.gz`);
  const downloadResult = await opts.downloader.download(formatHourUrl(hour, hour.getUTCHours()), destination);
  switch (downloadResult.status) {
    case 'downloaded': {
      try {
        const loaded = await loadHourFile(destination, hour, {
          clickhouse: opts.clickhouse,
          pool: opts.pool,
          log,
        });
        report.hoursProcessed += 1;
        report.linesInserted += loaded.inserted;
        return 'downloaded';
      } catch (error) {
        // O loader ja gravou checkpoint 'error' com as rows parciais e a
        // mensagem (GU-103). Aqui a hora ruim e registrada no relatorio e o
        // run segue — a retomada reprocessa a hora.
        report.hoursFailed += 1;
        log(
          `hora ${target} falhou ao carregar: ${messageOf(error)} — ` +
            `registrada em hoursFailed, o run continua (retomada reprocessa a hora)`,
        );
        return 'error';
      }
    }
    case 'gap':
      report.hoursGap += 1;
      // Lacuna conhecida do GH Archive (GU-102): 404 numa hora e esperado, nao
      // erro fatal. Sem checkpoint: um re-run re-testa a hora.
      log(`lacuna conhecida: ${target} (HTTP 404 — hora inexistente no GH Archive)`);
      return 'gap';
    case 'error':
      report.hoursFailed += 1;
      log(
        `falha no download da hora ${target}: ${downloadResult.error.message} — ` +
          `registrada em hoursFailed, o run continua`,
      );
      return 'error';
  }
}

function formatFinalReport(report: IngestReport): string {
  const mode = report.dryRun
    ? 'dry-run'
    : report.lockHeldByOther
      ? 'lock em uso por outro run — nada ingerido'
      : 'completo';
  return (
    `relatorio final (${mode}): ${report.hoursPlanned} horas planejadas | ` +
    `${report.hoursProcessed} processadas | ${report.hoursSkipped} puladas (checkpoint done) | ` +
    `${report.hoursGap} lacunas (404) | ${report.hoursFailed} falhas | ` +
    `${report.linesInserted} linhas inseridas | ${report.durationMs} ms | ` +
    `lock: ${report.lockHeldByOther ? 'em uso por outro run' : report.locked ? 'adquirido e liberado' : 'nao usado'} | ` +
    `janela ${report.windowFrom}..${report.windowTo}`
  );
}

/** Formata ETA em 'MMmSSs' (ou 'HhMMmSSs' para janelas longas). */
export function formatEtaMs(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) {
    return '--';
  }
  const totalSeconds = Math.round(ms / 1000);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  const mm = String(minutes).padStart(2, '0');
  const ss = String(seconds).padStart(2, '0');
  return hours > 0 ? `${hours}h${mm}m${ss}s` : `${mm}m${ss}s`;
}

function formatRate(eventsPerSec: number): string {
  if (eventsPerSec >= 1000) {
    return `${(eventsPerSec / 1000).toFixed(1)}k evt/s`;
  }
  return `${Math.round(eventsPerSec)} evt/s`;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
