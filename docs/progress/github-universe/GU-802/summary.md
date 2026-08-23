# GU-802 — TileLoader com fetch, decode e cache LRU com teto de memoria

- **Agent**: `graphics-engineer` (declarado em `task.agent`)
- **Executado em**: 2026-08-19
- **Camada**: L8 (Motor 3D)
- **DependsOn**: GU-801 (`DONE`), GU-004 (`DONE`)

## O que foi feito

O segundo bloco do motor 3D: `packages/universe/src/octree/` ganhou o carregador de tiles
que alimenta a selecao por viewport do GU-803. `TileLoader` transforma a URL de um tile
binario (ADR-tiles-octree) num `DecodedTile` de `@gu/schema`, com cache LRU com teto de
memoria, dedup de requests em voo, abort por consumidor com refcount e retry com backoff —
tudo observavel por callback (regra 6, nada silencioso).

| Arquivo | Papel |
|---|---|
| `src/octree/decode.worker.ts` | Funcao pura `decodeTileMessage` (fonte unica do decode, padrao `createWorkerCore` do GU-504) + entrypoint real do Web Worker com guard de escopo |
| `src/octree/TileLoader.ts` | Classe `TileLoader` + `TileLoadError` (code/url/attempts/cause) + eventos (`fetchStarted`, `fetchRetry`, `fetchAborted`, `tileCached`, `tileEvicted`, `loadFailed`, `decodeFallback`) |
| `src/octree/loader.test.ts` | 26 testes contra servidor HTTP local servindo tiles sinteticos reais (`generateSyntheticTile`) |

**56/56 testes no pacote** (30 do GU-801 seguem verdes). Typecheck 5/5, lint 0.

## Por que

GU-802 e o elo entre os dados (tiles binarios, GU-004/GU-601/GU-603) e a tela (GU-803 em
diante): e ele que leva o octree do R2 para a GPU sem travar a thread principal. O decode
em Web Worker (criterio 2) protege o orcamento de 2ms/frame que o GU-803 define para a
selecao; o cache LRU com teto de 512 MB (criterio 3) e a politica de memoria que o
ADR-tiles-octree estabeleceu na secao "Selecao de tiles no cliente"; a dedup e o abort por
refcount (criterios 4/5) evitam requests inuteis ao R2 — cada Class B op economizada e
espaco no free tier do Cloudflare (ADR-hospedagem).

## Decisoes nao obvias

### 1. Fonte unica do decode: worker real, fallback inline e fake de teste chamam a MESMA funcao

`decodeTileMessage` (decode.worker.ts) e a unica funcao que conhece o protocolo
id/result/error e a unica que chama `decodeTile` de `@gu/schema` (regra inviolavel #4 — o
parse nunca e reimplementado). O worker real posta com transferable (zero-copy nos dois
sentidos); o fallback inline (jsdom/SSR sem `Worker`) e o worker fake dos testes delegam a
esta mesma funcao. Sem isso, um teste de worker ficaria verde com o decode real quebrado.

### 2. Politica de abort com refcount por consumidor

`load(url, { signal })` registra o signal como consumidor do request em voo. Abort de UM
consumidor nao cancela o fetch compartilhado (outros ainda o querem); quando o ULTIMO sai, o
fetch e cancelado (`controller.abort()`), o voo sai da dedup e `fetchAborted` e emitido.
Consumidor sem signal nunca cancela (nao tem como sair cedo). Signal ja abortado antes do
load rejeita sem request. Abort nunca gera retry.

### 3. Retry policy por codigo de erro, nao por tipo de erro

Retryable: falha de rede, status >= 500, e decode de download corrompido (`BAD_MAGIC`,
`BUFFER_LENGTH_MISMATCH`, `BUFFER_TOO_SHORT`). NAO retryable: `SCHEMA_VERSION_MISMATCH` (o
dado esta errado para sempre — a correcao e recarregar o manifest, nao repetir o download),
status 4xx, abort. Default 3 tentativas, backoff exponencial jitterizado
(`round(250 * 2^(t-1) * (0.5 + 0.5*rand()))`). Falha final rejeita `TileLoadError`
estruturado; o TileSelector do GU-803 trata erro como "tile nao disponivel" — a cena nao
trava.

### 4. Medicao de memoria pelo `byteLength` REAL do buffer, nunca estimativa

`tile.position.buffer.byteLength` — as views do `DecodedTile` retem o unico `ArrayBuffer`
(40 + 36N bytes). Eviction subtrai o valor exato de `totalBytes`; `memoryBytes()` e a soma
real observavel. Politica de borda: um tile maior que o teto inteiro PERMANECE em cache
(evictar o proprio tile forçaria refetch a cada load).

