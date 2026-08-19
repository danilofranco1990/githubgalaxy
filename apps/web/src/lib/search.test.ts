// Testes do cliente de busca (GU-703, L7-03) — apps/web/src/lib/search.test.ts.
//
// Partes:
//   1. unit puro: particionamento (searchShardKeyOf), matcher fuzzy (fuzzyPrefixScore) e
//      ranking (filterAndRankShard): tiers na ordem certa, case-insensitive, determinismo,
//      caps com `truncated` honesto
//   2. estados do cliente com fetch mock: need-more-chars SEM request, no-shard SEM
//      request, cache (zero request por tecla), dedup de requests em voo, erro de rede
//      com retry natural, buffer corrompido (SearchIndexDecodeError nunca tolerado),
//      manifest invalido/velho, empty distinto de no-shard, peek sincrono
//   3. integracao com servidor HTTP local: shard sintetico de ~23.000 entradas (aceite
//      #7 — latencia de filtragem+fuzzy < 50ms, media e p99 reportados) e o caminho
//      real do CDN (content-encoding: br — o fetch do Node/undici descomprime, como no
//      browser)

import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { brotliCompressSync, constants as zlibConstants } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import {
  encodeSearchShard,
  type DecodedSearchShard,
  type SearchIndexEntry,
} from '@gu/schema';
import {
  SEARCH_RESULT_CAPS,
  createSearchClient,
  filterAndRankShard,
  fuzzyPrefixScore,
  maxErrorsFor,
  searchShardKeyOf,
} from './search.js';

/** Versao valida de path usada nos testes (formato ISO do build, mesmo do pipeline). */
const VERSION = '2026-08-18T12:00:00.000Z';

const BASE = 'https://cdn.test';
const manifestUrl = (): string => `${BASE}/search/${VERSION}/manifest.json`;
const shardUrl = (key: string): string => `${BASE}/search/${VERSION}/${key}.bin`;

function entry(login: string, devId: number): SearchIndexEntry {
  return { login, devId, position: [0.5, -1.25, 3.75], galaxyId: 0 };
}

/** Shard literal (a funcao pura nao depende do codec — a parte 3 usa encode real). */
function shardOf(entries: SearchIndexEntry[]): DecodedSearchShard {
  return { schemaVersion: 1, entryCount: entries.length, payloadBytes: 0, entries };
}

// ---------------------------------------------------------------------------
// Fetch mock: rotas por URL com contador de chamadas — um fetch inesperado LANCA
// (o teste de no-shard depende de "nenhum request aconteceu", nao de tolerancia)
// ---------------------------------------------------------------------------

interface MockRoute {
  handler: () => Promise<Response>;
  calls: number;
}

interface MockFetch {
  fetchFn: typeof fetch;
  routes: Map<string, MockRoute>;
  jsonRoute: (body: unknown) => void;
  bufferRoute: (url: string, buffer: ArrayBuffer) => void;
  failRoute: (url: string, error: Error) => void;
  statusRoute: (url: string, status: number) => void;
  count: (url: string) => number;
  totalCalls: () => number;
}

function createMockFetch(): MockFetch {
  const routes = new Map<string, MockRoute>();
  const set = (url: string, handler: () => Promise<Response>): void => {
    routes.set(url, { handler, calls: 0 });
  };
  const fetchFn: typeof fetch = async (input) => {
    const url =
      typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const route = routes.get(url);
    if (route === undefined) {
      throw new Error(`fetch inesperado: ${url} — teste falhou se isso e um request de shard inexistente`);
    }
    route.calls += 1;
    return route.handler();
  };
  return {
    fetchFn,
    routes,
    jsonRoute: (body) => set(manifestUrl(), async () =>
      new Response(JSON.stringify(body), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })),
    bufferRoute: (url, buffer) => set(url, async () => new Response(buffer, { status: 200 })),
    failRoute: (url, error) =>
      set(url, async () => {
        throw error;
      }),
    statusRoute: (url, status) => set(url, async () => new Response('nope', { status })),
    count: (url) => routes.get(url)?.calls ?? 0,
    totalCalls: () => [...routes.values()].reduce((sum, route) => sum + route.calls, 0),
  };
}

