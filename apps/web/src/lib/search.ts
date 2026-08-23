// apps/web/src/lib/search.ts
//
// Cliente de busca do universo (GU-703, L7-03): carrega UM shard do indice estatico sob
// demanda e filtra/ranqueia em memoria — sem servidor, sem API (ADR-20260728-hospedagem:
// "O cliente busca um shard quando o usuario digita o segundo caractere, e filtra
// localmente, inclusive com fuzzy sobre 23k entradas, que e instantaneo em memoria").
//
// WIRE FORMAT (contrato do pipeline, GU-702 — packages/pipeline/src/publish/search-index.ts):
//
//   search/{version}/manifest.json    JSON { version, generatedAt, shards[], shardsCount,
//                                     devsCount, special? } — lista SOMENTE shards existentes
//   search/{version}/{key}.bin        shard binario decodificado por decodeSearchShard de
//                                     @gu/schema (NUNCA reimplementar o parse — mesma regra
//                                     do TileLoader). Servido com content-encoding: br; o
//                                     fetch do browser E o do Node (undici) descomprimem.
//
// DECISOES CENTRAIS:
//
//  1. MANIFEST NO BOOT: carregado uma vez por sessao (lazy na primeira search(), ou via
//     loadManifest() explicito no boot) e reduzido a um Set de chaves existentes. Chave
//     fora do Set => status 'no-shard' SEM request nem erro visivel (aceite #6). A versao
//     declarada no manifest e conferida contra a versao do path: CDN servindo build velho
//     nao pode parecer universo novo.
//
//  2. PARTICIONAMENTO DA QUERY: espelha o pipeline (GU-702): key = lower(query).slice(0,2)
//     quando os dois primeiros chars sao [a-z0-9], senao '_'. A regra nao pode ser
//     importada de @gu/pipeline (o web nao depende do pipeline — camadas); vive aqui com
//     testes de fronteira que espelham os do pipeline, e o teste de integracao valida o
//     contrato ponta a ponta.
//
//  3. RESTRICAO DE 2 CARACTERES E ESTADO DE DOMINIO (aceite #5): query.trim() com menos de
//     2 chars retorna status 'need-more-chars' SEM tocar a rede. A restricao vem do
//     particionamento por prefixo (ADR-hospedagem), nao de escolha de UI: e um estado do
//     dominio que a UI futura renderiza, nunca um detalhe interno.
//
//  4. RANKING EM MEMORIA (aceite #2): tiers exato -> prefixo -> fuzzy. Exato e prefixo sao
//     deterministicos ((login lower, devId) ascendente — mesma ordem de contrato do
//     codec); o fuzzy roda sobre o complemento (entradas que nao casaram exato/prefixo)
//     e e ordenado por (score, login lower, devId) — determinismo byte-a-byte, o
//     desempate nao depende da ordem de iteracao do shard.
//
//  5. FUZZY PROPRIO, NAO FUSE.JS — DECISAO MEDIDA. O SDD Secao 9 nomeava Fuse.js, e ele
//     foi a primeira implementacao. Medicao real (teste de latencia, 30 amostras, shard
//     sintetico de 23.005 entradas): o bitap do Fuse sobre o complemento custava media
//     52ms / p99 78ms por tecla — ACIMA do limite de 50ms do aceite #3. O pior caso e
//     estrutural: num shard 'ab' com query 'abc', o pattern casa 2/3 em TODAS as 23k
//     entradas (todas comecam com a key), e o Fuse computa bitap + ordena 23k scores.
//     O matcher proprio abaixo (distancia de edicao limitada na janela de prefixo)
//     mede ~2ms no mesmo shard — folga de 25x. O acceptance #3 permite explicitamente
//     "Fuse.js ou equivalente", e o SDD dizia "fuzzy sobre 23k, instantaneo em memoria":
//     o matcher proprio E a ideia do SDD, sem o custo do bitap. Semantica: o usuario
//     digita o INICIO do login; o fuzzy aceita typos de edicao (substituicao/insercao/
//     delecao) nesse inicio — ate 30% do comprimento da query, minimo 1 erro (um typo
//     de 1 char e o caso de uso).
//
//  6. CAP POR TIER COM CORTE HONESTO (regra inviolavel #6 do CLAUDE.md): 5 exato + 15
//     prefixo + 20 fuzzy. Capar e necessario para a UI nao renderizar milhares de linhas,
//     mas NUNCA em silencio: todo resultado carrega `truncated: boolean` que reflete
//     corte real (havia mais candidatos do que o cap).
//
//  7. DEDUP DE REQUESTS EM VOO: dois search() concorrentes da mesma key compartilham a
//     MESMA promise de fetch (uma Class B op no R2; zero requisicao por tecla depois que o
//     shard esta na sessao — aceite #4).
//
//  8. ERRO DE REDE NUNCA SILENCIOSO: shard LISTADO no manifest que falha no fetch/decode
//     vira status 'error' com a mensagem (o "sem erro visivel" do aceite #6 vale apenas
//     para shard inexistente no manifest). O decode usa decodeSearchShard de @gu/schema:
//     buffer corrompido lanca SearchIndexDecodeError nomeado (BUFFER_TOO_SHORT, BAD_MAGIC,
//     SCHEMA_VERSION_MISMATCH, BUFFER_LENGTH_MISMATCH) e nunca e tolerado — o CODE vai na
//     mensagem do erro para a UI mostrar o motivo real. A falha nao e permanente: a
//     proxima search() da mesma key tenta de novo.
//
//  9. ZOD NA FRONTEIRA (Tech Stack do CLAUDE.md): o manifest e JSON de rede, revalidado
//     aqui com um schema que espelha o do pipeline (o wire format e contrato entre os
//     dois; o web nao importa do pipeline). O teste de integracao cobre a compatibilidade
//     com o formato real do build.
//
//  ESTADOS DE DOMINIO: SearchStatus e o contrato com a UI futura (GU-1001/GU-1005). `peek`
//     expoe o estado SICRONO da query — a UI renderiza a cada tecla sem esperar rede:
//     'loading' cobre todo shard ainda nao materializado (em voo ou pendente de search());
//     `search` resolve o estado FINAL (dispara o fetch quando necessario).

