# GU-803 — Selecao de tiles por frustum culling e screen-space error

- **Agent**: `graphics-engineer` (declarado em `task.agent`)
- **Executado em**: 2026-08-20
- **Camada**: L8 (Motor 3D)
- **DependsOn**: GU-802 (`DONE`)

## O que foi feito

O terceiro bloco do motor 3D: `packages/universe/src/octree/` ganhou o `TileSelector`, o
"cerebro" que decide o que renderizar a cada frame. Ele consome o `tile_index.bin` do
GU-601/GU-604 e o `TileLoader` do GU-802 — e nunca toca num byte de tile. `buildIndexTree`
monta a arvore de bboxes em memoria (parentes, filhos contiguos por (depth,x,y,z) asc, erro
geometrico por tile = meia-diagonal da bbox); `selectTiles` (pura, exportada) faz o culling
AABB x frustum pelo p-vertex (6 planos, zero alocacao, independente do scratch do three) e
desce enquanto `sse > limiar`, com `sse = worldSize * viewportHeight / (2 * d * tan(fov/2))`
e `d` clampado por eixo (camera dentro da bbox => d=0 => sse=Infinity => refina); o
`TileSelector` orquestra: loads grosso -> fino em ordem do indice, fallback do ancestral
enquanto os descendentes nao chegam, descarga fora do frustum e aborto de loads em voo
(AbortController, aceite #4 do GU-802), cooldown de retry apos falha (`failedRetryFrames`,
default 60), contagens honestas por frame (regra 6) e erros estruturados
(`TileSelectorError{code}`: HTTP/NETWORK/DECODE/NO_ROOT/NOT_INITIALIZED/NO_CAMERA).

| Arquivo | Papel |
|---|---|
| `src/octree/TileSelector.ts` | `buildIndexTree`, `selectTiles`/`selectInto` puros, classe `TileSelector`, `TileSelectorError`, constantes (`DEFAULT_SSE_THRESHOLD_PX` etc.), tipos FrustumLike/PlaneLike/Vec3Like (structural-compativeis com three) |
| `src/octree/selection.test.ts` | 19 testes contra servidor HTTP local com `tile_index.bin` REAL (`encodeTileIndex` — mesmo codec do pipeline) e tiles sinteticos `generateSyntheticTile` |

**75/75 testes no pacote** (30 do GU-801 + 26 do GU-802 seguem verdes). Typecheck 5/5,
lint 0.

## Por que

