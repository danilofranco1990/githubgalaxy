/**
 * TileLoader — fetch + decode + cache LRU com teto de memoria (GU-802, L8, Motor 3D).
 *
 * Responsabilidade: transformar a URL de um tile binario (ADR-20260728-tiles-binarios-
 * octree: header 40 B + 36 B/estrela, little-endian explicito) num `DecodedTile` do
 * @gu/schema, com as garantias que o contrato da camada de tiles exige. Cada criterio de
 * aceite do GU-802 e cumprido aqui:
 *
 * == #1 — decode sempre via `decodeTile` de @gu/schema (regra inviolavel #4) ==
 * Este arquivo nunca le um byte do tile diretamente. O decode acontece na funcao pura
 * `decodeTileMessage` (decode.worker.ts) — a MESMA usada pelo Web Worker real, pelo
 * fallback inline e pelo worker fake dos testes. Escrita e leitura compartilham o codec
 * unico de @gu/schema; qualquer parse duplicado produziria lixo silencioso.
 *
 * == #2 — decode fora da thread principal ==
 * O caminho padrao posta o buffer num Web Worker dedicado com transferable (zero-copy
 * nos dois sentidos). Onde `Worker` nao existe (jsdom, SSR), cai no fallback inline pela
 * MESMA funcao pura e emite `decodeFallback` (regra 6 — nunca silencioso). O fake de
 * teste injeta um worker que tambem delega a `decodeTileMessage`, entao o teste do
 * caminho de worker exercita o codigo real de decode.
 *
 * == #3 — cache LRU com teto de memoria (default 512 MB) ==
 * `memoryLimitBytes` mede o `byteLength` REAL do ArrayBuffer retido pelas views do tile
 * (`tile.position.buffer`) — nunca estimativa por starCount. A insercao subtrai os bytes
 * dos tiles evictados de `totalBytes`; a soma nunca duplica. Politica de borda: um tile
 * maior que o teto inteiro PERMANECE em cache (evictar o proprio tile faria o loader
 * refetchar a cada load; o LRU faz o melhor possivel e o evento `tileEvicted` registra).
 *
 * == #4 — abort por consumidor com refcount (AbortController) ==
 * `load(url, { signal })` registra o signal como consumidor do request em voo. Abort de
 * UM consumidor NAO cancela o fetch compartilhado — outros consumidores da mesma URL
 * ainda o querem. Quando o ULTIMO consumidor aborta, o fetch e cancelado
 * (`controller.abort()`), o voo sai do mapa de dedup e `fetchAborted` e emitido.
 * Consumidor sem signal nunca pode cancelar (nao tem como sair cedo) e, portanto,
 * nunca dispara o cancelamento. Signal ja abortado antes do load rejeita imediatamente,
 * sem request. Abort nunca gera retry.
 *
 * == #5 — deduplicacao ==
 * Um mapa URL -> InFlight garante que dois loads concorrentes da mesma URL compartilhem
 * UM fetch: o segundo aguarda na lista de waiters do MESMO voo e recebe o mesmo tile
 * decodificado. Voo em retry tambem e compartilhado (a dedup vale do inicio ao fim).
 *
 * == #6 — retry com backoff exponencial jitterizado ==
 * Retryable: falha de rede (fetch throw ou corpo truncado no meio do download),
 * status >= 500, e erros de decode que indicam download corrompido (`BAD_MAGIC`,
 * `BUFFER_LENGTH_MISMATCH`, `BUFFER_TOO_SHORT`). NAO retryable: `SCHEMA_VERSION_MISMATCH`
 * (o dado esta errado para sempre — a correcao e recarregar o manifest, nao repetir o
 * download), status 4xx, abort do consumidor. Default: 3 tentativas, base 250 ms,
 * jitter em [0.5, 1] (`delayMs = round(base * 2^(tentativa-1) * (0.5 + 0.5*rand()))`).
 * Falha final rejeita com `TileLoadError` estruturado (code/url/attempts/cause) e o
 * consumidor decide — a cena nao trava porque o TileSelector do GU-803 trata erro como
 * "tile nao disponivel".
 *
 * == Observabilidade (regra 6) ==
 * Todo evento relevante — fetch iniciado, retry (com o delay calculado), abort do ultimo
 * consumidor, tile em cache, eviction (url + bytes + total), falha final, fallback de
 * decode — sai pelo callback `onEvent`. Nada de console.log no pacote.
 *
 * == Determinismo (testes) ==
 * `fetchFn`, `decodeWorkerFactory`, `delay` e `rand` sao injetaveis; os testes usam
 * servidor HTTP local servindo tiles sinteticos do @gu/schema (`generateSyntheticTile`),
 * delay no-op e PRNG fixo — zero timers reais fragil e zero Math.random nos dados.
 */