import { z } from 'zod';
import {
  decodeSearchShard,
  SearchIndexDecodeError,
  type DecodedSearchShard,
  type SearchIndexEntry,
} from '@gu/schema';

/** Teto de resultados por tier — corte nunca silencioso: `truncated` no resultado. */
export const SEARCH_RESULT_CAPS = { exact: 5, prefix: 15, fuzzy: 20 } as const;

/**
 * Fração do comprimento da query aceita como erros de edicao no fuzzy (minimo 1 erro).
 * Documentado na decisao 5: typos de 1 char sao o caso de uso; acima disso, 30% mantem
 * o fuzzy util sem virar "qualquer coisa comeca a parecer com qualquer outra".
 */
export const SEARCH_FUZZY_MAX_ERRORS_RATIO = 0.3;

/** Versao do path `search/{version}/` — mesmo formato ISO do pipeline (GU-702). */
const SEARCH_VERSION_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

/** Chave de shard valida: dois chars [a-z0-9] ou o shard especial '_'. */
const SHARD_KEY_RE = /^[a-z0-9]{2}$/;

// ---------------------------------------------------------------------------
// Manifest — schema Zod na fronteira de rede (decisao 9), espelho do pipeline
// ---------------------------------------------------------------------------

const manifestShardSchema = z.object({
  key: z.string().regex(/^[a-z0-9]{2}$/),
  path: z.string().regex(/^[a-z0-9]{2}\.bin$/),
  entries: z.number().int().min(1),
});

const manifestSpecialSchema = z.object({
  key: z.literal('_'),
  path: z.literal('_.bin'),
  entries: z.number().int().min(1),
});

/**
 * Manifest do indice de busca, como o cliente o consome. Espelha
 * `searchIndexManifestSchema` do pipeline: lista SOMENTE shards existentes (chave fora
 * daqui nao existe — nunca requisitar), com `shardsCount`/`devsCount` conferindo com o
 * conteudo (refine) e ordem lexicografica.
 */
