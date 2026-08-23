/**
 * Testes do TileLoader (GU-802, L8) — src/octree/loader.test.ts.
 *
 * Harness: servidor HTTP local (node:http) servindo tiles binarios REAIS gerados por
 * `generateSyntheticTile` do @gu/schema (mesmo codec de producao — o GU-802 nunca
 * fabrica bytes de tile na mao). O servidor conta requests e aborts por path, e cada
 * rota declara uma sequencia de outcomes (tile / status / hang / destroy), repetindo o
 * ultimo — e isso que permite simular "500, 500, 200" e "rede caiu, depois OK".
 *
 * Mapeamento criterio -> teste:
 *   1. decode via decodeTile de @gu/schema  -> "load por URL devolve o tile correto"
 *   2. decode em worker (funcao pura unica) -> fake worker que delega a decodeTileMessage
 *   3. LRU com teto medindo byteLength real -> eviction / touch / tile > teto
 *   4. abort com refcount (AbortController)  -> hang + abort do ultimo consumidor
 *   5. dedup de requests em voo              -> 2 loads concorrentes = 1 fetch
 *   6. retry com backoff e classificacao     -> 500x2+ok / persistente / schema mismatch
 *   7. servidor local + eviction ao estourar -> (mesma suite; servidor e o harness)
 *
 * Determinismo: tiles com seed fixa (mulberry32), PRNG do backoff injetado em 0.5,
 * delay de backoff injetado como no-op (zero timers reais pendurados — vitest reclama
 * de setTimeout solto). Unicos timers reais: o `waitFor` com polling boundado (abort
 * precisa ser observado pelo servidor, o que exige espera real).
 */

import { createServer, type Server } from 'node:http';
import { beforeEach, afterEach, describe, expect, it } from 'vitest';
import {
  TILE_SCHEMA_VERSION,
  TileDecodeError,
  decodeTile,
  generateSyntheticTile,
  tileByteLength,
} from '@gu/schema';
import { decodeTileMessage, type DecodeRequest } from './decode.worker.js';
import {
  DEFAULT_MEMORY_LIMIT_BYTES,
  TileLoader,
  TileLoadError,
  type TileDecodeWorkerLike,
  type TileLoaderEvent,
} from './TileLoader.js';

// ---------------------------------------------------------------------------------------
// Servidor HTTP local
// ---------------------------------------------------------------------------------------

/** Um outcome da rota de um path; a sequencia repete o ULTIMO elemento. */
type Outcome =
  | { readonly kind: 'tile'; readonly buffer: ArrayBuffer }
  | { readonly kind: 'status'; readonly status: number }
  | { readonly kind: 'hang' }
  | { readonly kind: 'destroy' };

const HANG: Outcome = { kind: 'hang' };
const DESTROY: Outcome = { kind: 'destroy' };

function tileOutcome(buffer: ArrayBuffer): Outcome {
  return { kind: 'tile', buffer };
}

function statusOutcome(status: number): Outcome {
  return { kind: 'status', status };
}

interface PathState {
  readonly outcomes: readonly Outcome[];
  calls: number;
  aborts: number;
}

interface TileServerState {
  readonly baseUrl: string;
  readonly states: Map<string, PathState>;
  readonly close: () => Promise<void>;
}

function addRoute(server: TileServerState, path: string, ...outcomes: readonly Outcome[]): void {
  server.states.set(path, { outcomes, calls: 0, aborts: 0 });
}

function requestsFor(server: TileServerState, path: string): number {
  return server.states.get(path)?.calls ?? 0;
}

function abortsFor(server: TileServerState, path: string): number {
  return server.states.get(path)?.aborts ?? 0;
}