/** Manifest sintetico do formato real do pipeline (GU-702). */
function sampleManifest(): object {
  return {
    version: VERSION,
    generatedAt: '2026-08-18T12:00:00.000Z',
    shards: [
      { key: 'ab', path: 'ab.bin', entries: 6 },
      { key: 'to', path: 'to.bin', entries: 2 },
    ],
    shardsCount: 2,
    devsCount: 9,
    special: { key: '_', path: '_.bin', entries: 1 },
  };
}

const AB_SHARD = [
  entry('abc', 1),
  entry('abraham', 2),
  entry('AB', 3),
  entry('acab', 4),
  entry('babel', 5),
  entry('abyss', 6),
];

const abBuffer = encodeSearchShard(AB_SHARD);

// ---------------------------------------------------------------------------
// Parte 1 — unit puro
// ---------------------------------------------------------------------------

describe('searchShardKeyOf — particao da query espelha o pipeline (GU-702)', () => {
  it('query alfanumerica cai no shard dos 2 primeiros chars (lower)', () => {
    expect(searchShardKeyOf('octocat')).toBe('oc');
    expect(searchShardKeyOf('aBc')).toBe('ab');
    expect(searchShardKeyOf('0xDEAD')).toBe('0x');
  });

  it('query com menos de 2 chars, ou 2 primeiros fora de [a-z0-9], cai no shard especial _', () => {
    expect(searchShardKeyOf('a')).toBe('_');
    expect(searchShardKeyOf('-x')).toBe('_');
    expect(searchShardKeyOf('a-')).toBe('_');
    expect(searchShardKeyOf('üx')).toBe('_');
  });
});

describe('fuzzyPrefixScore — matcher proprio de janela de prefixo (decisao 5)', () => {
  it('typo de 1 erro no inicio do login casa com score = erros/comprimento', () => {
    expect(fuzzyPrefixScore('abz', 'abc', 1)).toBeCloseTo(1 / 3);
    expect(fuzzyPrefixScore('abraham', 'abc', 1)).toBeCloseTo(1 / 3); // 'abr' ~ 'abc'
    expect(fuzzyPrefixScore('acab', 'ab', 1)).toBeCloseTo(0.5); // 'ac' ~ 'ab'
    expect(fuzzyPrefixScore('babel', 'ab', 1)).toBeCloseTo(0.5); // 'ba' ~ 'ab'
  });

  it('match identico no inicio custa 0 erros (score 0)', () => {
    expect(fuzzyPrefixScore('abraham', 'abraham', 1)).toBe(0);
  });

  it('login com 2+ erros na janela fica fora do limite (null)', () => {
    expect(fuzzyPrefixScore('xaxx', 'abx', 1)).toBeNull(); // 'xax' vs 'abx': 2 erros
    expect(fuzzyPrefixScore('zzz', 'abc', 1)).toBeNull();
  });

  it('login que contem a query com 1 erro de edicao no inicio casa (delecao/insercao)', () => {
    // 'xabx' -> 'abx' deletando o 'x' inicial: 1 erro de edicao, score 1/3
    expect(fuzzyPrefixScore('xabx', 'abx', 1)).toBeCloseTo(1 / 3);
  });

  it('maxErrorsFor: minimo de 1 erro, 30% do comprimento acima disso', () => {
    expect(maxErrorsFor('ab')).toBe(1);
    expect(maxErrorsFor('abc')).toBe(1);
    expect(maxErrorsFor('abraham')).toBe(2);
    expect(maxErrorsFor('abcdefghij')).toBe(3);
  });
});