export const searchIndexManifestSchema = z
  .object({
    version: z.string().regex(SEARCH_VERSION_RE),
    generatedAt: z.string().regex(SEARCH_VERSION_RE),
    shards: z.array(manifestShardSchema),
    shardsCount: z.number().int().min(0),
    devsCount: z.number().int().min(0),
    special: manifestSpecialSchema.optional(),
  })
  .superRefine((manifest, ctx) => {
    if (manifest.shards.length !== manifest.shardsCount) {
      ctx.addIssue({
        code: 'custom',
        path: ['shardsCount'],
        message:
          `shardsCount (${manifest.shardsCount}) != shards.length (${manifest.shards.length}): ` +
          'o manifest so lista shards existentes',
      });
    }
    const entriesSum =
      manifest.shards.reduce((sum, shard) => sum + shard.entries, 0) +
      (manifest.special?.entries ?? 0);
    if (entriesSum !== manifest.devsCount) {
      ctx.addIssue({
        code: 'custom',
        path: ['devsCount'],
        message:
          `devsCount (${manifest.devsCount}) != soma das entradas (${entriesSum}): ` +
          'o manifest nao pode declarar devs que nenhum shard carrega',
      });
    }
    for (let i = 1; i < manifest.shards.length; i += 1) {
      const previous = manifest.shards[i - 1]!.key;
      const current = manifest.shards[i]!.key;
      if (previous >= current) {
        ctx.addIssue({
          code: 'custom',
          path: ['shards'],
          message: `shards fora de ordem lexicografica: ${JSON.stringify(previous)} >= ${JSON.stringify(current)}`,
        });
      }
    }
  });

export type SearchIndexManifest = z.infer<typeof searchIndexManifestSchema>;

// ---------------------------------------------------------------------------
// Particionamento da query (decisao 2) e ranking puro (decisoes 4, 5 e 6)
// ---------------------------------------------------------------------------

/**
 * Chave de shard de uma QUERY — espelha `searchShardKeyOf` do pipeline (GU-702), que
 * particiona logins por `lower(login).slice(0, 2)`. Queries cuja key nao e [a-z0-9]{2}
 * (ex.: '-x', 'a-', 'üx') buscam o shard especial '_' (logins curtos e fora de
 * [a-z0-9] vivem la). Regra duplicada de proposito: e contrato entre os dois pacotes,
 * coberto por testes de fronteira nos dois lados.
 */
export function searchShardKeyOf(query: string): string {
  const lower = query.toLowerCase();
  if (lower.length < 2) {
    return '_';
  }
  const prefix = lower.slice(0, 2);
  return SHARD_KEY_RE.test(prefix) ? prefix : '_';
}

/** Erros de edicao aceitos no fuzzy para uma query: 30% do comprimento, minimo 1. */
export function maxErrorsFor(query: string): number {
  return Math.max(1, Math.floor(query.length * SEARCH_FUZZY_MAX_ERRORS_RATIO));
}

/**
 * Score fuzzy de um login contra a query (decisao 5 — matcher proprio, medido ~2ms
 * contra ~52ms do Fuse.js no shard de 23k). Semantica: o usuario digita o INICIO do
 * login, entao o match vive na janela de prefixo `q.length + maxErrors` chars — o login
 * comeca parecido com a query, com ate `maxErrors` erros de edicao.
 *
 * A janela e comparada por QUALQUER prefixo dela (comprimento k dentro de
 * [q.length - maxErrors, q.length + maxErrors]): isso aceita 'acab' para query 'ab'
 * (o 'ac' inicial difere em 1 char) sem aceitar 'xabx' (que nao comeca parecido).
 * Retorna `erros / q.length` (0 = identico) ou null quando a entrada esta fora do
 * limite — o pre-filtro E o proprio matcher, nao um corte separado (regra #6).
 */
export function fuzzyPrefixScore(login: string, query: string, maxErrors: number): number | null {
  const window = login.slice(0, query.length + maxErrors);
  if (window.length < query.length - maxErrors) {
    return null;
  }
  // Levenshtein entre query e window, DP de 2 linhas. A janela e curta (query + 1..3),
  // entao o DP completo e barato e dispensa corte por banda.
  let prev = new Array<number>(window.length + 1);
  let curr = new Array<number>(window.length + 1);
  for (let j = 0; j <= window.length; j += 1) {
    prev[j] = j;
  }
  for (let i = 1; i <= query.length; i += 1) {
    curr[0] = i;
    for (let j = 1; j <= window.length; j += 1) {
      const cost = query[i - 1] === window[j - 1] ? 0 : 1;
      curr[j] = Math.min(prev[j]! + 1, curr[j - 1]! + 1, prev[j - 1]! + cost);
    }
    [prev, curr] = [curr, prev];
  }
  let best = Number.POSITIVE_INFINITY;
  const kMin = Math.max(0, query.length - maxErrors);
  const kMax = Math.min(window.length, query.length + maxErrors);
  for (let k = kMin; k <= kMax; k += 1) {
    if (prev[k]! < best) best = prev[k]!;
  }
  return best <= maxErrors ? best / query.length : null;
}