async function startTileServer(): Promise<TileServerState> {
  const states = new Map<string, PathState>();

  const server: Server = createServer((req, res) => {
    const pathname = (req.url ?? '').split('?')[0] ?? '';
    const state = states.get(pathname);
    if (state === undefined) {
      res.writeHead(404, { 'content-type': 'text/plain' });
      res.end('rota inexistente');
      return;
    }
    // Repete o ultimo outcome apos a sequencia acabar (ex.: 500, 500, ok, ok, ok...).
    const outcome = state.outcomes[Math.min(state.calls, state.outcomes.length - 1)];
    state.calls += 1;
    if (outcome === undefined) {
      res.writeHead(404);
      res.end();
      return;
    }
    switch (outcome.kind) {
      case 'tile': {
        res.writeHead(200, { 'content-type': 'application/octet-stream' });
        res.end(Buffer.from(outcome.buffer));
        return;
      }
      case 'status': {
        res.writeHead(outcome.status, { 'content-type': 'text/plain' });
        res.end(`status ${outcome.status}`);
        return;
      }
      case 'hang': {
        // Nunca responde; conta o abort do cliente no socket. `res.on('close')` com
        // `writableEnded === false` e o sinal confiavel em Node >= 16; `req.on('aborted')`
        // (deprecado mas presente) reforca. O assert usa >= 1, entao dupla contagem nao
        // quebra nada.
        req.on('aborted', () => {
          state.aborts += 1;
        });
        res.on('close', () => {
          if (!res.writableEnded) {
            state.aborts += 1;
          }
        });
        return;
      }
      case 'destroy': {
        // Mata o socket no meio — o cliente ve falha de rede (ECONNRESET).
        res.destroy();
        return;
      }
    }
  });

  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const address = server.address();
  if (address === null || typeof address === 'string') {
    throw new Error('servidor sem endereco');
  }

  const close = async (): Promise<void> => {
    // closeAllConnections destroi os sockets keep-alive do undici — sem isso o close
    // ficaria esperando conexoes ociosas para sempre.
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    });
  };

  return { baseUrl: `http://127.0.0.1:${address.port}`, states, close };
}

/**
 * Espera real com polling boundado: usada SO para observar efeitos no servidor (abort no
 * socket, request que chegou). O resto da suite roda sem timers reais.
 */
async function waitFor(condition: () => boolean, timeoutMs = 3000, intervalMs = 10): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) {
      throw new Error('waitFor: condicao nao satisfeita dentro do prazo');
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
}

// ---------------------------------------------------------------------------------------
// Fake de worker: delega a decodeTileMessage — a MESMA funcao pura do worker real.
// NUNCA reimplementa o parse (regra inviolavel #4): sem isso o teste de worker
// exercitaria um decode de mentira e o GU-802 estaria verde com o parse certo quebrado.
// ---------------------------------------------------------------------------------------

interface FakeDecodeWorkerHandle {
  readonly state: {
    posts: number;
    messages: DecodeRequest[];
    terminated: boolean;
  };
  readonly worker: TileDecodeWorkerLike;
}

function createFakeDecodeWorker(): FakeDecodeWorkerHandle {
  const state: FakeDecodeWorkerHandle['state'] = { posts: 0, messages: [], terminated: false };
  const worker: TileDecodeWorkerLike = {
    // Menos params que a interface e permitido (funcao com menos params e atribuivel);
    // evita o param `transfer` nao usado (a config de eslint do repo nao ignora `_args`).
    postMessage(message: DecodeRequest): void {
      state.posts += 1;
      state.messages.push(message);
      // Mesma funcao pura do worker real (decode.worker.ts) — o unico decode existente.
      const response = decodeTileMessage(message);
      // Entrega pela propriedade `onmessage` do proprio worker — e onde o transporte
      // registra o handler (uma segunda copia em `state` dessincronizaria a entrega).
      queueMicrotask(() => {
        worker.onmessage?.(new MessageEvent('message', { data: response }));
      });
    },
    onmessage: null,
    onerror: null,
    terminate(): void {
      state.terminated = true;
    },
  };
  return { state, worker };
}

// ---------------------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------------------

/** Buffer corrompido com schemaVersion diferente — o resto do tile fica intacto. */
function withSchemaVersion(buffer: ArrayBuffer, version: number): ArrayBuffer {
  const copy = buffer.slice(0);
  new DataView(copy).setUint16(4, version, true);
  return copy;
}

