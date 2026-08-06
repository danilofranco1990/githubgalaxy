// Worker continuo de resolucao de linguagem (GU-204) — Fase 2 do
// ADR-atribuicao-de-linguagem.
//
// Consome a fila de GU-201 (listRepoRankingPage) em ordem decrescente de
// peso, chama GET /repos/{owner}/{repo} pelo GitHubClient (GU-202) e grava o
// resultado em repo_languages (Postgres) — cache PERMANENTE: repo resolvido
// (200, 404, 451, 403) nunca volta para a fila (criterio #3).
//
// SERVICO CONTINUO, NAO JOB (criterio #4; ADR-atribuicao-de-linguagem,
// consequencia): o worker roda enquanto o owner quiser
// (`pnpm pipeline resolve-language`), re-consultando a fila com poll quando
// ela exaure — o ranking cresce a cada ingestao horaria. Nao existe cron nem
// servidor (ADR-hospedagem): o graceful shutdown e Ctrl+C (SIGINT/SIGTERM
// viram AbortSignal; o worker termina a linha em andamento e para).
//
// POSICAO DERIVADA DO POSTGRES, NAO DE MEMORIA (criterio #6): o cursor
// keyset avanca SOMENTE quando a pagina INTEIRA foi processada com sucesso.
// Se o processo morre no meio de uma pagina, o restart volta ao cursor
// anterior e o ranking re-varre: linhas ja em repo_languages sao puladas
// (resolved_skipped — log honesto do GU-201). Nada se perde; o estado do
// Postgres e a posicao. Falha de upsert ABORTA a passada (sem cursor
// avancado) em vez de engolir a linha — engolir faria o repo sumir da fila
// sem resolucao nem log.
//
// METRICAS (criterio #5): contadores em processo, expostos por
// metricsSnapshot() e impressos periodicamente pela CLI (sem servidor de
// observabilidade — ADR-hospedagem, "sem telemetria de servidor"). A taxa
// e media desde o inicio do worker; o tamanho da fila e a ultima pagina
// observada (amostra honesta, nunca contagem falsa).
//
// SEM REFATORACAO OPORTUNISTA: o escopo e a task; ranking (GU-201) e cliente
// (GU-202) sao consumidos como esta, nao copiados nem melhorados aqui.

import type { Pool } from 'pg';
import type { GetRepoResult, GitHubClient } from './github-client.js';
import type { RepoRankingCursor, RepoRankingPage, RepoRankingRow } from './ranking.js';

/** Pagina da fila a partir de um cursor (injetado: listRepoRankingPage ou mock). */
export type RankingPageFn = (cursor: RepoRankingCursor | null) => Promise<RepoRankingPage>;

/** Linha escrita em repo_languages (GU-203: contrato das colunas). */
export interface RepoLanguageWrite {
  repo_id: number;
  repo_name: string;
  /** null = resolvido-sem-linguagem (200 vazio, 404, 451, 403) — nunca adivinhado. */
  language: string | null;
  topics: string[] | null;
  http_status: number;
  resolved_at: Date;
}

export interface RepoLanguageStore {
  /** Upsert por repo_id (PK). Fonte de verdade da posicao do worker. */
  upsert(row: RepoLanguageWrite): Promise<void>;
}

/** Upsert real em repo_languages (Postgres) — ON CONFLICT (repo_id). */
export class PostgresRepoLanguageStore implements RepoLanguageStore {
  constructor(private readonly pool: Pool) {}

  async upsert(row: RepoLanguageWrite): Promise<void> {
    await this.pool.query(
      `INSERT INTO repo_languages (repo_id, repo_name, language, topics, resolved_at, http_status)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (repo_id) DO UPDATE SET
         repo_name = EXCLUDED.repo_name,
         language = EXCLUDED.language,
         topics = EXCLUDED.topics,
         resolved_at = EXCLUDED.resolved_at,
         http_status = EXCLUDED.http_status`,
      [row.repo_id, row.repo_name, row.language, row.topics, row.resolved_at, row.http_status],
    );
  }
}