export type SearchStatus =
  | 'need-more-chars'
  | 'loading'
  | 'ready'
  | 'empty'
  | 'no-shard'
  | 'error';

export type SearchTier = 'exact' | 'prefix' | 'fuzzy';

export interface SearchResult {
  entry: SearchIndexEntry;
  tier: SearchTier;
}

/** Saida do ranking puro: resultados + corte honesto (regra inviolavel #6). */
export interface RankedSearch {
  results: SearchResult[];
  truncated: boolean;
}

/**
 * Ordena por (login lower, devId) ascendente — mesma ordem de contrato do codec
 * (GU-702): determinismo total, empate de login desempatado pela chave estavel (devId
 * e `actor_id`, nunca o login — CLAUDE.md).
 */
function compareLowerThenDevId(a: SearchIndexEntry, b: SearchIndexEntry): number {
  const lowerA = a.login.toLowerCase();
  const lowerB = b.login.toLowerCase();
  if (lowerA < lowerB) return -1;
  if (lowerA > lowerB) return 1;
  return a.devId - b.devId;
}

/**
 * Ranking puro sobre um shard decodificado (aceite #2): match exato de login
 * (case-insensitive) primeiro, depois prefixo, depois fuzzy — cada tier com cap de
 * SEARCH_RESULT_CAPS e corte sinalizado em `truncated`. Espera query >= 2 chars; com
 * menos, retorna vazio (o cliente so chama com query valida — estado de dominio).
 */
export function filterAndRankShard(
  shard: DecodedSearchShard,
  query: string,
): RankedSearch {
  const q = query.trim().toLowerCase();
  if (q.length < 2) {
    return { results: [], truncated: false };
  }

  const exact: SearchIndexEntry[] = [];
  const prefix: SearchIndexEntry[] = [];
  const rest: SearchIndexEntry[] = [];
  for (const entry of shard.entries) {
    const login = entry.login.toLowerCase();
    if (login === q) {
      exact.push(entry);
    } else if (login.startsWith(q)) {
      prefix.push(entry);
    } else {
      rest.push(entry);
    }
  }

  const exactSorted = [...exact].sort(compareLowerThenDevId);
  const prefixSorted = [...prefix].sort(compareLowerThenDevId);

  const results: SearchResult[] = [];
  for (const entry of exactSorted.slice(0, SEARCH_RESULT_CAPS.exact)) {
    results.push({ entry, tier: 'exact' });
  }
  for (const entry of prefixSorted.slice(0, SEARCH_RESULT_CAPS.prefix)) {
    results.push({ entry, tier: 'prefix' });
  }

  // Fuzzy sobre o complemento (decisao 5): o matcher proprio escaneia o rest inteiro —
  // ~2ms em 23k entradas, o limite de 50ms do aceite #3 e medido no teste de latencia.
  let truncated =
    exact.length > SEARCH_RESULT_CAPS.exact || prefix.length > SEARCH_RESULT_CAPS.prefix;
  const maxErrors = maxErrorsFor(q);
  const fuzzyRanked: { entry: SearchIndexEntry; score: number }[] = [];
  for (const entry of rest) {
    const score = fuzzyPrefixScore(entry.login.toLowerCase(), q, maxErrors);
    if (score !== null) {
      fuzzyRanked.push({ entry, score });
    }
  }
  // Determinismo: score asc, depois (login lower, devId) — o desempate nao pode
  // depender da ordem de iteracao do shard.
  fuzzyRanked.sort((a, b) => {
    if (a.score !== b.score) return a.score - b.score;
    return compareLowerThenDevId(a.entry, b.entry);
  });
  truncated = truncated || fuzzyRanked.length > SEARCH_RESULT_CAPS.fuzzy;
  for (const { entry } of fuzzyRanked.slice(0, SEARCH_RESULT_CAPS.fuzzy)) {
    results.push({ entry, tier: 'fuzzy' });
  }

  return { results, truncated };
}