function retriesOf(events: readonly TileLoaderEvent[]): Array<Extract<TileLoaderEvent, { type: 'fetchRetry' }>> {
  return events.filter((e): e is Extract<TileLoaderEvent, { type: 'fetchRetry' }> => e.type === 'fetchRetry');
}

function evictionsOf(events: readonly TileLoaderEvent[]): Array<Extract<TileLoaderEvent, { type: 'tileEvicted' }>> {
  return events.filter((e): e is Extract<TileLoaderEvent, { type: 'tileEvicted' }> => e.type === 'tileEvicted');
}

// ---------------------------------------------------------------------------------------
// Suite
// ---------------------------------------------------------------------------------------

let server: TileServerState;
let loader: TileLoader;
let events: TileLoaderEvent[];

beforeEach(async () => {
  server = await startTileServer();
  events = [];
  loader = new TileLoader({ onEvent: (event) => events.push(event) });
});

afterEach(async () => {
  loader.dispose();
  await server.close();
});

describe('decodeTileMessage — nucleo puro do worker (GU-802 criterio 2)', () => {
  it('tile valido devolve result com header e arrays iguais ao decodeTile de @gu/schema', () => {
    const gen = generateSyntheticTile({ stars: 64, seed: 7 });
    const response = decodeTileMessage({ id: 42, buffer: gen.buffer });
    expect('result' in response).toBe(true);
    if (!('result' in response)) return;
    expect(response.id).toBe(42);
    const expected = decodeTile(gen.buffer);
    expect(response.result.header).toEqual(expected.header);
    expect(Array.from(response.result.position)).toEqual(Array.from(expected.position));
    expect(Array.from(response.result.devId)).toEqual(Array.from(expected.devId));
    expect(response.result.position.buffer.byteLength).toBe(tileByteLength(64));
  });

  it('buffer menor que o header vira erro BUFFER_TOO_SHORT (envelope, nao throw)', () => {
    const response = decodeTileMessage({ id: 1, buffer: new ArrayBuffer(10) });
    expect('error' in response).toBe(true);
    if (!('error' in response)) return;
    expect(response.error.code).toBe('BUFFER_TOO_SHORT');
    expect(response.error.name).toBe('TileDecodeError');
  });

  it('magic errado vira erro BAD_MAGIC', () => {
    const gen = generateSyntheticTile({ stars: 8, seed: 1 });
    const copy = gen.buffer.slice(0);
    new DataView(copy).setUint32(0, 0xdeadbeef, true);
    const response = decodeTileMessage({ id: 2, buffer: copy });
    expect('error' in response).toBe(true);
    if (!('error' in response)) return;
    expect(response.error.code).toBe('BAD_MAGIC');
  });

  it('schemaVersion errado vira erro SCHEMA_VERSION_MISMATCH', () => {
    const gen = generateSyntheticTile({ stars: 8, seed: 1 });
    const response = decodeTileMessage({ id: 3, buffer: withSchemaVersion(gen.buffer, TILE_SCHEMA_VERSION + 1) });
    expect('error' in response).toBe(true);
    if (!('error' in response)) return;
    expect(response.error.code).toBe('SCHEMA_VERSION_MISMATCH');
  });

  it('buffer truncado vira erro BUFFER_LENGTH_MISMATCH', () => {
    const gen = generateSyntheticTile({ stars: 16, seed: 1 });
    const truncated = gen.buffer.slice(0, gen.buffer.byteLength - 7);
    const response = decodeTileMessage({ id: 4, buffer: truncated });
    expect('error' in response).toBe(true);
    if (!('error' in response)) return;
    expect(response.error.code).toBe('BUFFER_LENGTH_MISMATCH');
  });
});