import { TileDecodeError, type DecodedTile } from '@gu/schema';
import {
  decodeTileMessage,
  type DecodeRequest,
  type DecodeResponse,
} from './decode.worker.js';

/** Teto padrao do cache LRU: 512 MB (ADR-tiles, "LRU com teto de memoria default 512 MB"). */
export const DEFAULT_MEMORY_LIMIT_BYTES = 512 * 1024 * 1024;

/** Numero total de tentativas de fetch por padrao (1 + 2 retries). */
export const DEFAULT_MAX_ATTEMPTS = 3;

/** Base do backoff exponencial em ms (a tentativa 1 falha -> ~250 ms antes da 2a). */
export const DEFAULT_BACKOFF_BASE_MS = 250;

/** Causa estruturada da falha final de um load — o consumidor decide o que fazer. */
export type TileLoadErrorCode = 'ABORTED' | 'HTTP' | 'NETWORK' | 'DECODE';

/**
 * Erro final de `load()`. Tem `name` proprio e `code` estruturado (como `TileDecodeError`
 * do codec) porque o consumidor precisa distinguir "o usuario cancelou" de "HTTP 404" de
 * "tile de outra versao" sem inspecionar mensagem. `attempts` diz quantas tentativas
 * foram feitas; `cause` carrega o erro original (ex.: o `TileDecodeError`).
 */
export class TileLoadError extends Error {
  override readonly name = 'TileLoadError';

  constructor(
    readonly code: TileLoadErrorCode,
    readonly url: string,
    message: string,
    readonly attempts: number,
    cause?: unknown,
  ) {
    super(message, { cause });
  }
}

/**
 * Eventos observaveis do loader (regra 6 — "eviction e retries devem ser observaveis/
 * logados, nao escondidos"). Nenhum evento significa erro em si; `loadFailed` carrega o
 * `TileLoadError` estruturado.
 */
export type TileLoaderEvent =
  | { readonly type: 'fetchStarted'; readonly url: string; readonly attempt: number }
  | {
      readonly type: 'fetchRetry';
      readonly url: string;
      /** Tentativa que FALHOU (1-based); `delayMs` e o tempo antes da proxima. */
      readonly attempt: number;
      readonly delayMs: number;
      readonly error: unknown;
    }
  | { readonly type: 'fetchAborted'; readonly url: string }
  | { readonly type: 'tileCached'; readonly url: string; readonly bytes: number; readonly totalBytes: number }
  | { readonly type: 'tileEvicted'; readonly url: string; readonly bytes: number; readonly totalBytes: number }
  | { readonly type: 'loadFailed'; readonly url: string; readonly error: TileLoadError }
  | { readonly type: 'decodeFallback'; readonly reason: 'no-worker' | 'worker-failed' };

/** Contrato minimo de um worker de decode — real (Web Worker) ou fake de teste. */
export interface TileDecodeWorkerLike {
  postMessage(message: DecodeRequest, transfer?: Transferable[]): void;
  onmessage: ((event: MessageEvent<DecodeResponse>) => void) | null;
  onerror: ((event: ErrorEvent) => void) | null;
  terminate(): void;
}