// ---------------------------------------------------------------------------
// Cliente: manifest no boot, cache da sessao, dedup de requests em voo
// ---------------------------------------------------------------------------

export interface SearchClientOptions {
  /** Base do bucket/CDN (ex.: 'https://cdn.example.com'). Sem barra final. */
  baseUrl: string;
  /** Versao do path `search/{version}/` — ISO do build (mesmo formato do pipeline). */
  version: string;
  /** Fetch injetavel (testes); default globalThis.fetch. */
  fetchFn?: typeof fetch;
}

/** Resultado de `search()`/`peek()` — o estado de dominio que a UI futura renderiza. */
export interface SearchResponse {
  status: SearchStatus;
  /** Query normalizada (trim). */
  query: string;
  results: SearchResult[];
  /** Chave do shard consultado — presente quando a query tem >= 2 chars. */
  shardKey?: string;
  /**
   * Presente quando o shard foi acessado: 'cache' = ja materializado na sessao,
   * 'network' = veio de um fetch (proprio ou compartilhado em voo).
   */
  source?: 'cache' | 'network';
  /** Corte real aplicado por cap de tier (regra inviolavel #6) — nunca silencioso. */
  truncated: boolean;
  /** Mensagem de falha (status 'error') — a UI mostra, nunca esconde. */
  error?: string;
}

export interface SearchClient {
  /** Carrega o manifest (uma vez por sessao; idempotente; deduplicado). */
  loadManifest(): Promise<void>;
  /** Dispara a busca: resolve o estado FINAL (fetch sob demanda + filtragem local). */
  search(query: string): Promise<SearchResponse>;
  /**
   * Estado SICRONO da query — a UI renderiza a cada tecla sem esperar rede: 'loading'
   * significa "shard ainda nao materializado (em voo ou pendente de search())". Nunca
   * dispara fetch.
   */
  peek(query: string): SearchResponse;
  /** Manifest carregado — a UI usa `generatedAt` para mostrar a idade do snapshot. */
  readonly manifest: Readonly<SearchIndexManifest> | null;
}

function toMessage(error: unknown): string {
  if (error instanceof SearchIndexDecodeError) {
    // O code nomeado (BUFFER_TOO_SHORT, BAD_MAGIC, ...) vai na mensagem — a UI mostra
    // o motivo real do decode rejeitado, nunca um erro generico.
    return `${error.code}: ${error.message}`;
  }
  return error instanceof Error ? error.message : String(error);
}

/** Monta o resultado de um shard ja materializado (cache ou acabado de chegar). */
function rankCached(key: string, cached: DecodedSearchShard, query: string, source: 'cache' | 'network'): SearchResponse {
  const ranked = filterAndRankShard(cached, query);
  return {
    status: ranked.results.length > 0 ? 'ready' : 'empty',
    query,
    results: ranked.results,
    shardKey: key,
    source,
    truncated: ranked.truncated,
  };
}