### 5. Fallback honesto e observavel (regra 6)

Sem `Worker` no ambiente -> decode inline pela MESMA funcao pura + evento `decodeFallback
{reason}`. Falha na criacao do worker (CSP) -> idem com `worker-failed`. Nada de
console.log no pacote; tudo sai pelo callback `onEvent`.

### 6. Abort detectado por `name`, nao por `instanceof DOMException`

O DOMException do undici (Node) e o do browser/jsdom sao de realms diferentes; `name ===
'AbortError'` e o contrato estavel.

### 7. Determinismo total nos testes

`fetchFn`, `decodeWorkerFactory`, `delay` e `rand` sao injetaveis. Tiles sinteticos do
`@gu/schema` (PRNG seedado), delay no-op e jitter fixo (rand = 0.5) — zero timers reais
frageis; o unico timer real e o `waitFor` de polling boundado para observar o abort no
socket do servidor.

## Criterio -> evidencia

| # | Criterio | Veredito | Evidencia |
|---|---|---|---|
| 1 | Carrega por URL usando `decodeTile` de @gu/schema, jamais reimplementa o parse | **PASS** | `decodeTileMessage` delega a `decodeTile`; `TileLoader` nunca le byte do tile; teste `load devolve o tile sintetico correto` compara contra `decodeTile` direto |
| 2 | Decode em Web Worker, thread principal nunca bloqueia | **PASS** | Entrypoint real com transferable zero-copy; fallback inline pela MESMA funcao pura + evento `decodeFallback`; teste com worker fake que delega a `decodeTileMessage` (1 mensagem postada, sem `decodeFallback`) |
| 3 | Cache LRU com teto configuravel (default 512MB), medindo byteLength real | **PASS** | `DEFAULT_MEMORY_LIMIT_BYTES`; `tile.position.buffer.byteLength`; eviction subtrai exato; teste `eviction ao estourar o teto` (cap 3680 = 2 tiles reais, `memoryBytes()` volta ao teto, evento `tileEvicted`) |
| 4 | Requests em voo cancelaveis (AbortController) quando o tile sai do frustum | **PASS** | Abort do ultimo consumidor cancela o fetch (teste confirma abort no socket do servidor, `inFlightCount() === 0`); signal pre-abortado = 0 requests; abort de um de N consumidores nao cancela (refcount); abort durante backoff nao gera tentativa 2 |
| 5 | Deduplicacao: dois pedidos do mesmo tile geram um fetch | **PASS** | `Map<url, InFlight>` com waiters; teste `dois loads concorrentes... exatamente 1 fetch`; dedup vale durante retry (2 consumidores, 2 tentativas, 1 voo) |
| 6 | Retry com backoff em falha de rede; tile que falha nao trava a cena | **PASS** | Teste `500,500,200` (resolve com delays `[188, 375]`, eventos `fetchRetry`); falha persistente rejeita `TileLoadError` e loader segue util; `SCHEMA_VERSION_MISMATCH` NAO faz retry (1 request); truncado faz retry |
| 7 | Teste com servidor local servindo tiles sinteticos, verificando eviction ao estourar o teto | **PASS** | Harness `node:http` com `generateSyntheticTile`; suite inteira roda contra o servidor local; eviction verificada no teto exato |

## Mutacao — os testes conseguem falhar?

| Mutacao hipotetica | Resultado |
|---|---|
| Remover o touch do LRU no cache hit | **MORTA** — 1 teste falha |
| Remover o laco de eviction | **MORTA** — eviction nao acontece |
| Nunca fazer retry (maxAttempts forcado a 1) | **MORTA** — 8 testes falham |
| Desligar a dedup (cada load abre voo novo) | **MORTA** — 4 testes falham |
| Bypass silencioso do Worker para decode inline | **SOBREVIVE** — caminho do worker real so e exercitavel em browser (jsdom/Node nao tem `Worker` global); fica para o Playwright do GU-808 (risco conhecido e documentado no header do loader) |

## Nao-objetivos (deliberados)

| Fora de escopo | Onde entra |
|---|---|
| Exercitar o Worker real em runtime (Node 22.13.1/jsdom nao tem `Worker` global) | `GU-808` (Playwright headless) — premissa assertada em teste |
| Selecao de tiles por frustum culling / screen-space error (consome este loader) | `GU-803` |
| Leitura do `tile_index.bin` e arvore de bboxes | `GU-803` |
| InstancedMesh alimentado pelos TypedArrays do tile | `GU-804` |
| Cache de detalhe de dev (shards JSON) | `GU-701` (já publicado no R2) |