/** Opcoes de construcao do loader — todas injetaveis para determinismo nos testes. */
export interface TileLoaderOptions {
  /** Teto do cache LRU em bytes. Default: `DEFAULT_MEMORY_LIMIT_BYTES` (512 MB). */
  readonly memoryLimitBytes?: number;
  /** Total de tentativas de fetch (1 + retries). Default: 3. */
  readonly maxAttempts?: number;
  /** Base do backoff exponencial em ms. Default: 250. */
  readonly backoffBaseMs?: number;
  /** fetch injetavel (testes). Default: `globalThis.fetch`. */
  readonly fetchFn?: typeof fetch;
  /** Factory do worker de decode (testes). Default: Worker real com fallback inline. */
  readonly decodeWorkerFactory?: () => TileDecodeWorkerLike;
  /** Delay de backoff injetavel (testes) — default: setTimeout. */
  readonly delay?: (ms: number) => Promise<void>;
  /** PRNG do jitter do backoff (testes) — default: Math.random. */
  readonly rand?: () => number;
  /** Callback observavel (regra 6). */
  readonly onEvent?: (event: TileLoaderEvent) => void;
}

/** Entrada do cache LRU. `accessStamp` cresce a cada acesso; o menor = menos recente. */
interface CacheEntry {
  readonly url: string;
  readonly tile: DecodedTile;
  /** `byteLength` REAL do buffer retido pelas views do tile — nunca estimativa. */
  readonly bytes: number;
  accessStamp: number;
}

/** Consumidor individual de um voo compartilhado (dedup #5 / abort #4). */
interface FlightWaiter {
  /** Signal do consumidor; `undefined` = consumidor que nao pode cancelar. */
  readonly signal: AbortSignal | undefined;
  readonly resolve: (tile: DecodedTile) => void;
  readonly reject: (error: TileLoadError) => void;
  /** Roda quando o signal aborta; remove o waiter do voo (refcount). */
  readonly onAbort: () => void;
}

/** Um request em voo compartilhado por N consumidores (Map URL -> InFlight). */
interface InFlight {
  readonly url: string;
  /** Controller COMPARTILHADO: aborta so quando o ultimo consumidor sai (#4). */
  readonly controller: AbortController;
  readonly waiters: FlightWaiter[];
}

/** Transporte de decode: worker real, fake de teste ou fallback inline. */
interface DecodeTransport {
  /** Decodifica `buffer`; rejeita com `TileDecodeError` (do @gu/schema) em falha. */
  decode(buffer: ArrayBuffer): Promise<DecodedTile>;
  terminate(): void;
}

/** Erro interno: status HTTP final (nao retryable abaixo de 500). */
class FetchHttpError extends Error {
  constructor(readonly status: number) {
    super(`HTTP ${status}`);
  }
}

/** Erro interno: falha de rede (fetch throw ou corpo truncado no meio do download). */
class FetchNetworkError extends Error {
  constructor(cause: unknown) {
    super('falha de rede no fetch', { cause });
  }
}

/** Delay real de backoff (o teste injeta no-op para nao criar timers pendurados). */
function defaultDelay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Detecta abort por NOME, nao por `instanceof DOMException` — o DOMException do undici
 * (Node) e o do browser/jsdom sao de realms diferentes, e o `name` e o contrato estavel.
 */
function isAbortError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'name' in error &&
    (error as { readonly name?: unknown }).name === 'AbortError'
  );
}

/** Classifica a falha de uma tentativa: retryable ou final (#6). */
function isRetryable(error: unknown): boolean {
  if (error instanceof FetchHttpError) return error.status >= 500;
  if (error instanceof FetchNetworkError) return true;
  if (error instanceof TileDecodeError) return error.code !== 'SCHEMA_VERSION_MISMATCH';
  // Erro desconhecido: retry e a opcao segura — e sera observado pelo evento `fetchRetry`.
  return true;
}