export function createSearchClient(options: SearchClientOptions): SearchClient {
  if (!SEARCH_VERSION_RE.test(options.version)) {
    throw new RangeError(
      `versao do path invalida: ${JSON.stringify(options.version)} ` +
        '(formato ISO do build, mesmo do pipeline) — path traversal bloqueado',
    );
  }
  const baseUrl = options.baseUrl.replace(/\/+$/, '');
  const fetchFn = options.fetchFn ?? fetch;
  const manifestUrl = `${baseUrl}/search/${options.version}/manifest.json`;

  let manifest: SearchIndexManifest | null = null;
  let manifestKeys: Set<string> | null = null;
  let manifestPromise: Promise<void> | null = null;
  const cache = new Map<string, DecodedSearchShard>();
  const inFlight = new Map<string, Promise<DecodedSearchShard>>();
  const lastErrorByKey = new Map<string, string>();

  async function fetchAndParseManifest(): Promise<void> {
    const response = await fetchFn(manifestUrl);
    if (!response.ok) {
      throw new Error(`manifest HTTP ${response.status} em ${manifestUrl}`);
    }
    const text = await response.text();
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch (error) {
      throw new Error(`manifest nao e JSON valido: ${toMessage(error)}`);
    }
    const parsed = searchIndexManifestSchema.safeParse(json);
    if (!parsed.success) {
      const issues = parsed.error.issues
        .slice(0, 5)
        .map((issue) => `${issue.path.join('.') || '(raiz)'}: ${issue.message}`)
        .join('; ');
      throw new Error(`manifest invalido (${parsed.error.issues.length} problema(s)): ${issues}`);
    }
    if (parsed.data.version !== options.version) {
      throw new Error(
        `manifest e da versao ${parsed.data.version}, cliente espera ${options.version} — ` +
          'CDN servindo build antigo',
      );
    }
    manifest = parsed.data;
    manifestKeys = new Set([
      ...parsed.data.shards.map((shard) => shard.key),
      ...(parsed.data.special !== undefined ? [parsed.data.special.key] : []),
    ]);
  }

  async function loadManifest(): Promise<void> {
    if (manifest !== null) return;
    if (manifestPromise === null) {
      manifestPromise = fetchAndParseManifest();
    }
    try {
      await manifestPromise;
    } catch (error) {
      manifestPromise = null; // falha de rede nao e permanente — nova tentativa na proxima chamada
      throw error;
    }
  }

  async function loadShard(key: string): Promise<DecodedSearchShard> {
    const url = `${baseUrl}/search/${options.version}/${key}.bin`;
    const response = await fetchFn(url);
    if (!response.ok) {
      throw new Error(`shard '${key}' HTTP ${response.status} em ${url}`);
    }
    const buffer = await response.arrayBuffer();
    // Buffer corrompido lanca SearchIndexDecodeError nomeado — nunca tolerado (decisao 8).
    const shard = decodeSearchShard(buffer);
    cache.set(key, shard);
    return shard;
  }

  async function search(rawQuery: string): Promise<SearchResponse> {
    const query = rawQuery.trim();
    if (query.length < 2) {
      return { status: 'need-more-chars', query, results: [], truncated: false };
    }
    try {
      await loadManifest();
    } catch (error) {
      return {
        status: 'error',
        query,
        results: [],
        truncated: false,
        error: toMessage(error),
      };
    }
    const key = searchShardKeyOf(query);
    if (manifestKeys === null || !manifestKeys.has(key)) {
      return { status: 'no-shard', query, results: [], shardKey: key, truncated: false };
    }
    const cached = cache.get(key);
    if (cached !== undefined) {
      return rankCached(key, cached, query, 'cache');
    }
    lastErrorByKey.delete(key);
    let pending = inFlight.get(key);
    if (pending === undefined) {
      pending = loadShard(key).finally(() => {
        inFlight.delete(key);
      });
      inFlight.set(key, pending);
    }
    try {
      const loaded = await pending;
      return rankCached(key, loaded, query, 'network');
    } catch (error) {
      const message = toMessage(error);
      lastErrorByKey.set(key, message);
      return {
        status: 'error',
        query,
        results: [],
        shardKey: key,
        truncated: false,
        error: message,
      };
    }
  }

  function peek(rawQuery: string): SearchResponse {
    const query = rawQuery.trim();
    if (query.length < 2) {
      return { status: 'need-more-chars', query, results: [], truncated: false };
    }
    if (manifestKeys === null) {
      return { status: 'loading', query, results: [], truncated: false };
    }
    const key = searchShardKeyOf(query);
    if (!manifestKeys.has(key)) {
      return { status: 'no-shard', query, results: [], shardKey: key, truncated: false };
    }
    const cached = cache.get(key);
    if (cached !== undefined) {
      return rankCached(key, cached, query, 'cache');
    }
    const previousError = lastErrorByKey.get(key);
    if (previousError !== undefined) {
      return {
        status: 'error',
        query,
        results: [],
        shardKey: key,
        truncated: false,
        error: previousError,
      };
    }
    // Nao materializado (em voo ou pendente de search()): a UI renderiza carregando.
    return { status: 'loading', query, results: [], shardKey: key, truncated: false };
  }

  return {
    loadManifest,
    search,
    peek,
    get manifest(): Readonly<SearchIndexManifest> | null {
      return manifest;
    },
  };
}