export interface WorkerMetricsSnapshot {
  /** Repos gravados desde o inicio do worker (todos os status). */
  reposResolvedTotal: number;
  /** Contagem por status HTTP observado (chave: numero do status). */
  byStatus: Record<string, number>;
  /** Falhas nao-classificaveis (ranking/upsert/red exaustos, nome invalido). */
  errors: number;
  /** Media: resolvidos / horas decorridas desde o inicio do worker. */
  ratePerHour: number;
  /** Linhas entregues pela ULTIMA pagina da fila (amostra honesta). */
  queueSize: number;
  /** true quando a ultima passada varreu a fila sem sobras. */
  queueExhausted: boolean;
  /** Paginas consumidas desde o inicio. */
  pages: number;
}

export interface LanguageWorkerOptions {
  ranking: RankingPageFn;
  client: Pick<GitHubClient, 'getRepo'>;
  store: RepoLanguageStore;
  log?: (message: string) => void;
  /** Relogio (injetado nos testes; default Date). */
  now?: () => Date;
}

export const DEFAULT_POLL_IDLE_MS = 60_000;

/**
 * 'owner/repo' -> {owner, repo} (formato full_name do GH Archive, que a MV
 * carrega em repo_name). Sem barra, barra na borda ou owner vazio -> null.
 */
export function parseFullName(fullName: string): { owner: string; repo: string } | null {
  const slash = fullName.lastIndexOf('/');
  if (slash <= 0 || slash === fullName.length - 1) {
    return null;
  }
  return { owner: fullName.slice(0, slash), repo: fullName.slice(slash + 1) };
}

/**
 * Worker de resolucao de linguagem.
 *
 * runOnce(): processa a fila ate exausta (uma passada).
 * runForever(): loop continuo com poll quando a fila exaure; para em
 * AbortSignal (graceful: termina a linha em andamento).
 */
export class LanguageWorker {
  private readonly ranking: RankingPageFn;
  private readonly client: Pick<GitHubClient, 'getRepo'>;
  private readonly store: RepoLanguageStore;
  private readonly log: (message: string) => void;
  private readonly now: () => Date;
  private readonly startedAt: Date;

  private readonly byStatus = new Map<number, number>();
  private resolvedTotal = 0;
  private errors = 0;
  private pages = 0;
  private queueSize = 0;
  private queueExhausted = false;

  constructor(opts: LanguageWorkerOptions) {
    this.ranking = opts.ranking;
    this.client = opts.client;
    this.store = opts.store;
    this.log = opts.log ?? (() => {});
    this.now = opts.now ?? (() => new Date());
    this.startedAt = this.now();
  }

  metricsSnapshot(): WorkerMetricsSnapshot {
    const elapsedMs = this.now().getTime() - this.startedAt.getTime();
    const byStatus: Record<string, number> = {};
    for (const [status, count] of this.byStatus) {
      byStatus[String(status)] = count;
    }
    return {
      reposResolvedTotal: this.resolvedTotal,
      byStatus,
      errors: this.errors,
      ratePerHour: elapsedMs > 0 ? this.resolvedTotal / (elapsedMs / 3_600_000) : 0,
      queueSize: this.queueSize,
      queueExhausted: this.queueExhausted,
      pages: this.pages,
    };
  }