/** Converte a falha final em `TileLoadError` estruturado, preservando a causa. */
function toLoadError(error: unknown, url: string, attempts: number): TileLoadError {
  if (error instanceof FetchHttpError) {
    return new TileLoadError('HTTP', url, `HTTP ${error.status} apos ${attempts} tentativa(s)`, attempts, error);
  }
  if (error instanceof TileDecodeError) {
    return new TileLoadError('DECODE', url, `decode falhou (${error.code}) apos ${attempts} tentativa(s): ${error.message}`, attempts, error);
  }
  if (error instanceof FetchNetworkError) {
    return new TileLoadError('NETWORK', url, `falha de rede apos ${attempts} tentativa(s)`, attempts, error);
  }
  return new TileLoadError('NETWORK', url, `falha desconhecida apos ${attempts} tentativa(s): ${String(error)}`, attempts, error);
}

/**
 * Transporte via Web Worker real: `postMessage` com transferable (o buffer sai do main
 * thread sem copia) e mapa de ids pendentes. A resposta chega com o buffer transferido
 * de volta — as views do tile continuam sobre o unico ArrayBuffer (zero-copy #2).
 */
class WorkerDecodeTransport implements DecodeTransport {
  private nextId = 1;
  private readonly pending = new Map<
    number,
    { readonly resolve: (tile: DecodedTile) => void; readonly reject: (error: unknown) => void }
  >();

  constructor(private readonly worker: TileDecodeWorkerLike) {
    this.worker.onmessage = (message) => this.handle(message.data);
    // Erro de runtime no worker (fora dos TileDecodeError serializados): falha todos os
    // pedidos pendentes em vez de deixar promessas penduradas para sempre.
    this.worker.onerror = () => {
      const failure = new FetchNetworkError(new Error('worker de decode falhou'));
      for (const { reject } of this.pending.values()) {
        reject(failure);
      }
      this.pending.clear();
    };
  }

  decode(buffer: ArrayBuffer): Promise<DecodedTile> {
    const id = this.nextId;
    this.nextId += 1;
    return new Promise<DecodedTile>((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.worker.postMessage({ id, buffer }, [buffer]);
    });
  }

  private handle(response: DecodeResponse): void {
    const entry = this.pending.get(response.id);
    if (entry === undefined) {
      return; // resposta tardia ou duplicada — o pedido ja foi resolvido/descartado
    }
    this.pending.delete(response.id);
    if ('result' in response) {
      entry.resolve(response.result);
    } else {
      // Reconstroi o TileDecodeError REAL do @gu/schema a partir do envelope — o
      // classificador de retry (isRetryable) e o consumidor veem o mesmo erro que o
      // fallback inline veria.
      entry.reject(new TileDecodeError(response.error.code, response.error.message));
    }
  }

  terminate(): void {
    this.worker.terminate();
  }
}

/**
 * Fallback honesto (regra 6): sem `Worker` no ambiente (jsdom, SSR), decodifica na
 * thread principal chamando a MESMA funcao pura do worker (`decodeTileMessage`). NUNCA
 * uma segunda implementacao do parse — divergencia entre caminhos produziria lixo
 * silencioso, e e exatamente o que o codec unico existe para impedir.
 */
class InlineDecodeTransport implements DecodeTransport {
  decode(buffer: ArrayBuffer): Promise<DecodedTile> {
    const response = decodeTileMessage({ id: 0, buffer });
    if ('result' in response) {
      return Promise.resolve(response.result);
    }
    const { code, message } = response.error;
    return Promise.reject(new TileDecodeError(code, message));
  }

  terminate(): void {
    // sem worker para terminar
  }
}

/**
 * Carrega tiles por URL com decode em worker, dedup de requests em voo, abort com
 * refcount e cache LRU com teto de memoria. Ver o cabecalho do arquivo para a politica
 * completa de cada criterio de aceite.
 */
export class TileLoader {
  readonly memoryLimitBytes: number;

  private readonly maxAttempts: number;
  private readonly backoffBaseMs: number;
  private readonly fetchFn: typeof fetch;
  private readonly decodeWorkerFactory: (() => TileDecodeWorkerLike) | undefined;
  private readonly delay: (ms: number) => Promise<void>;
  private readonly rand: () => number;
  private readonly onEvent: ((event: TileLoaderEvent) => void) | undefined;