describe('TileLoader — criterio 1: load por URL decodifica com decodeTile de @gu/schema', () => {
  it('load devolve o tile sintetico correto (starCount, devId, posicao, bbox, bytes reais)', async () => {
    const gen = generateSyntheticTile({ stars: 64, seed: 7 });
    addRoute(server, '/tiles/root.bin', tileOutcome(gen.buffer));

    const tile = await loader.load(server.baseUrl + '/tiles/root.bin');

    expect(tile.header.starCount).toBe(64);
    expect(tile.header.depth).toBe(0);
    expect(tile.header.bboxMin).toEqual(gen.bounds.min);
    expect(tile.header.bboxMax).toEqual(gen.bounds.max);
    // devId e sequencial 1..N por construcao do gerador sintetico.
    expect(tile.devId[0]).toBe(1);
    expect(tile.devId[63]).toBe(64);
    // Igual ao decodeTile direto — o loader nao reimplementa parse, apenas transporta.
    const expected = decodeTile(gen.buffer);
    expect(Array.from(tile.position)).toEqual(Array.from(expected.position));
    expect(Array.from(tile.metricMass)).toEqual(Array.from(expected.metricMass));
    expect(Array.from(tile.radius)).toEqual(Array.from(expected.radius));
    // Medicao REAL de memoria: o buffer retido pelas views tem exatamente 40 + 36N bytes.
    expect(tile.position.buffer.byteLength).toBe(tileByteLength(64));
    expect(requestsFor(server, '/tiles/root.bin')).toBe(1);
  });

  it('segundo load da mesma URL e cache hit: 1 fetch, tile identico', async () => {
    const gen = generateSyntheticTile({ stars: 50, seed: 3 });
    addRoute(server, '/tiles/cached.bin', tileOutcome(gen.buffer));

    const first = await loader.load(server.baseUrl + '/tiles/cached.bin');
    const second = await loader.load(server.baseUrl + '/tiles/cached.bin');

    expect(second).toBe(first); // mesmas views — zero copia entre cache e consumidor
    expect(requestsFor(server, '/tiles/cached.bin')).toBe(1);
    expect(loader.cachedTileCount()).toBe(1);
  });
});

describe('TileLoader — criterio 2: decode delegado a funcao pura do worker', () => {
  it('worker fake injetado recebe 1 mensagem e o tile sai correto (delega a decodeTileMessage)', async () => {
    const gen = generateSyntheticTile({ stars: 64, seed: 11 });
    addRoute(server, '/tiles/w.bin', tileOutcome(gen.buffer));
    const { state, worker } = createFakeDecodeWorker();
    const custom = new TileLoader({ decodeWorkerFactory: () => worker, onEvent: (e) => events.push(e) });

    const tile = await custom.load(server.baseUrl + '/tiles/w.bin');

    expect(state.posts).toBe(1);
    expect(state.messages[0]?.id).toBe(1); // primeiro id do transporte
    expect(state.messages[0]?.buffer.byteLength).toBe(tileByteLength(64));
    expect(state.terminated).toBe(false); // so o dispose termina
    expect(tile.header.starCount).toBe(64);
    expect(Array.from(tile.devId)).toEqual(Array.from(decodeTile(gen.buffer).devId));
    // Caminho do worker foi usado: sem evento de fallback inline.
    expect(events.some((e) => e.type === 'decodeFallback')).toBe(false);
  });

  it('sem Worker no ambiente o decode cai no fallback inline pela MESMA funcao pura, com evento', async () => {
    // Premissa do ambiente de teste (jsdom): sem o global Worker, o caminho real do
    // worker nao roda aqui — mas o fallback usa decodeTileMessage, ja coberto acima.
    expect(typeof Worker).toBe('undefined');
    const gen = generateSyntheticTile({ stars: 32, seed: 5 });
    addRoute(server, '/tiles/f.bin', tileOutcome(gen.buffer));

    const tile = await loader.load(server.baseUrl + '/tiles/f.bin');

    expect(tile.header.starCount).toBe(32);
    expect(Array.from(tile.position)).toEqual(Array.from(decodeTile(gen.buffer).position));
    const fallbacks = events.filter(
      (e): e is Extract<TileLoaderEvent, { type: 'decodeFallback' }> => e.type === 'decodeFallback',
    );
    expect(fallbacks).toHaveLength(1);
    expect(fallbacks[0]?.reason).toBe('no-worker');
  });
});