  /**
   * Uma passada: consome a fila (paginas do ranking) ate exaustao.
   *
   * O cursor avanca somente apos a pagina INTEIRA: falha no meio aborta a
   * passada com o cursor anterior intacto — o restart re-varre a mesma
   * pagina e o ranking pula as linhas ja resolvidas (posicao = Postgres).
   */
  async runOnce(signal?: AbortSignal): Promise<void> {
    let cursor: RepoRankingCursor | null = null;
    for (;;) {
      if (isAborted(signal)) {
        return;
      }
      const page = await this.ranking(cursor);
      this.pages += 1;
      this.queueSize = page.rows.length;
      this.queueExhausted = page.exhausted;
      if (page.rows.length > 0) {
        this.log(
          `pagina ${page.rows.length}: ${page.scanned} varridos, ` +
            `${page.resolved_skipped} ja resolvidos, cursor ${cursor === null ? 'inicio' : formatCursor(cursor)}`,
        );
      }
      for (const row of page.rows) {
        await this.processRow(row);
        if (isAborted(signal)) {
          return;
        }
      }
      if (page.exhausted) {
        return;
      }
      cursor = page.nextCursor;
      if (cursor === null) {
        // nextCursor null com exhausted=false nao acontece no GU-201; sair
        // e mais seguro que loop infinito (protecao defensiva).
        return;
      }
    }
  }

  /** Loop continuo: passadas + poll quando a fila exaure; para em AbortSignal. */
  async runForever(signal: AbortSignal, pollIdleMs = DEFAULT_POLL_IDLE_MS): Promise<void> {
    if (!Number.isInteger(pollIdleMs) || pollIdleMs < 1) {
      throw new RangeError(`pollIdleMs invalido: ${pollIdleMs}`);
    }
    while (!signal.aborted) {
      try {
        await this.runOnce(signal);
      } catch (error) {
        this.errors += 1;
        this.log(
          `passada falhou: ${error instanceof Error ? error.message : String(error)} ` +
            `(retomando no proximo poll)`,
        );
      }
      await abortableDelay(pollIdleMs, signal);
    }
  }

  private async processRow(row: RepoRankingRow): Promise<void> {
    const parsed = parseFullName(row.repo_name);
    if (parsed === null) {
      // Nome malformado na MV: anomalia de dado, nao repo real. Loga e conta
      // como erro — NUNCA grava (gravar inventaria resolucao). Segue para a
      // proxima linha; a anomalia fica visivel em metrics.errors e no log.
      this.errors += 1;
      this.log(`repo_name malformado na fila (repo_id ${row.repo_id}): ${JSON.stringify(row.repo_name)}`);
      return;
    }
    const result = await this.client.getRepo(parsed.owner, parsed.repo);
    await this.store.upsert(this.toWrite(row, result));
    this.byStatus.set(result.status, (this.byStatus.get(result.status) ?? 0) + 1);
    this.resolvedTotal += 1;
  }

  /** Mapeia o resultado da API para a linha de repo_languages (contrato GU-203). */
  private toWrite(row: RepoRankingRow, result: GetRepoResult): RepoLanguageWrite {
    const resolvedAt = this.now();
    if (result.repo === null) {
      // 404/451/403/429/5xx: resolvido-sem-linguagem, nome observado na fila.
      return {
        repo_id: row.repo_id,
        repo_name: row.repo_name,
        language: null,
        topics: null,
        http_status: result.status,
        resolved_at: resolvedAt,
      };
    }
    const repo = result.repo;
    const fullName = `${repo.owner}/${repo.name}`;
    return {
      repo_id: row.repo_id,
      // Nome FRESCO da API (repo pode ter renomeado entre ranking e fetch;
      // repo_name UNIQUE no Postgres acompanha o nome atual).
      repo_name: repo.owner !== '' && repo.name !== '' ? fullName : row.repo_name,
      language: repo.language,
      topics: repo.topics.length > 0 ? repo.topics : null,
      http_status: 200,
      resolved_at: resolvedAt,
    };
  }
}

function formatCursor(cursor: RepoRankingCursor): string {
  return `(${cursor.commits},${cursor.repo_id})`;
}

/**
 * Checa abort sem deixar o type checker estreitar o tipo para alem desta
 * chamada: `signal?.aborted === true` inline faria o TS provar que um segundo
 * check e sempre false (2367) apos o primeiro retornar.
 */
function isAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}

/** Delay interrompivel por abort (nao vaza timer: limpa listener + timeout). */
function abortableDelay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    const onAbort = (): void => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}