  /** Cache LRU: URL -> entrada. Ordem de insercao e irrelevante; `accessStamp` decide. */
  private readonly cache = new Map<string, CacheEntry>();
  /** Dedup: URL -> request em voo (#5). */
  private readonly inFlight = new Map<string, InFlight>();
  private totalBytes = 0;
  private accessStamp = 0;
  private transport: DecodeTransport | undefined;

  constructor(options: TileLoaderOptions = {}) {
    this.memoryLimitBytes = options.memoryLimitBytes ?? DEFAULT_MEMORY_LIMIT_BYTES;
    this.maxAttempts = options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
    this.backoffBaseMs = options.backoffBaseMs ?? DEFAULT_BACKOFF_BASE_MS;
    this.fetchFn = options.fetchFn ?? globalThis.fetch.bind(globalThis);
    this.decodeWorkerFactory = options.decodeWorkerFactory;
    this.delay = options.delay ?? defaultDelay;
    this.rand = options.rand ?? Math.random;
    this.onEvent = options.onEvent;

    // Fail fast: um teto invalido em silencio seria "vai que cabe" — politica proibida.
    if (!(this.memoryLimitBytes > 0)) {
      throw new RangeError(`memoryLimitBytes deve ser > 0, recebido: ${this.memoryLimitBytes}`);
    }
    if (!(this.maxAttempts >= 1)) {
      throw new RangeError(`maxAttempts deve ser >= 1, recebido: ${this.maxAttempts}`);
    }
    if (!(this.backoffBaseMs > 0)) {
      throw new RangeError(`backoffBaseMs deve ser > 0, recebido: ${this.backoffBaseMs}`);
    }
  }

  /**
   * Carrega (ou devolve do cache) o tile da `url`.
   *
   * - Cache hit (#3): toca o LRU e devolve o tile — nenhum request.
   * - Em voo (#5): registra o `signal` como consumidor e aguarda o MESMO fetch.
   * - Novo: inicia o voo e registra o primeiro consumidor.
   *
   * `signal` abortado (no chamador ou ja antes da chamada) rejeita com
   * `TileLoadError('ABORTED')`; abort do ultimo consumidor cancela o fetch (#4).
   */
  async load(url: string, options: { readonly signal?: AbortSignal } = {}): Promise<DecodedTile> {
    const { signal } = options;

    const hit = this.cache.get(url);
    if (hit !== undefined) {
      hit.accessStamp = ++this.accessStamp; // touch LRU
      return hit.tile;
    }

    let flight = this.inFlight.get(url);
    if (flight === undefined) {
      flight = this.startFlight(url);
      this.inFlight.set(url, flight);
    }
    return this.joinFlight(flight, url, signal);
  }

  /** Soma dos `byteLength` reais dos buffers no cache (nunca estimativa). */
  memoryBytes(): number {
    return this.totalBytes;
  }

  /** Quantos tiles estao no cache. */
  cachedTileCount(): number {
    return this.cache.size;
  }

  /** Quantos requests unicos estao em voo (dedup). */
  inFlightCount(): number {
    return this.inFlight.size;
  }

  /**
   * Limpeza: aborta voos em voo, esvazia o cache e termina o worker. Idempotente; o
   * loader continua utilizavel (o transporte e recriado sob demanda no proximo load).
   */
  dispose(): void {
    for (const flight of this.inFlight.values()) {
      flight.controller.abort();
    }
    this.inFlight.clear();
    this.cache.clear();
    this.totalBytes = 0;
    this.transport?.terminate();
    this.transport = undefined;
  }

  // -----------------------------------------------------------------------------------
  // Ciclo de vida de um voo (fetch + decode + retry)
  // -----------------------------------------------------------------------------------

  private startFlight(url: string): InFlight {
    const flight: InFlight = { url, controller: new AbortController(), waiters: [] };
    // O laco roda em background; os waiters sao a unica continuacao observavel.
    void this.runFlight(flight);
    return flight;
  }