describe('TileLoader — criterio 3: cache LRU com teto de memoria medindo byteLength real', () => {
  const TILE = generateSyntheticTile({ stars: 50, seed: 1 }); // 40 + 36*50 = 1840 bytes
  const TILE_BYTES = 1840;

  it('teto default e 512 MB (DEFAULT_MEMORY_LIMIT_BYTES)', () => {
    expect(loader.memoryLimitBytes).toBe(DEFAULT_MEMORY_LIMIT_BYTES);
    expect(loader.memoryLimitBytes).toBe(512 * 1024 * 1024);
  });

  it('eviction ao estourar o teto: o menos recente sai, os recentes ficam, bytes voltam ao teto', async () => {
    expect(TILE.buffer.byteLength).toBe(TILE_BYTES); // premissa do teste (bytes reais)
    addRoute(server, '/tiles/a.bin', tileOutcome(TILE.buffer));
    addRoute(server, '/tiles/b.bin', tileOutcome(TILE.buffer));
    addRoute(server, '/tiles/c.bin', tileOutcome(TILE.buffer));
    const custom = new TileLoader({ memoryLimitBytes: 2 * TILE_BYTES, onEvent: (e) => events.push(e) });
    const base = server.baseUrl;

    await custom.load(base + '/tiles/a.bin');
    await custom.load(base + '/tiles/b.bin');
    await custom.load(base + '/tiles/c.bin'); // estoura: evicta A (menos recente)

    expect(custom.cachedTileCount()).toBe(2);
    expect(custom.memoryBytes()).toBe(2 * TILE_BYTES); // soma dos byteLength REAIS, no teto exato
    expect(requestsFor(server, '/tiles/a.bin')).toBe(1); // A nao esta mais em cache
    expect(requestsFor(server, '/tiles/b.bin')).toBe(1);
    expect(requestsFor(server, '/tiles/c.bin')).toBe(1);

    const evictions = evictionsOf(events);
    expect(evictions).toHaveLength(1);
    expect(evictions[0]).toMatchObject({
      url: base + '/tiles/a.bin',
      bytes: TILE_BYTES,
      totalBytes: 2 * TILE_BYTES, // subtracao exata, nunca duplicada
    });

    // A recarregada volta pro cache evictando B (menos recente agora) — ciclo saudavel.
    await custom.load(base + '/tiles/a.bin');
    expect(requestsFor(server, '/tiles/a.bin')).toBe(2);
    expect(custom.memoryBytes()).toBe(2 * TILE_BYTES);
  });

  it('LRU respeita o acesso: tocar A a mantem; C evicta B, nao A', async () => {
    addRoute(server, '/tiles/a.bin', tileOutcome(TILE.buffer));
    addRoute(server, '/tiles/b.bin', tileOutcome(TILE.buffer));
    addRoute(server, '/tiles/c.bin', tileOutcome(TILE.buffer));
    const custom = new TileLoader({ memoryLimitBytes: 2 * TILE_BYTES, onEvent: (e) => events.push(e) });
    const base = server.baseUrl;

    await custom.load(base + '/tiles/a.bin');
    await custom.load(base + '/tiles/b.bin');
    await custom.load(base + '/tiles/a.bin'); // touch: A vira a mais recente
    await custom.load(base + '/tiles/c.bin'); // evicta B (menos recente), A fica

    const evictions = evictionsOf(events);
    expect(evictions).toHaveLength(1);
    expect(evictions[0]?.url).toBe(base + '/tiles/b.bin');
    expect(requestsFor(server, '/tiles/a.bin')).toBe(1); // hit no touch + hit no C
    await custom.load(base + '/tiles/b.bin');
    expect(requestsFor(server, '/tiles/b.bin')).toBe(2); // B precisou refetchar
  });

  it('tile maior que o teto inteiro permanece no cache (politica documentada)', async () => {
    addRoute(server, '/tiles/big.bin', tileOutcome(TILE.buffer));
    const custom = new TileLoader({ memoryLimitBytes: 500, onEvent: (e) => events.push(e) });

    await custom.load(server.baseUrl + '/tiles/big.bin');

    expect(custom.cachedTileCount()).toBe(1); // nunca se evicta o proprio tile
    expect(custom.memoryBytes()).toBe(TILE_BYTES);
    await custom.load(server.baseUrl + '/tiles/big.bin');
    expect(requestsFor(server, '/tiles/big.bin')).toBe(1); // cache hit — sem refetch
  });
});