describe('filterAndRankShard — tiers exato -> prefixo -> fuzzy (aceite #2)', () => {
  it('ordena por tier, e dentro de exato/prefixo por (login lower, devId) ascendente', () => {
    const ranked = filterAndRankShard(shardOf(AB_SHARD), 'ab');
    const tiers = ranked.results.map((result) => result.tier);
    expect(tiers).toEqual(['exact', 'prefix', 'prefix', 'prefix', 'fuzzy', 'fuzzy']);

    expect(ranked.results[0]?.entry.devId).toBe(3); // 'AB' — match exato
    expect(ranked.results[0]?.entry.login).toBe('AB');
    // Prefixo ASC por lower: abc < abraham < abyss
    expect(ranked.results[1]?.entry.login).toBe('abc');
    expect(ranked.results[2]?.entry.login).toBe('abraham');
    expect(ranked.results[3]?.entry.login).toBe('abyss');
    // Fuzzy: acab e babel (empate de score 0.5, desempate por login: acab < babel)
    expect(ranked.results[4]?.entry.login).toBe('acab');
    expect(ranked.results[5]?.entry.login).toBe('babel');
  });

  it('case-insensitive: query em maiusculas produz os mesmos tiers (aceite #6 do pipeline)', () => {
    const lower = filterAndRankShard(shardOf(AB_SHARD), 'ab');
    const upper = filterAndRankShard(shardOf(AB_SHARD), 'AB');
    expect(upper.results.map((r) => r.entry.devId)).toEqual(lower.results.map((r) => r.entry.devId));
  });

  it('fuzzy roda so sobre o complemento e nunca duplica entrada ja ranqueada', () => {
    const ranked = filterAndRankShard(shardOf(AB_SHARD), 'ab');
    const fuzzyLogins = ranked.results
      .filter((result) => result.tier === 'fuzzy')
      .map((result) => result.entry.login)
      .sort();
    // 'babel' e 'acab' nao comecam com 'ab' mas comecam parecidos (1 erro) — fuzzy.
    // 'zebra'/'table' nao comecam parecidos e passam do limite.
    expect(fuzzyLogins).toEqual(['acab', 'babel']);
    const allLogins = ranked.results.map((result) => result.entry.login);
    expect(new Set(allLogins).size).toBe(allLogins.length);
  });

  it('fuzzy determinista entre execucoes (desempate por score, login, devId)', () => {
    const shard = shardOf([
      ...AB_SHARD,
      entry('abz0', 10),
      entry('abz1', 11),
      entry('abz2', 12),
    ]);
    const first = filterAndRankShard(shard, 'abx');
    const second = filterAndRankShard(shard, 'abx');
    expect(second.results.map((r) => r.entry.devId)).toEqual(first.results.map((r) => r.entry.devId));
    expect(second.truncated).toBe(first.truncated);
  });

  it('sem match nenhum retorna vazio sem tocar o fuzzy', () => {
    const ranked = filterAndRankShard(shardOf(AB_SHARD), 'zz');
    expect(ranked.results).toEqual([]);
    expect(ranked.truncated).toBe(false);
  });

  it('query com menos de 2 chars retorna vazio (o cliente nunca chega aqui — estado de dominio)', () => {
    expect(filterAndRankShard(shardOf(AB_SHARD), 'a')).toEqual({ results: [], truncated: false });
  });
});