  private async runFlight(flight: InFlight): Promise<void> {
    const { url, controller } = flight;
    let attempt = 0;
    for (;;) {
      attempt += 1;
      this.emit({ type: 'fetchStarted', url, attempt });
      try {
        const buffer = await this.fetchOnce(url, controller.signal);
        const tile = await this.decodeOnce(buffer);
        this.insertCache(url, tile);
        this.settleFlight(flight, { ok: true, tile });
        return;
      } catch (error) {
        if (isAbortError(error) || controller.signal.aborted) {
          // Abort do ultimo consumidor: os waiters ja foram rejeitados no caminho de
          // abort; este settle so fecha o laco (e o caso sem waiters restantes).
          this.settleFlight(flight, {
            ok: false,
            error: new TileLoadError('ABORTED', url, 'request abortado', attempt, error),
          });
          return;
        }
        if (isRetryable(error) && attempt < this.maxAttempts) {
          const delayMs = this.backoffDelayMs(attempt);
          this.emit({ type: 'fetchRetry', url, attempt, delayMs, error });
          await this.delay(delayMs);
          // Durante o backoff o ultimo consumidor pode ter abortado: o laco deve parar.
          if (controller.signal.aborted) {
            this.settleFlight(flight, {
              ok: false,
              error: new TileLoadError('ABORTED', url, 'request abortado durante o backoff', attempt),
            });
            return;
          }
          continue;
        }
        const loadError = toLoadError(error, url, attempt);
        this.emit({ type: 'loadFailed', url, error: loadError });
        this.settleFlight(flight, { ok: false, error: loadError });
        return;
      }
    }
  }

  private async fetchOnce(url: string, signal: AbortSignal): Promise<ArrayBuffer> {
    let response: Response;
    try {
      response = await this.fetchFn(url, { signal });
    } catch (error) {
      if (isAbortError(error)) throw error; // abort do consumidor: nunca retry (#4)
      throw new FetchNetworkError(error);
    }
    if (!response.ok) {
      throw new FetchHttpError(response.status);
    }
    try {
      return await response.arrayBuffer();
    } catch (error) {
      if (isAbortError(error)) throw error;
      // O corpo truncou no meio do download — rede, retryable (#6).
      throw new FetchNetworkError(error);
    }
  }

  private async decodeOnce(buffer: ArrayBuffer): Promise<DecodedTile> {
    // Classificacao de retry por `TileDecodeError.code` acontece no runFlight;
    // aqui so se transporta o buffer ate o decode (worker ou fallback inline).
    return this.getTransport().decode(buffer);
  }

  /** Backoff exponencial jitterizado: `round(base * 2^(tentativa-1) * (0.5 + 0.5*rand()))`. */
  private backoffDelayMs(failedAttempt: number): number {
    const jitter = 0.5 + 0.5 * this.rand();
    return Math.round(this.backoffBaseMs * 2 ** (failedAttempt - 1) * jitter);
  }

  // -----------------------------------------------------------------------------------
  // Cache LRU (#3)
  // -----------------------------------------------------------------------------------

  private insertCache(url: string, tile: DecodedTile): void {
    // byteLength REAL do buffer retido pelas views do tile (40 + 36N) — nunca uma
    // estimativa por starCount. O buffer nao precisa ser guardado a parte: as views o
    // retem, e e dele que se mede a memoria.
    const bytes = tile.position.buffer.byteLength;
    this.totalBytes += bytes;
    this.cache.set(url, { url, tile, bytes, accessStamp: ++this.accessStamp });
    this.emit({ type: 'tileCached', url, bytes, totalBytes: this.totalBytes });

    // Eviction: enquanto estourar o teto, remove o menos recentemente usado. O laco
    // nunca evicta o tile recem-inserido (size > 1): um tile maior que o teto inteiro
    // permanece em cache — a alternativa (rejeitar o tile) faria o loader refetchar a
    // cada load e travaria tiles legitimos. Documentado no cabecalho.
    while (this.totalBytes > this.memoryLimitBytes && this.cache.size > 1) {
      const victim = this.leastRecentlyUsed();
      if (victim === undefined) {
        break; // inalcancavel com size > 1, mas o guard custa nada
      }
      this.totalBytes -= victim.bytes; // subtracao exata — nunca duplica contagem
      this.cache.delete(victim.url);
      this.emit({ type: 'tileEvicted', url: victim.url, bytes: victim.bytes, totalBytes: this.totalBytes });
    }
  }