describe('TileLoader — criterio 4: abort cancela request em voo (refcount por consumidor)', () => {
  it('abort do unico consumidor cancela o fetch (servidor ve o abort) e rejeita ABORTED', async () => {
    addRoute(server, '/tiles/hang.bin', HANG);
    const controller = new AbortController();
    const promise = loader.load(server.baseUrl + '/tiles/hang.bin', { signal: controller.signal });

    await waitFor(() => requestsFor(server, '/tiles/hang.bin') === 1);
    controller.abort();

    await expect(promise).rejects.toMatchObject({ name: 'TileLoadError', code: 'ABORTED' });
    await waitFor(() => abortsFor(server, '/tiles/hang.bin') >= 1); // o socket caiu
    expect(loader.inFlightCount()).toBe(0); // voo limpo da dedup — nada pendurado
    expect(retriesOf(events)).toHaveLength(0); // abort nunca gera retry
    expect(events.some((e) => e.type === 'fetchAborted')).toBe(true);
  });

  it('signal ja abortado antes do load rejeita ABORTED sem disparar nenhum request', async () => {
    const gen = generateSyntheticTile({ stars: 8, seed: 1 });
    addRoute(server, '/tiles/ok.bin', tileOutcome(gen.buffer));
    const controller = new AbortController();
    controller.abort();

    await expect(
      loader.load(server.baseUrl + '/tiles/ok.bin', { signal: controller.signal }),
    ).rejects.toMatchObject({ code: 'ABORTED' });
    expect(requestsFor(server, '/tiles/ok.bin')).toBe(0);
  });

  it('abort de UM consumidor nao cancela o fetch compartilhado; o ultimo sim (refcount)', async () => {
    addRoute(server, '/tiles/hang.bin', HANG);
    const c1 = new AbortController();
    const c2 = new AbortController();
    const p1 = loader.load(server.baseUrl + '/tiles/hang.bin', { signal: c1.signal });
    const p2 = loader.load(server.baseUrl + '/tiles/hang.bin', { signal: c2.signal });

    await waitFor(() => requestsFor(server, '/tiles/hang.bin') === 1); // dedup: 1 fetch
    c1.abort();
    await expect(p1).rejects.toMatchObject({ code: 'ABORTED' });
    expect(abortsFor(server, '/tiles/hang.bin')).toBe(0); // fetch ainda vivo p/ p2
    expect(loader.inFlightCount()).toBe(1);

    c2.abort();
    await expect(p2).rejects.toMatchObject({ code: 'ABORTED' });
    await waitFor(() => abortsFor(server, '/tiles/hang.bin') >= 1); // agora sim, ultimo saiu
    expect(loader.inFlightCount()).toBe(0);
  });

  it('abort durante o backoff rejeita ABORTED e nao faz nova tentativa', async () => {
    const gen = generateSyntheticTile({ stars: 8, seed: 1 });
    addRoute(server, '/tiles/slow.bin', statusOutcome(500), tileOutcome(gen.buffer));
    // Delay que nunca resolve: prende o laco de retry ate o abort do consumidor.
    const custom = new TileLoader({
      maxAttempts: 3,
      delay: () => new Promise(() => {}),
      onEvent: (e) => events.push(e),
    });
    const controller = new AbortController();
    const promise = custom.load(server.baseUrl + '/tiles/slow.bin', { signal: controller.signal });

    await waitFor(() => requestsFor(server, '/tiles/slow.bin') === 1);
    await waitFor(() => retriesOf(events).length === 1); // ja em backoff
    controller.abort();

    await expect(promise).rejects.toMatchObject({ code: 'ABORTED' });
    expect(requestsFor(server, '/tiles/slow.bin')).toBe(1); // sem tentativa 2
    expect(custom.inFlightCount()).toBe(0);
  });
});