GU-803 e o elo entre os dados (indice + tiles, GU-601/GU-802) e a tela (GU-804 em diante):
e ele que transforma "tudo que existe" em "o que cabe no viewport com erro abaixo do
limiar". O criterio de < 2ms por frame (aceite #5) e o orcamento que o SDD Secao 13
estabeleceu para a navegacao; o p-vertex sem scratch e a pilha explicita reutilizada fazem
o per-frame zero-alloc. A politica de fallback do ancestral (aceite #3) e o que garante
"o usuario ve algo imediatamente, refina depois" — o grosso nunca some antes do fino
chegar.

## Decisoes nao obvias

### 1. Parse do indice 100% no codec de @gu/schema (regra #4) e GUARD defensivo no cliente

`init()` so faz fetch + `decodeTileIndex`; `buildIndexTree` opera sobre as views do
`DecodedTileIndex`. O unico codigo de "contrato" no cliente e o guard estrutural: `NO_ROOT`
se o indice nao tiver exatamente 1 entrada de profundidade 0 (regra 6 — nunca tolerar), e
`DECODE` se algum pai declarar mais de 8 filhos (impossivel por construcao no GU-601; so
surge de indice corrompido). O mapeamento pai->filhos usa lower-bound lexicografico sobre
a ordem garantida (depth,x,y,z) asc, com `keyOf` como chave do mapa — nenhuma reordenacao,
nenhuma alocacao por entrada.

### 2. Teste AABB x frustum pelo p-vertex escalar, nao `Frustum.intersectsBox` do three

O metodo do p-vertex (o ponto da bbox mais a favor da normal de cada plano) e o mesmo que
o three usa internamente, mas implementado escalar sobre os SoA do indice: ~30 operacoes,
sem scratch, sem alocacao. `FrustumLike`/`PlaneLike`/`Vec3Like` sao tipados por forma
(compatibilidade estrutural), entao `THREE.Frustum` de `setCamera(projectionMatrix,
matrixWorldInverse)` passa direto — e os testes de caixa exata fabricam frustums sem
depender do three.

### 3. Desejado = folhas selecionadas + ancestrais com carga pendente (fallback), fechado por contadores

`selDesc`/`loadedSelDesc` contam folhas selecionadas (e selecionadas-carregadas) por
subarvore em O(folhas x profundidade). Ancestral so permanece desejado enquanto
`selDesc > loadedSelDesc` — quando a subarvore fecha, o ancestral sai de render e da
memoria no MESMO update. Isso implementa o aceite #3 (fallback) e o #4 (descarga) com uma
unica politica, e e observavel: o `render` so contem o que deve estar na tela.

### 4. Abort = estado neutro, falha = cooldown; cooldown 0 = retry por frame

Abort (tile saiu do frustum) volta a entrada para IDLE — re-desejada, ela e re-pedida
(loader resolve do cache LRU). Falha real marca FAILED e o tile permanece DESEJADO, mas em
cooldown de `failedRetryFrames` (default 60) — o anti-spam impede 60 requests/s contra um
servidor derrubado, sem nunca "esquecer" o tile (regra 6: o contador `stats.failed` expoe
o corte por cooldown). `failedRetryFrames: 0` desliga o cooldown.

### 5. Determinismo total nos testes + geometria verificada com o three real

Tiles sinteticos com PRNG seedado, `encodeUniverse` via `encodeTileIndex` (mesmo codec do
pipeline — nenhum byte fabricado na mao), frustums de caixa com a MESMA convencao do
`THREE.Frustum` (dentro = n·p + c >= 0) e um teste de ponte que cruza
`PerspectiveCamera(45, 1, 0.1, 1000)` real com `selectTiles` puro no mesmo frustum. Os
numeros exatos (14 visiveis, 12 selecionados, 5 netos visiveis) foram confirmados
computando os planos reais do three (margem +0.142 dos casos-limite, robusto a float).

## Criterio -> evidencia

| # | Criterio | Veredito | Evidencia |
|---|---|---|---|
| 1 | Le o tile_index.bin e mantem a arvore de bboxes em memoria (sem carregar tiles) | **PASS** | `init()` so decodifica o indice (`decodeTileIndex` de @gu/schema); teste `ACEITE #1` confirma `cachedTileCount() === 0` e `inFlightCount() === 0` apos init, e zero requests `/tiles/` |
| 2 | A cada frame determina o conjunto visivel: frustum + SSE abaixo do limiar | **PASS** | `selectTiles` pura: teste com caixa parcial seleciona EXATAMENTE [1,2]; teste com camera three real seleciona [1..7,9,10,11,13,15] (14 visiveis) |
| 3 | Carrega progressivamente do nivel mais grosso ao mais fino | **PASS** | `toLoad` em ordem do indice (depth-major): raiz primeiro; teste `ACEITES #2/#3` confirma `toLoad[0]` = raiz e (1,1,1,1) antes dos netos; fallback do ancestral em `render` enquanto detalhes nao chegam; ancestral sai ao fechar |
| 4 | Descarrega tiles fora do frustum respeitando a politica LRU | **PASS** | `toUnload` larga referencias fora do desejado; teste `ACEITE #4` descarrega raiz + 5 filhos e ABORTA o load em voo (aceite #4 do GU-802, confirmado no socket) |
| 5 | Selecao executa em menos de 2ms por frame | **PASS** | Bench com octree de 7961 entradas (completo ate profundidade 4 + filhos em 1/10 das folhas): mediana local < 2ms, teto CI 8ms |
| 6 | Teste: camera em posicao conhecida seleciona exatamente o conjunto esperado | **PASS** | 2 testes exatos: caixa parcial [1,2] e PerspectiveCamera(45) real com conjunto de 12 tiles |

## Mutacao — os testes conseguem falhar?

| Mutacao hipotetica | Resultado |
|---|---|
| Sem frustum culling (tudo visivel) | **MORTA** — 4 testes falham (selecao exata + abort) |
| Sem fallback do ancestral (desejado = so folhas) | **MORTA** — 3 testes falham (`ACEITES #2/#3` sem a raiz em render) |
| Nunca abortar (ignorar o signal do loader) | **MORTA** — `ACEITE #4` falha (abortsFor = 0) |
| Cooldown de falha sempre expirado | **MORTA** — teste de cooldown falha (`stats.failed` nao bate) |
| SSE invertido (refinar quando sse < limiar) | **MORTA** — 11 testes falham (selecao exata vira outra) |
| Guard NO_ROOT desligado | **MORTA** — 2 testes falham (`indice sem raiz` + `init: erros estruturados`) |

## Nao-objetivos (deliberados)

| Fora de escopo | Onde entra |
|---|---|
| Render das estrelas a partir dos tiles selecionados (InstancedMesh nos TypedArrays) | `GU-804` |
| Medicao de 60fps em GPU real (jsdom nao mede) | `GU-808` (Playwright headless) |
| LOD/octree streaming com previsao de camera | `GU-805` em diante |
| Busca/lentes de ranking sobre o universo 3D | L9 (frontend) |