  private leastRecentlyUsed(): CacheEntry | undefined {
    let best: CacheEntry | undefined;
    for (const entry of this.cache.values()) {
      if (best === undefined || entry.accessStamp < best.accessStamp) {
        best = entry;
      }
    }
    return best;
  }

  // -----------------------------------------------------------------------------------
  // Dedup + abort com refcount (#4 e #5)
  // -----------------------------------------------------------------------------------

  private joinFlight(
    flight: InFlight,
    url: string,
    signal: AbortSignal | undefined,
  ): Promise<DecodedTile> {
    return new Promise<DecodedTile>((resolve, reject) => {
      if (signal !== undefined && signal.aborted) {
        // Signal ja morto antes de chegar: rejeita sem request nenhum.
        reject(new TileLoadError('ABORTED', url, 'signal ja abortado antes do load', 0));
        return;
      }

      const onAbort = (): void => {
        const index = flight.waiters.indexOf(waiter);
        if (index < 0) {
          return; // o voo ja assentou e removeu este waiter
        }
        flight.waiters.splice(index, 1);
        signal?.removeEventListener('abort', onAbort);
        reject(new TileLoadError('ABORTED', url, 'consumidor abortou o pedido', 1));
        if (flight.waiters.length === 0) {
          // ULTIMO consumidor saiu: o request compartilhado nao interessa mais a
          // ninguem. Cancela o fetch, tira o voo da dedup (para um load futuro
          // comecar limpo) e registra. Consumidores sem signal nunca chegam aqui
          // (nao ha como sairem cedo) — politica de refcount documentada.
          flight.controller.abort();
          if (this.inFlight.get(url) === flight) {
            this.inFlight.delete(url);
          }
          this.emit({ type: 'fetchAborted', url });
        }
      };

      const waiter: FlightWaiter = { signal, resolve, reject, onAbort };
      if (signal !== undefined) {
        signal.addEventListener('abort', onAbort, { once: true });
      }
      flight.waiters.push(waiter);
    });
  }

  /** Assenta o voo: resolve/rejeita todos os waiters e limpa a dedup e os listeners. */
  private settleFlight(
    flight: InFlight,
    outcome: { readonly ok: true; readonly tile: DecodedTile } | { readonly ok: false; readonly error: TileLoadError },
  ): void {
    if (this.inFlight.get(flight.url) === flight) {
      this.inFlight.delete(flight.url);
    }
    const waiters = flight.waiters.splice(0);
    for (const waiter of waiters) {
      if (waiter.signal !== undefined) {
        waiter.signal.removeEventListener('abort', waiter.onAbort);
      }
      if (outcome.ok) {
        waiter.resolve(outcome.tile);
      } else {
        waiter.reject(outcome.error);
      }
    }
  }

  // -----------------------------------------------------------------------------------
  // Transporte de decode (#2)
  // -----------------------------------------------------------------------------------

  private getTransport(): DecodeTransport {
    if (this.transport === undefined) {
      if (this.decodeWorkerFactory !== undefined) {
        // Factory injetada (testes): o fake delega a `decodeTileMessage` — a MESMA
        // funcao pura do worker real. Decisao do consumidor, sem evento de fallback.
        this.transport = new WorkerDecodeTransport(this.decodeWorkerFactory());
      } else if (typeof Worker !== 'undefined') {
        try {
          this.transport = new WorkerDecodeTransport(
            new Worker(new URL('./decode.worker.js', import.meta.url), { type: 'module' }),
          );
        } catch {
          // CSP ou ambiente sem permissao de worker: fallback honesto, nunca silencioso.
          this.emit({ type: 'decodeFallback', reason: 'worker-failed' });
          this.transport = new InlineDecodeTransport();
        }
      } else {
        this.emit({ type: 'decodeFallback', reason: 'no-worker' });
        this.transport = new InlineDecodeTransport();
      }
    }
    return this.transport;
  }

  private emit(event: TileLoaderEvent): void {
    this.onEvent?.(event);
  }
}