describe('TileLoader — criterio 5: deduplicacao de requests em voo', () => {
  it('dois loads concorrentes da mesma URL geram exatamente 1 fetch', async () => {
    const gen = generateSyntheticTile({ stars: 50, seed: 9 });
    addRoute(server, '/tiles/shared.bin', tileOutcome(gen.buffer));

    const [t1, t2] = await Promise.all([
      loader.load(server.baseUrl + '/tiles/shared.bin'),
      loader.load(server.baseUrl + '/tiles/shared.bin'),
    ]);

    expect(requestsFor(server, '/tiles/shared.bin')).toBe(1);
    expect(t1.header.starCount).toBe(50);
    expect(Array.from(t1.devId)).toEqual(Array.from(t2.devId));
    expect(loader.inFlightCount()).toBe(0);
  });

  it('dedup vale durante o retry: 2 consumidores, 2 tentativas, mas 1 voo', async () => {
    const gen = generateSyntheticTile({ stars: 50, seed: 9 });
    addRoute(server, '/tiles/shaky.bin', statusOutcome(500), tileOutcome(gen.buffer));

    const [t1, t2] = await Promise.all([
      loader.load(server.baseUrl + '/tiles/shaky.bin'),
      loader.load(server.baseUrl + '/tiles/shaky.bin'),
    ]);

    // 2 tentativas (1 fetch compartilhado), nao 4 requests.
    expect(requestsFor(server, '/tiles/shaky.bin')).toBe(2);
    expect(events.filter((e) => e.type === 'fetchStarted')).toHaveLength(2);
    expect(t1.header.starCount).toBe(50);
    expect(t2.header.starCount).toBe(50);
  });
});