describe('filterAndRankShard — caps por tier com corte honesto (regra inviolavel #6)', () => {
  it('cap de exact: 6 variantes de case de "abc" viram 5 resultados e truncated=true', () => {
    const variants = ['abc', 'ABC', 'Abc', 'aBC', 'abC', 'ABc'];
    const ranked = filterAndRankShard(
      shardOf(variants.map((login, i) => entry(login, i + 1))),
      'abc',
    );
    expect(ranked.results).toHaveLength(SEARCH_RESULT_CAPS.exact);
    expect(ranked.results.every((result) => result.tier === 'exact')).toBe(true);
    expect(ranked.truncated).toBe(true);
  });

  it('cap de prefix: 20 candidatos viram 15 e truncated=true', () => {
    const entries = Array.from({ length: 20 }, (_, i) => entry(`ab${i}`, i + 1));
    const ranked = filterAndRankShard(shardOf(entries), 'ab');
    expect(ranked.results).toHaveLength(SEARCH_RESULT_CAPS.prefix);
    expect(ranked.results.every((result) => result.tier === 'prefix')).toBe(true);
    expect(ranked.truncated).toBe(true);
  });

  it('cap de fuzzy: 25 candidatos viram 20 e truncated=true', () => {
    // 'abzN' comeca parecido com 'abx' (1 erro) sem ser prefixo/exato — candidatos fuzzy.
    const entries = Array.from({ length: 25 }, (_, i) => entry(`abz${i}`, i + 1));
    const ranked = filterAndRankShard(shardOf(entries), 'abx');
    expect(ranked.results).toHaveLength(SEARCH_RESULT_CAPS.fuzzy);
    expect(ranked.results.every((result) => result.tier === 'fuzzy')).toBe(true);
    expect(ranked.truncated).toBe(true);
  });

  it('sem corte: poucos candidatos em cada tier => truncated=false', () => {
    const ranked = filterAndRankShard(shardOf(AB_SHARD), 'ab');
    expect(ranked.truncated).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Parte 2 — estados do cliente com fetch mock (zero request por tecla, aceite #4)
// ---------------------------------------------------------------------------

describe('estado need-more-chars — restricao real da arquitetura na UI (aceite #5)', () => {
  it('query com menos de 2 chars nao faz request nenhum (nem do manifest)', async () => {
    const mock = createMockFetch();
    mock.jsonRoute(sampleManifest());
    const client = createSearchClient({ baseUrl: BASE, version: VERSION, fetchFn: mock.fetchFn });

    for (const query of ['', 'a', 'x', '   ', ' A']) {
      const response = await client.search(query);
      expect(response.status).toBe('need-more-chars');
      expect(response.results).toEqual([]);
      expect(response.source).toBeUndefined();
    }
    expect(mock.totalCalls()).toBe(0);

    // peek, sincrono, reporta o mesmo estado
    expect(client.peek('a').status).toBe('need-more-chars');
  });
});

describe('estado no-shard — chave ausente do manifest nunca gera request (aceite #6)', () => {
  it('shard fora do manifest: status no-shard, zero fetch de shard, so o manifest foi baixado', async () => {
    const mock = createMockFetch();
    mock.jsonRoute(sampleManifest()); // manifest sem 'xy'
    const client = createSearchClient({ baseUrl: BASE, version: VERSION, fetchFn: mock.fetchFn });

    const response = await client.search('xyzzy');
    expect(response.status).toBe('no-shard');
    expect(response.shardKey).toBe('xy');
    expect(response.results).toEqual([]);
    expect(mock.count(shardUrl('xy'))).toBe(0);
    expect(mock.totalCalls()).toBe(1); // so o manifest
  });

  it('query com key especial: shard "_" ausente do manifest tambem e no-shard sem request', async () => {
    const manifest = {
      ...sampleManifest(),
      special: undefined,
      devsCount: 8,
    };
    const mock = createMockFetch();
    mock.jsonRoute(manifest);
    const client = createSearchClient({ baseUrl: BASE, version: VERSION, fetchFn: mock.fetchFn });

    const response = await client.search('a-');
    expect(response.status).toBe('no-shard');
    expect(response.shardKey).toBe('_');
    expect(mock.count(shardUrl('_'))).toBe(0);
  });

  it('shard "_" existente: query com key especial busca o shard especial de verdade', async () => {
    const mock = createMockFetch();
    mock.jsonRoute(sampleManifest());
    mock.bufferRoute(shardUrl('_'), encodeSearchShard([entry('a-b', 7)]));
    const client = createSearchClient({ baseUrl: BASE, version: VERSION, fetchFn: mock.fetchFn });

    const response = await client.search('a-');
    expect(response.status).toBe('ready');
    expect(response.shardKey).toBe('_');
    expect(response.results[0]?.tier).toBe('prefix');
    expect(response.results[0]?.entry.login).toBe('a-b');
    expect(mock.count(shardUrl('_'))).toBe(1);
  });
});

describe('cache da sessao — zero requisicao por tecla depois que o shard esta carregado (aceite #4)', () => {
  it('primeira busca baixa o shard; as seguintes usam cache com source "cache"', async () => {
    const mock = createMockFetch();
    mock.jsonRoute(sampleManifest());
    mock.bufferRoute(shardUrl('ab'), abBuffer);
    const client = createSearchClient({ baseUrl: BASE, version: VERSION, fetchFn: mock.fetchFn });

    const first = await client.search('abc');
    expect(first.status).toBe('ready');
    expect(first.source).toBe('network');
    expect(first.results[0]?.entry.login).toBe('abc'); // match exato

    const second = await client.search('ab');
    expect(second.status).toBe('ready');
    expect(second.source).toBe('cache');
    expect(second.results[0]?.entry.login).toBe('AB'); // exato de 'ab'

    const third = await client.search('abyss');
    expect(third.source).toBe('cache');
    expect(mock.count(shardUrl('ab'))).toBe(1); // um unico fetch na sessao inteira
    expect(mock.totalCalls()).toBe(2); // manifest + 1 shard
  });

  it('requests em voo sao deduplicados: 2 buscas concorrentes da mesma key = 1 fetch', async () => {
    const mock = createMockFetch();
    mock.jsonRoute(sampleManifest());
    mock.routes.set(shardUrl('ab'), {
      handler: async () => {
        await new Promise((resolve) => setTimeout(resolve, 25));
        return new Response(abBuffer, { status: 200 });
      },
      calls: 0,
    });
    const client = createSearchClient({ baseUrl: BASE, version: VERSION, fetchFn: mock.fetchFn });

    const [first, second] = await Promise.all([client.search('abc'), client.search('abd')]);
    expect(first.status).toBe('ready');
    expect(second.status).toBe('ready');
    expect(first.source).toBe('network');
    expect(second.source).toBe('network'); // compartilhou a promise em voo — nao e cache
    expect(mock.count(shardUrl('ab'))).toBe(1);

    const third = await client.search('ab');
    expect(third.source).toBe('cache'); // agora sim, materializado
    expect(mock.count(shardUrl('ab'))).toBe(1);
  });
});

describe('estado error — falha de rede nunca silenciosa (aceite #6 e distinto)', () => {
  it('fetch do shard rejeitado vira status error com a mensagem', async () => {
    const mock = createMockFetch();
    mock.jsonRoute(sampleManifest());
    mock.failRoute(shardUrl('ab'), new TypeError('network down'));
    const client = createSearchClient({ baseUrl: BASE, version: VERSION, fetchFn: mock.fetchFn });

    const response = await client.search('abc');
    expect(response.status).toBe('error');
    expect(response.error).toContain('network down');
  });

  it('a falha nao e permanente: a proxima busca da mesma key tenta de novo e resolve', async () => {
    const mock = createMockFetch();
    mock.jsonRoute(sampleManifest());
    let attempts = 0;
    mock.routes.set(shardUrl('ab'), {
      handler: async () => {
        attempts += 1;
        if (attempts === 1) {
          throw new TypeError('primeira queda');
        }
        return new Response(abBuffer, { status: 200 });
      },
      calls: 0,
    });
    const client = createSearchClient({ baseUrl: BASE, version: VERSION, fetchFn: mock.fetchFn });

    const failed = await client.search('abc');
    expect(failed.status).toBe('error');

    const recovered = await client.search('abc');
    expect(recovered.status).toBe('ready');
    expect(attempts).toBe(2); // 1 falha + 1 retry natural
  });

  it('shard listado no manifest mas com HTTP 404 vira error (CDN defasado — nao esconder)', async () => {
    const mock = createMockFetch();
    mock.jsonRoute(sampleManifest());
    mock.statusRoute(shardUrl('ab'), 404);
    const client = createSearchClient({ baseUrl: BASE, version: VERSION, fetchFn: mock.fetchFn });

    const response = await client.search('abc');
    expect(response.status).toBe('error');
    expect(response.error).toContain('HTTP 404');
  });

  it('buffer corrompido: SearchIndexDecodeError nunca e tolerado — vira error com o code', async () => {
    const mock = createMockFetch();
    mock.jsonRoute(sampleManifest());
    mock.bufferRoute(shardUrl('ab'), new ArrayBuffer(4)); // menor que o header de 16 bytes
    const client = createSearchClient({ baseUrl: BASE, version: VERSION, fetchFn: mock.fetchFn });

    const response = await client.search('abc');
    expect(response.status).toBe('error');
    expect(response.error).toContain('BUFFER_TOO_SHORT');
    expect(mock.count(shardUrl('ab'))).toBe(1);
  });

  it('manifest indisponivel (HTTP 500) vira error com a mensagem', async () => {
    const mock = createMockFetch();
    mock.statusRoute(manifestUrl(), 500);
    const client = createSearchClient({ baseUrl: BASE, version: VERSION, fetchFn: mock.fetchFn });

    const response = await client.search('abc');
    expect(response.status).toBe('error');
    expect(response.error).toContain('HTTP 500');
  });

  it('manifest que nao e JSON valido vira error', async () => {
    const mock = createMockFetch();
    mock.routes.set(manifestUrl(), {
      handler: async () => new Response('{nope', { status: 200 }),
      calls: 0,
    });
    const client = createSearchClient({ baseUrl: BASE, version: VERSION, fetchFn: mock.fetchFn });

    const response = await client.search('abc');
    expect(response.status).toBe('error');
    expect(response.error).toContain('nao e JSON valido');
  });

  it('manifest com shape invalido (shardsCount mentiroso) vira error na fronteira Zod', async () => {
    const mock = createMockFetch();
    mock.jsonRoute({ ...sampleManifest(), shardsCount: 99 });
    const client = createSearchClient({ baseUrl: BASE, version: VERSION, fetchFn: mock.fetchFn });

    const response = await client.search('abc');
    expect(response.status).toBe('error');
    expect(response.error).toContain('manifest invalido');
  });

  it('manifest de outra versao e rejeitado — CDN servindo build antigo nao pode parecer novo', async () => {
    const mock = createMockFetch();
    mock.jsonRoute({ ...sampleManifest(), version: '2020-01-01T00:00:00.000Z' });
    const client = createSearchClient({ baseUrl: BASE, version: VERSION, fetchFn: mock.fetchFn });

    const response = await client.search('abc');
    expect(response.status).toBe('error');
    expect(response.error).toContain('versao');
  });
});

describe('estado empty — distinto de no-shard (shard carregado, nenhum match)', () => {
  it('shard carregado sem match nenhum vira empty, nao no-shard', async () => {
    const mock = createMockFetch();
    mock.jsonRoute(sampleManifest());
    mock.bufferRoute(shardUrl('ab'), encodeSearchShard([entry('abraham', 2)]));
    const client = createSearchClient({ baseUrl: BASE, version: VERSION, fetchFn: mock.fetchFn });

    // key 'ab'; 'abzzzz' nao casa por exato, prefixo nem fuzzy (2+ erros) — vazio de verdade
    const response = await client.search('abzzzz');
    expect(response.status).toBe('empty');
    expect(response.shardKey).toBe('ab');
    expect(response.results).toEqual([]);
    expect(response.source).toBe('network');
  });
});

describe('loadManifest e peek — manifest no boot, estado sincrono sem rede', () => {
  it('loadManifest e idempotente e deduplicado: 2 chamadas = 1 fetch', async () => {
    const mock = createMockFetch();
    mock.jsonRoute(sampleManifest());
    const client = createSearchClient({ baseUrl: BASE, version: VERSION, fetchFn: mock.fetchFn });

    await client.loadManifest();
    await client.loadManifest();
    expect(mock.count(manifestUrl())).toBe(1);
    expect(client.manifest?.generatedAt).toBe('2026-08-18T12:00:00.000Z');
  });

  it('peek nunca dispara fetch e reflete o estado sincrono da query', async () => {
    const mock = createMockFetch();
    mock.jsonRoute(sampleManifest());
    mock.bufferRoute(shardUrl('ab'), abBuffer);
    const client = createSearchClient({ baseUrl: BASE, version: VERSION, fetchFn: mock.fetchFn });

    // antes do boot do manifest: loading (a UI mostra "carregando")
    expect(client.peek('abc').status).toBe('loading');

    await client.loadManifest();

    // shard nao materializado: loading
    expect(client.peek('abc').status).toBe('loading');
    // chave ausente do manifest: no-shard, sem request
    expect(client.peek('xyz').status).toBe('no-shard');
    expect(mock.totalCalls()).toBe(1); // so o manifest do boot

    await client.search('abc'); // materializa
    expect(client.peek('abc').status).toBe('ready');
    expect(client.peek('ab').status).toBe('ready');
    expect(client.peek('abc').source).toBe('cache');
    expect(mock.count(shardUrl('ab'))).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// Parte 3 — integracao com servidor HTTP local (aceite #7) e caminho brotli
// ---------------------------------------------------------------------------

interface StaticRoute {
  body: Buffer | string;
  contentType: string;
  contentEncoding?: string;
}

/** Servidor HTTP local no papel do CDN/R2 — mesmo precedente dos testes do pipeline. */
async function startStaticServer(routes: Map<string, StaticRoute>): Promise<{
  baseUrl: string;
  close: () => Promise<void>;
}> {
  const server: Server = createServer((req, res) => {
    const pathname = new URL(req.url ?? '/', 'http://localhost').pathname;
    const route = routes.get(pathname);
    if (route === undefined) {
      res.writeHead(404).end('not found');
      return;
    }
    if (route.contentEncoding !== undefined) {
      res.setHeader('content-encoding', route.contentEncoding);
    }
    res.writeHead(200, { 'content-type': route.contentType });
    res.end(route.body);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      }),
  };
}

/** PRNG seedado (mulberry32) — o shard sintetico e byte-a-byte estavel entre execucoes. */
function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Shard sintetico de ~23.000 logins realistas no shard 'ab' (todos com lower começando
 * 'ab' — a fatia real do particionamento): sufixos variaveis de 3-8 chars, case mista em
 * 1 de 17, posicoes finitas, galaxyId ciclico. Logins fixos garantem match deterministico
 * das queries do teste de latencia (exato 'abc', prefixos 'abcx'/'abca'/'abraham'/'abyss').
 */
function syntheticAbShard(count: number): SearchIndexEntry[] {
  const rand = mulberry32(0xc0ffee);
  const chars = 'abcdefghijklmnopqrstuvwxyz0123456789';
  const entries: SearchIndexEntry[] = [];
  for (let i = 0; i < count; i += 1) {
    let suffix = '';
    const suffixLength = 3 + Math.floor(rand() * 6);
    for (let j = 0; j < suffixLength; j += 1) {
      suffix += chars[Math.floor(rand() * chars.length)]!;
    }
    const mixedCase = i % 17 === 0;
    const login = (mixedCase ? 'A' : '') + 'b' + suffix + i.toString(36).padStart(5, '0');
    entries.push({
      login,
      devId: i + 1,
      position: [rand() * 100 - 50, rand() * 100 - 50, rand() * 100 - 50],
      galaxyId: i % 3,
    });
  }
  for (const [login, devId] of [
    ['abc', 100_000],
    ['abcx', 100_001],
    ['abca', 100_002],
    ['abraham', 100_003],
    ['abyss', 100_004],
  ] as const) {
    entries.push({ login, devId, position: [0, 0, 0], galaxyId: 0 });
  }
  entries.sort((a, b) => {
    const lowerA = a.login.toLowerCase();
    const lowerB = b.login.toLowerCase();
    if (lowerA < lowerB) return -1;
    if (lowerA > lowerB) return 1;
    return a.devId - b.devId;
  });
  return entries;
}

/** Percentil p de um array ja ordenado. */
function percentile(sorted: number[], p: number): number {
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1));
  return sorted[index]!;
}

describe('aceite #7 — latencia de filtragem + fuzzy sobre shard sintetico de ~23.000 entradas', () => {
  const SHARD_SIZE = 23_000;
  const entries = syntheticAbShard(SHARD_SIZE);
  const buffer = encodeSearchShard(entries);
  const manifestJson = JSON.stringify({
    version: VERSION,
    generatedAt: '2026-08-18T12:00:00.000Z',
    shards: [{ key: 'ab', path: 'ab.bin', entries: entries.length }],
    shardsCount: 1,
    devsCount: entries.length,
  });
  const LATENCY_QUERIES = ['abc', 'abcx', 'abca', 'abraham', 'abyss'];

  it('busca em cache (por tecla) responde em media < 50ms; p99 reportado como evidencia', async () => {
    const { baseUrl, close } = await startStaticServer(
      new Map<string, StaticRoute>([
        [`/search/${VERSION}/manifest.json`, { body: manifestJson, contentType: 'application/json' }],
        [`/search/${VERSION}/ab.bin`, { body: Buffer.from(buffer), contentType: 'application/octet-stream' }],
      ]),
    );
    try {
      const client = createSearchClient({ baseUrl, version: VERSION, fetchFn: fetch });

      // Carga inicial (network: fetch + decode de 23k) — custo unico, medido e
      // reportado, fora das amostras por tecla.
      const loadStart = performance.now();
      const first = await client.search('abc');
      const loadMs = performance.now() - loadStart;
      expect(first.status).toBe('ready');
      expect(first.source).toBe('network');

      const samples: number[] = [];
      for (let i = 0; i < 30; i += 1) {
        const start = performance.now();
        const result = await client.search(LATENCY_QUERIES[i % LATENCY_QUERIES.length]!);
        const elapsed = performance.now() - start;
        expect(result.status).toBe('ready');
        expect(result.source).toBe('cache');
        expect(result.results.length).toBeGreaterThan(0);
        samples.push(elapsed);
      }
      const sorted = [...samples].sort((a, b) => a - b);
      const average = sorted.reduce((sum, value) => sum + value, 0) / sorted.length;
      const p99 = percentile(sorted, 0.99);
      // A evidencia registra o numero — aceite #3: "responde em menos de 50ms".
      console.log(
        `latencia de busca em cache sobre ${entries.length} entradas (30 amostras): ` +
          `media ${average.toFixed(2)}ms, p99 ${p99.toFixed(2)}ms; carga inicial ${loadMs.toFixed(1)}ms`,
      );
      expect(average).toBeLessThan(50);
    } finally {
      await close();
    }
  });

  it('shard servido com content-encoding: br (caminho real do R2) decodifica apos o fetch descomprimir', async () => {
    const compressed = brotliCompressSync(Buffer.from(abBuffer), {
      params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 11 },
    });
    const { baseUrl, close } = await startStaticServer(
      new Map<string, StaticRoute>([
        [`/search/${VERSION}/manifest.json`, { body: manifestJson, contentType: 'application/json' }],
        [`/search/${VERSION}/ab.bin`, {
          body: compressed,
          contentType: 'application/octet-stream',
          contentEncoding: 'br',
        }],
      ]),
    );
    try {
      const client = createSearchClient({ baseUrl, version: VERSION, fetchFn: fetch });
      const response = await client.search('abc');
      expect(response.status).toBe('ready');
      expect(response.results[0]?.entry.login).toBe('abc');
    } finally {
      await close();
    }
  });
});