describe('TileLoader — criterio 6: retry com backoff e classificacao de erro', () => {
  const TILE = generateSyntheticTile({ stars: 50, seed: 13 });

  function loaderWithInjectedBackoff(maxAttempts: number): { loader: TileLoader; delays: number[] } {
    const delays: number[] = [];
    const custom = new TileLoader({
      maxAttempts,
      backoffBaseMs: 250,
      rand: () => 0.5, // jitter deterministico: delay = round(base * 2^(a-1) * 0.75)
      delay: async (ms) => {
        delays.push(ms);
      },
      onEvent: (e) => events.push(e),
    });
    return { loader: custom, delays };
  }

  it('500, 500, 200: resolve na 3a tentativa com backoff exponencial jitterizado', async () => {
    addRoute(server, '/tiles/flaky.bin', statusOutcome(500), statusOutcome(500), tileOutcome(TILE.buffer));
    const { loader: custom, delays } = loaderWithInjectedBackoff(3);

    const tile = await custom.load(server.baseUrl + '/tiles/flaky.bin');

    expect(tile.header.starCount).toBe(50);
    expect(requestsFor(server, '/tiles/flaky.bin')).toBe(3);
    expect(delays).toEqual([188, 375]); // 250*0.75 e 250*2*0.75, arredondados
    const retries = retriesOf(events);
    expect(retries.map((e) => [e.attempt, e.delayMs])).toEqual([
      [1, 188],
      [2, 375],
    ]);
    expect(events.filter((e) => e.type === 'fetchStarted')).toHaveLength(3);
    expect(events.filter((e) => e.type === 'loadFailed')).toHaveLength(0);
  });

  it('falha persistente rejeita TileLoadError estruturado e nao deixa promessa pendurada', async () => {
    addRoute(server, '/tiles/dead.bin', statusOutcome(500));
    const { loader: custom } = loaderWithInjectedBackoff(3);

    await expect(custom.load(server.baseUrl + '/tiles/dead.bin')).rejects.toMatchObject({
      name: 'TileLoadError',
      code: 'HTTP',
      url: server.baseUrl + '/tiles/dead.bin',
      attempts: 3,
    });
    expect(requestsFor(server, '/tiles/dead.bin')).toBe(3);
    expect(custom.inFlightCount()).toBe(0);
    expect(events.filter((e) => e.type === 'loadFailed')).toHaveLength(1);

    // O loader segue utilizavel: tile bom carrega normalmente depois.
    addRoute(server, '/tiles/good.bin', tileOutcome(TILE.buffer));
    const ok = await loader.load(server.baseUrl + '/tiles/good.bin');
    expect(ok.header.starCount).toBe(50);
  });

  it('limite de retries: maxAttempts 2 para apos 2 tentativas', async () => {
    addRoute(server, '/tiles/dead2.bin', statusOutcome(500));
    const { loader: custom } = loaderWithInjectedBackoff(2);

    await expect(custom.load(server.baseUrl + '/tiles/dead2.bin')).rejects.toMatchObject({
      code: 'HTTP',
      attempts: 2,
    });
    expect(requestsFor(server, '/tiles/dead2.bin')).toBe(2);
  });

  it('rede caiu (socket destruido) na 1a, tile na 2a: falha de rede e retryable', async () => {
    addRoute(server, '/tiles/net.bin', DESTROY, tileOutcome(TILE.buffer));
    const { loader: custom } = loaderWithInjectedBackoff(2);

    const tile = await custom.load(server.baseUrl + '/tiles/net.bin');

    expect(tile.header.starCount).toBe(50);
    expect(requestsFor(server, '/tiles/net.bin')).toBe(2);
  });

  it('fetchFn que lanca na 1a chamada (rede) faz retry e resolve na 2a', async () => {
    let calls = 0;
    const gen = generateSyntheticTile({ stars: 16, seed: 2 });
    const custom = new TileLoader({
      maxAttempts: 2,
      fetchFn: (async (input: RequestInfo | URL) => {
        if (typeof input !== 'string') {
          throw new TypeError('esperado URL string no fetch');
        }
        calls += 1;
        if (calls === 1) {
          throw new TypeError('falha de rede simulada');
        }
        return new Response(gen.buffer);
      }) as typeof fetch,
      onEvent: (e) => events.push(e),
    });

    const tile = await custom.load('https://tiles.test/rede.bin');

    expect(calls).toBe(2);
    expect(tile.header.starCount).toBe(16);
    expect(retriesOf(events)).toHaveLength(1);
  });

  it('SCHEMA_VERSION_MISMATCH NAO faz retry: 1 request so, rejeita DECODE com causa real', async () => {
    addRoute(server, '/tiles/v3.bin', tileOutcome(withSchemaVersion(TILE.buffer, TILE_SCHEMA_VERSION + 1)));
    const { loader: custom } = loaderWithInjectedBackoff(3);

    let caught: TileLoadError | undefined;
    try {
      await custom.load(server.baseUrl + '/tiles/v3.bin');
    } catch (error) {
      caught = error as TileLoadError;
    }

    expect(caught?.code).toBe('DECODE');
    expect(caught?.attempts).toBe(1); // uma unica tentativa, sem backoff
    expect(caught?.cause).toBeInstanceOf(TileDecodeError);
    expect((caught?.cause as TileDecodeError).code).toBe('SCHEMA_VERSION_MISMATCH');
    expect(requestsFor(server, '/tiles/v3.bin')).toBe(1);
    expect(retriesOf(events)).toHaveLength(0);
  });

  it('tile truncado (BUFFER_LENGTH_MISMATCH) faz retry: 1a truncado, 2a completo, resolve', async () => {
    const truncated = TILE.buffer.slice(0, TILE.buffer.byteLength - 10);
    addRoute(server, '/tiles/trunc.bin', tileOutcome(truncated), tileOutcome(TILE.buffer));
    const { loader: custom } = loaderWithInjectedBackoff(2);

    const tile = await custom.load(server.baseUrl + '/tiles/trunc.bin');

    expect(tile.header.starCount).toBe(50);
    expect(requestsFor(server, '/tiles/trunc.bin')).toBe(2);
    expect(retriesOf(events)).toHaveLength(1);
  });
});