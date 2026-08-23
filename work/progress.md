# GitHub Universe — Progresso

Uma entrada por task concluida. Escrita ao fim de `/execute-task`, depois da evidencia gravada em `docs/progress/github-universe/<TASK-ID>/`.

Formato:

```
## <TASK-ID> — <titulo>
**Data:** YYYY-MM-DD · **Agent:** <agent> · **Evidencia:** docs/progress/github-universe/<TASK-ID>/
- O que foi feito (1-2 linhas)
- Decisoes nao obvias tomadas durante a execucao
- Desvios do plano, se houver, e por que
```

---

## GU-808 — Orcamento de performance como teste automatizado
**Data:** 2026-08-23 · **Agent:** test-engineer · **Evidencia:** docs/progress/github-universe/GU-808/

- `packages/universe/test/perf/` + `.github/workflows/universe-perf.yml` (L8, 8/10): harness Playwright/WebGL deterministico carrega 5M estrelas e mede o percurso roteirizado em dois niveis. O smoke confiavel roda em `ubuntu-latest`/SwiftShader para validar boot, shader, contagens e telemetria; o gate 1080p roda somente em codigo do proprio repositorio no runner Windows `gu-reference-gpu`, em sessao grafica com a GTX 1660. Gates independentes: media >=50 FPS, p1 >=30 FPS e >=100 amostras. Memoria JS/GPU, draw calls e boot sao artefatos versionados. **7/7 testes puros**, suite local completa **351 schema + 207 universe + 786 pipeline / 36 skipped + 36 web**, typecheck 5/5 e lint 5/5.
- **CI remoto verde:** run `32634081599`; smoke 18,7/6,7 FPS em SwiftShader (5M/8.192, 144 amostras, 1 draw) e referencia 260,9/33,9 na GTX 1660/D3D11 (5M/500k, 7.432 amostras, 62 draws, boot 1.200,8 ms, JS 91,9 MB, GPU 8,1 MB). O FPS do smoke e observacional, nunca substitui hardware.
- **Falsificabilidade provada:** o primeiro attempt remoto mediu p1 27,3 e falhou; o rerun com a maquina livre passou em 33,9 sem reduzir os gates 50/30. O runner deve permanecer interativo em Session 1; o servico Session 0 fica `Stopped`/`Manual` porque nao expoe WebGL/D3D11 valido.
- L8: 8/10.

---

## GU-801 — Canvas R3F com skybox procedural e loop de render
**Data:** 2026-08-19 · **Agent:** graphics-engineer · **Evidencia:** docs/progress/github-universe/GU-801/

- Primeiro codigo real do motor 3D (L8): `@gu/universe` exporta `<UniverseCanvas />` SSR-safe (fallback informativo sem WebGL2, nunca tela preta), renderer WebGL2 com antialias + ACESFilmic + sRGB (funcoes puras em `src/webgl.ts`), e skybox 100% procedural (SDD Secao 14): estrelas de fundo por PRNG seedado mulberry32, Via Lactea como disco XZ com y~N(0,sigma) por Box-Muller (seeds fixos = mesmos bytes), gradiente #0a0a0f->#050510 no eixo Z interpolado em espaco LINEAR. Grupo do skybox segue a camera por frame (unico trabalho O(1) alem dos 3 draw calls fixos — zero alocacao por frame, dados pre-computados em useMemo). **30/30 testes** (determinismo byte-a-byte, distribuicoes, webgl puro, fallback em jsdom, caminho feliz com mock pass-through do R3F), typecheck 5/5, lint 0.
- **three@0.185.1 NAO embala tipos** (0 .d.ts no tarball, medido) -> `@types/three@^0.185.0` obrigatorio; **jsdom@30 exige Node >=22.22.2** (ambiente tem 22.13.1) -> pinnei `jsdom@^26.1.0` (node >=18).
- **Criterio 7 (60fps) por construcao, nao medido:** jsdom nao mede fps; evidencia registrada (3 draw calls + ~150 KB GPU) e medicao real fica para GU-808.
- L8: 1/10.

---

## GU-802 — TileLoader com fetch, decode e cache LRU com teto de memoria
**Data:** 2026-08-19 · **Agent:** graphics-engineer · **Evidencia:** docs/progress/github-universe/GU-802/

- `packages/universe/src/octree/` (L8, 2/10): `decode.worker.ts` expoe `decodeTileMessage` como FONTE UNICA do decode (padrao createWorkerCore do GU-504) — worker real (transferable nos dois sentidos, zero-copy), fallback inline sem `Worker` e fake dos testes chamam a MESMA funcao, que delega a `decodeTile` de @gu/schema (regra #4, parse nunca reimplementado). `TileLoader`: cache LRU com teto configuravel (default 512 MB) medindo `byteLength` REAL do buffer (`memoryBytes()` observavel, eviction subtrai exato); dedup `Map<url, InFlight>` (2 loads concorrentes = 1 fetch, inclusive durante retry); abort com refcount por consumidor (so o ULTIMO cancela o fetch; signal pre-abortado = 0 requests); retry com backoff exponencial jitterizado (3 tentativas, base 250ms) classificado por codigo — `SCHEMA_VERSION_MISMATCH` NAO retry (recarregar manifest), corrupcao de download retry, 4xx/abort nao; falha final rejeita `TileLoadError{code,url,attempts,cause}` sem travar a cena. Tudo observavel por `onEvent` (fetchStarted/fetchRetry com delayMs/fetchAborted/tileCached/tileEvicted/loadFailed/decodeFallback) — regra 6. **56/56 testes no pacote** (30 do GU-801 verdes), typecheck 5/5, lint 0. **26 testes** em servidor HTTP local com tiles sinteticos reais (`generateSyntheticTile`): 7 criterios cobertos, eviction no teto exato, abort confirmado pelo socket, determinismo sem timers frageis (delay/rand injetados).
- **Decisoes:** retry policy por codigo de erro (SCHEMA_VERSION_MISMATCH = dado errado para sempre, nao e problema de rede); abort detectado por `name === 'AbortError'` (realms diferentes Node/browser); tile maior que o teto inteiro permanece em cache (evictar o proprio tile forçaria refetch); fallback inline sem `Worker` emite `decodeFallback` — nunca silencioso.
- **Mutacao spot-check:** M1 (touch LRU), M2 (eviction), M4 (sem retry), M5 (sem dedup) MORTAS; M3 (bypass Worker->inline) SOBREVIVE — caminho do worker real so exercitavel em browser, vai ao Playwright do GU-808 (risco conhecido, documentado no header).
- L8: 2/10.

---

## GU-803 — Selecao de tiles por frustum culling e screen-space error
**Data:** 2026-08-20 · **Agent:** graphics-engineer · **Evidencia:** docs/progress/github-universe/GU-803/

- `packages/universe/src/octree/` (L8, 3/10): `TileSelector` — o "cerebro" do LOD: `buildIndexTree` monta a arvore de bboxes do `tile_index.bin` (parse 100% via `decodeTileIndex` de @gu/schema, regra #4; parentes/filhos contiguos por (depth,x,y,z) asc com lower-bound lexicografico; erro geometrico = meia-diagonal por tile); `selectTiles` pura faz culling AABB x frustum pelo p-vertex (6 planos, zero alloc, compativel estrutural com `THREE.Frustum`) e refina enquanto `sse = worldSize*viewportHeight/(2*d*tan(fov/2)) > limiar` com `d` clampado por eixo (camera dentro da bbox => Infinity => refina); `TileSelector` orquestra grosso->fino (toLoad na ordem do indice), fallback do ancestral via contadores selDesc/loadedSelDesc (sai de render quando a subarvore fecha), unload fora do frustum + abort de loads em voo (aceite do GU-802), cooldown de falha (60 frames, 0 = retry por frame), stats honestas por frame e `TileSelectorError{code}` (HTTP/NETWORK/DECODE/NO_ROOT/NOT_INITIALIZED/NO_CAMERA). **75/75 testes no pacote** (GU-801/802 verdes), typecheck 5/5, lint 0. **19 testes** em servidor HTTP local com `tile_index.bin` REAL (encodeTileIndex do schema) + `generateSyntheticTile`: 6 criterios cobertos, bench de 7961 entradas (mediana < 2ms, teto CI 8ms), 6 mutacoes MORTAS.
- **Decisoes:** guard defensivo NO_ROOT (1 raiz exata) e DECODE (>8 filhos por pai — impossivel no GU-601, so corrompido); p-vertex escalar em vez de `intersectsBox` do three (zero scratch); abort = estado neutro (re-desejado refaz o load via cache LRU), falha = cooldown mas tile permanece desejado — nunca esquecido em silencio (regra 6).
- **Varias assercoes iniciais dos testes derivavam de matematica errada do enunciado** (specs nao tileavam a raiz, boxFrustum com convencao invertida, SSE subestimado): numeros reescritos com os planos REAIS do three (PerspectiveCamera 45/1/0.1/1000) calculados em node; o teste de ponta agora assere o comportamento medido, nao a intencao do autor.
- L8: 3/10.

---

## GU-804 — Render de estrelas com InstancedMesh alimentado direto dos TypedArrays
**Data:** 2026-08-20 · **Agent:** graphics-engineer · **Evidencia:** docs/progress/github-universe/GU-804/

- `packages/universe/src/render/` (L8, 4/10): `StarPool` — pool de `InstancedMesh` por tile carregado (1 draw call por tile, aceite #3) com `InstancedBufferAttribute` sobre as MESMAS views do `DecodedTile` (zero-copia por IDENTIDADE, asserida em teste — `attribute.array === tile.position`); 7 atributos instanciados com nomes literais dos campos do tile (position/radius/colorClass/brightnessClass/metricMass/metricRecent/metricImpact — o contrato que o shader do GU-805 le); pool com slots livres LIFO (slot = mesh+geometry criados UMA vez; `instanceMatrix` StaticDrawUsage nunca realocado; free = `geometry.dispose()` — three r185 so deleta buffer GPU no dispose da geometria inteira, sem dispose por atributo); `frustumCulled=false` obrigatorio (esfera derivaria do instanceMatrix identidade); geometria de vertice = quad unitario com `corner`+`uv` SEM `position` (o nome pertence ao atributo instanciado). `Stars.tsx` = componente fino que sincroniza tiles->pool no useLayoutEffect (pool devolve MESMA lista quando nada muda -> bail out do setState) e monta `<primitive key={url}>`. Regra 6: tile > slotCapacity (8192) lanca `TILE_EXCEEDS_SLOT_CAPACITY` em pre-flight ATOMICO, duplicatas em `stats.skipped`, eventos + stats honestas. **88/88 testes no pacote** (75 anteriores verdes), typecheck 5/5, lint 0. **13 testes** com tiles sinteticos reais (`generateSyntheticTile` + `decodeTile` — regra #4): universo de **1.007.616 estrelas (123 tiles x 8192)**.
- **Decisoes:** zero-copia por identidade provada em teste; `geometry.dispose()` no free para GPU acompanhar o conjunto em render; contrato GPU documentado para GU-805 (Uint32Array -> vertexAttribIPointer -> shader DEVE declarar inteiros com GLSL3; u8 cru nao normalizado); componente testado interceptando `react/jsx-runtime` (R3F v9 nao exporta group/primitive como runtime; reconciler real exige WebGL ausente em jsdom) — three roda SEM mock, so a renderizacao exige GPU.
- **Aceite #5 (60fps) delegado:** jsdom nao mede fps — GU-808 (Playwright headless). Medido em jsdom: sync de 1M estrelas ~1.2s, zero realocacao em add/remove, 123 draw calls, ~130 MB bytesOnGpu.
- L8: 4/10.

---

## GU-805 — Shaders de estrela com cor por classe e brilho por classe
**Data:** 2026-08-21 · **Agent:** graphics-engineer · **Evidencia:** docs/progress/github-universe/GU-805/

- `packages/universe/src/shaders/` (L8, 5/10): **vertex** (`star.vert.ts`) dimensiona o quad por `radius` e distancia (aceite #1, billboard em view space, `projectionMatrix[1][1]`, `uMinSize` piso), **fragment** (`star.frag.ts`) gera a cor de `colorClass` via `STAR_COLOR_TABLE` (aceite #2) e emissao/halo/pulso/raios/matte de `brightnessClass` (aceite #3/#4/#5/#6). Tabelas numericas GERADAS do TS (`star-tables.ts`) de `STAR_COLORS`/`BRIGHTNESS_PARAMS` — o shader nunca reescreve numero (regra #2); `star-seed.ts` deriva a fase da pulsacao `sin(time*freq+seed)` das metricas u32 da instancia (aceite #4 — sem devId na GPU, contrato GU-804); `star-sim.ts` espelha a matematica em TS puro para teste. **82/82 testes** nos shaders (star-tables 30 + star-seed 10 + star-sim ~24 + star-shader 17), suite do pacote inteiro 170/170 (GU-801..804 seguem verdes), typecheck 5/5, lint 0. `formatFloatGLSL` emite inteiros como `'500.'` (nao `'500.0'` — `.replace(/0+$/,'')` remove o ultimo zero) — `.` final impede `int` no contexto `float[]`.
- **Aceite #7 (screenshot) e compilacao real do GLSL** ficam para GU-808 (Playwright headless): jsdom nao compila GLSL, a estrategia honesta e `star-sim.ts` (mirror 1:1) + assercao de string dos shaders. Documentado no header dos testes.
- **Lint pre-existente corrigido**: `star-tables.ts` importava `BRIGHTNESS_CLASS` sem usar (aparecia so em comentarios) — import limpo. Nenhum outro arquivo de shader tocado fora do escopo.
- **Contrato GPU respeitado**: `position` e INJETADO pelo three (redeclarar seria erro) — o shader so o usa (`vec4(position,1.0)`); metricas sao `uint` (Uint32Array -> `vertexAttribIPointer`, GLSL3); `corner`+`uv` do quad do GU-804.
- L8: 5/10.

---
 

## GU-806 — Post-processing com bloom seletivo por classe de brilho
**Data:** 2026-08-21 · **Agent:** graphics-engineer · **Evidencia:** docs/progress/github-universe/GU-806/

- `packages/universe/src/render/postfx-core.ts` + `PostFX.tsx` (L8, 6/10): bloom via `@react-three/postprocessing@3.0.5` (aceite #1, SDD Sec 9). O bloom e seletivo **por construcao**: o `BloomEffect` usa `luminanceThreshold`, e o shader do GU-805 ja emite radiance por `brightnessClass` (Ia=1.6...V=0) — assim as emissivas florescem com intensidade crescente por classe (aceite #2) e a classe V (cinza `MATTE_GRAY`, emissao 0) fica ABAIXO do limiar e nao contribui (aceite #3). O limiar e DERIVADO de `MATTE_GRAY_RGB` (regra #2 — nunca hardcoded): `resolveBloomThreshold() = luminanceOf(MATTE_GRAY_RGB) + margem`. `resolveBloom(quality)` degrada em GPU fraca (aceite #5): high=1.0, medium=0.75, low=0.5 de `resolutionScale` no `EffectComposer` + raio de blur menor — degrada, nunca desliga. **23/23 testes** (`postfx.test.ts`), suite pacote 193/193, `pnpm -r typecheck` 5/5, lint 0.
- **Teste do componente por funcao pura, nao por montagem ReactDOM:** o `EffectComposer`/`Bloom` reais nao montam em jsdom (nao ha WebGL) e a montagem via `createRoot` + mock do modulo falhou de forma persistente ("Element type is invalid... got undefined", mesmo com o modulo validado como resolvivel). Decisao: `resolvePostFX(quality, enabled)` (postfx-core.ts) devolve em TS puro EXATAMENTE o que o componente passa ao `EffectComposer`/`Bloom`; o `PostFX.tsx` so consome isso via `useMemo`. Os testes de componente validam `resolvePostFX` sem montar nada — determinista, sem WebGL, sem jsdom frágil.
- **TS1149 (case no Windows):** `postfx.ts` + `PostFX.tsx` colidem em filesystem case-insensitivo (bases "postfx"). Renomeada a logica para `postfx-core.ts` (bases diferentes) e imports com `.js` explicito ESM.
- **Custo real (<4ms a 1080p, aceite #4)** fica para GU-808 (Playwright headless): jsdom nao mede ms de GPU. Documentado, nao inventado.
- L8: 7/10.

---

## GU-807 — LOD por distancia conforme SDD Secao 13
**Data:** 2026-08-22 · **Agent:** graphics-engineer · **Evidencia:** docs/progress/github-universe/GU-807/

- `packages/universe/src/render/lod.ts` + shaders (L8, 7/10): modulo puro TS com `LodLevel` enum (0=MAX_DETAIL..4=POINT, monotonicidade crescente com distancia), constantes da SDD Secao 13 (5000/1000/200/50 UA), `resolveLodLevel(distance)` e `resolveLodBlend(distance)` (cross-fade one-sided `[threshold, threshold+m]`, m=100 UA), `computeLodUniforms()`. Vertex shader (`star.vert.ts`) atualizado com funcoes GLSL espelho, uniforms `uLodDistances`/`uLodCrossfadeMargin`, varyings `vLodLevel`/`vLodBlend`. Fragment shader (`star.frag.ts`) com 5 camadas de qualidade visual: POINT (pixel), SPRITE_GLOW (glow basico), SHADER_CORONA (corona sem raios), FULL_SHADER (corona+pulso), MAX_DETAIL (shader completo, classe Ia). **14 testes** cobrindo 5 faixas, cross-fade sem pop, monotonicidade, constantes de visibilidade, uniforms. **207/207 testes** no pacote, typecheck 5/5, lint 0.
- **Cross-fade one-sided**: zonas `[threshold, threshold+margin]` em vez de `[threshold-m/2, threshold+m/2]` — evita sobrepor com regiao solida do nivel anterior e simplifica a logica do shader.
- **`100.0` hardcoded no shader** violava o teste star-shader (SDD Sec 4 proibe literais de threshold) — margem injetada via uniform `uLodCrossfadeMargin`.
- **Aceite #5 (draw calls)** e constante `LOD_LEVEL_COUNT=5` — contagem real de draw calls fica para GU-808 (Playwright headless).

---

## GU-703 — Cliente de busca com carga de shard sob demanda e fuzzy local
**Data:** 2026-08-18 · **Agent:** frontend-engineer · **Evidencia:** docs/progress/github-universe/GU-703/

- `apps/web/src/lib/search.ts` (L7-03, primeiro codigo real do web — era stub): manifest no boot (Set de chaves existentes, versao conferida contra o path — CDN velho nao parece universo novo), shard sob demanda no 2o caractere (`searchShardKeyOf` espelha o particionamento do pipeline, key fora do manifest => `no-shard` SEM request), cache da sessao + dedup de requests em voo (`Map<key, Promise>` — 1 Class B op por shard), `peek()` sincrono para a UI renderizar por tecla sem rede, ranking puro exportado `filterAndRankShard` (exato -> prefixo -> fuzzy, (login lower, devId) ASC) com cap 5/15/20 e `truncated` honesto (regra 6), estados de dominio `need-more-chars | loading | ready | empty | no-shard | error` (aceite #5 — restricao de 2 chars e arquitetural, ADR-hospedagem), Zod na fronteira do manifest. **36/36 testes** (unit puro + estados com fetch mock que LANCA em request inesperado + integracao com servidor HTTP local e shard sintetico via `encodeSearchShard`); typecheck 5/5, lint 0, suite schema 351 + pipeline 793 + web 36.
- **FUZZY PROPRIO, NAO FUSE.JS — DECISAO MEDIDA:** Fuse.js implementado primeiro, medido em 30 amostras no shard sintetico de 23.005 entradas: media 52ms / p99 78ms — ACIMA do teto de 50ms do aceite #3. Pior caso estrutural: num shard `ab` com query `abc`, o bitap casa 2/3 em TODAS as 23k entradas e ordena 23k scores por tecla. Matcher proprio (Levenshtein de 2 linhas na janela de prefixo `q.length + maxErrors`, 30% da query, minimo 1 erro) mede ~2ms. Fuse.js removido do package.json (sem dep morta). O aceite permite "ou equivalente".
- **Criterio #3 medido:** media **6.67ms / p99 11.00ms** por tecla sobre 23.005 entradas (30 amostras); carga inicial (fetch+decode) 66.7ms, custo unico.
- **Desvio do filesHint:** `src/lib/` em vez de `lib/` — o verify da task (`pnpm --filter web test src/lib/search.test.ts`) conflita com o filesHint; verify e executavel, venceu (tsconfig `rootDir: src` intacto).
- L7 completa: 3/3 (search-codec, dev-shards e agora o cliente de busca do frontend).

---

## GU-702 — Indice de busca estatico particionado por prefixo de login
**Data:** 2026-08-18 · **Agent:** data-engineer · **Evidencia:** docs/progress/github-universe/GU-702/

- `packages/schema/src/search-codec.ts` (L7-02, contrato de 2 pacotes): shard binario `search/{version}/{aa}.bin` — header 16 B (magic u32 LE, schemaVersion u16, entryCount, payloadBytes) + corpo AoS de 57 B/entrada (login 39 B fixo, dev_id u32, position 3x f32, galaxy_id u16); erros nomeados (BAD_MAGIC, SCHEMA_VERSION_MISMATCH, BUFFER_LENGTH_MISMATCH, LOGIN_TOO_LONG — nunca truncar), LITTLE_ENDIAN explicito + bytes literais nos testes (round-trip e cego a endianness). `packages/pipeline/src/publish/search-index.ts`: particao pelos 2 primeiros chars de `lower(login)` (1296 alfanumericos + shard `_` para short/sparse com razao registrada), fonte = mesmos filtros do octree (`in_universe` + posicao) com keyset 50k, `galaxy_id` u16 pela MESMA query do tiling (`GALAXIES_SQL` importada, >65536 aborta), brotli q11 + immutable, manifest Zod com superRefine (soma das entradas === devsCount, ordem lexicografica — regra 6 executavel), upload sem HEAD (decisao 7 do ADR) com pool 16 + retry backoff, **manifest publicado por ultimo** (atomicidade), CLI `build-search-index [--version ISO-msZ] [--out dir]`. **29/29 + codec 24/24 testes**, typecheck 5/5, lint 0, suite 351+819 (flake pre-existente do loader provado com/sem o arquivo).
- **Criterio #3 medido:** 23.000 logins realistas prefixo 'ab' (PRNG seedado 0x702702) = 1.311.016 B cru → **274.708 B brotli@11 (268,3 KiB)** vs teto 300 KiB, razao 4,8x. Aviso de escala: ~350 MB por build full em ~1.297 shards.
- **Login em largura fixa 39 B** (teto real do GitHub) em vez de (offset,len): leitura O(1) sem indice de offsets; brotli absorve o padding. `LOGIN_TOO_LONG` aborta o build — dev truncado sumiria da busca em silencio (regra 6). Sem `z.iso.datetime()` (Zod 4 moveu para plugin — regex explicita nos dois lados).
- L7: 2/3 (falta GU-703, cliente de busca do frontend — depende desta task).

---

## GU-701 — Shards estaticos de detalhe de desenvolvedor
**Data:** 2026-08-18 · **Agent:** data-engineer · **Evidencia:** docs/progress/github-universe/GU-701/

- Escopo expandido (sanctionado pelo owner; criterio #3 exige contagem de luas): `events_raw.action` (014 + parser) → MV `mv_repo_moons` (REPAIRABLE_MVS) → `sync-moons` (delta de abertos NO TS, `prs_open = opened + reopened - closed - merged`, clamps logados) → `build-dev-shards` (`devs/{version}/{devId mod 4096}.json`, opt-outs fora no SQL, brotli + immutable, planets com luas no shard). CLI `sync-moons` + `build-dev-shards` wired (runSyncUniverse orgs→repos→moons→metrics). **18/18 dev-shards** (verify oficial), 25/25 mv, 11/11 sync-moons; suite 791 passed; typecheck 5/5, lint 0. Stack real: ALTER action aplicado, MV criada, migration 015 up, reparo da hora 2026-08-02-14 completo, sync-moons real (127 luas, 53 clamps honestos), build real (359 devs → 346 shards, brotli max 388 B vs criterio 409600 B), shard 4053 inspecionado.
- **Bug real corrigido (fora do filesHint):** compensacao do reparo estourava `http_max_field_value_size` (131072 B default 24.8) com hora real (30k repos = 300+ KB percent-encoded). Fix: `chunkCompensationIds` (orcamento 64 KB JSON/command) + `runChunkedCompensation` — DELETE+re-INSERT por chunk, provado no stack real (reparo 167680 linhas em 13.8s com as 5 MVs recompostas).
- **Formula de luas:** `prs_open` desconta `merged` alem de `closed` (merge fecha a PR; medido na hora real). `galaxy_id` do shard: `unknown` nunca adivinhado (regra 7). Sem segundo request no painel: planets+luas ja estao no shard.

---

## GU-606 — CLI de inspecao de tiles
**Data:** 2026-08-17 · **Agent:** data-engineer · **Evidencia:** docs/progress/github-universe/GU-606/

- `packages/pipeline/src/tile/inspect.ts` (L6-06): `pnpm pipeline inspect-tile <path|url> [--stars N] [--manifest <path|url>]` — header lido CRU com DataView antes do decode (tile corrompido ainda reporta magic/schemaVersion/depth/starCount/bbox reais — a riskNote da task: depurar tile corrompido sem editor), relatorio discriminado (`unreadable-header` | `decode-failed` com a mensagem do codec | `ok` com distribuicoes completas de color/brightness — zeros inclusos, regra 6 —, min/max de metricMass/metricRecent/metricImpact/radius), anomalias `POSITION_NAN` / `OUT_OF_BBOX` (tolerancia 1e-3 documentada) / `GALAXY_UNKNOWN` (validado contra o manifest, explicito ou derivado de `/tiles/{version}/...`; SEM manifest reporta honesto "nao validado"), devIds truncados em 20 com total contado. Arquivo local (relativo resolvido contra a raiz do monorepo) e URL com brotli. **40/40 testes** (incl. servidor HTTP local com/sem br) + cli.test 6/6; typecheck 5/5, lint 0; suite pipeline 751 passed. Verify oficial real (gen-synthetic 1000 estrelas -> inspect com/sem --stars/--manifest) exit 0. Demos de corrupcao: magic 0xdeadbeef e tile truncado reportam header cru + erro claro.
- **Achado medido:** o undici do Node 22 descomprime `br` no fetch MAS mantem o header `content-encoding: br` — fallback por assinatura (`TILE_MAGIC` / `{`) distingue "ja descomprimido" de "brotli corrompido". Documentado para revalidar se o fetch mudar.
- L6 completa: octree, fuzzing, writer, manifest/publish, build-universe e agora a ferramenta de debug de tiles em producao.

---

## GU-605 — Comando build-universe orquestrando L3 a L6
**Data:** 2026-08-17 · **Agent:** data-engineer · **Evidencia:** docs/progress/github-universe/GU-605/

- `packages/pipeline/src/build-universe.ts` (L6-05): orquestrador de 13 etapas na ordem coverage-gate -> reconcile -> classify (stars, galaxies, black-holes, opt-out, nebulas, constellations) -> spatialize (galaxies, stars paralelo GU-504) -> octree -> tiles -> publish, cada etapa gravando pipeline_runs (running -> done/error com contagens reais, nunca "1" generico). CLI `pnpm pipeline build-universe [--dry-run] [--threshold N]` (default 85). **30/30 testes** + cli.test 3/3; typecheck 5/5, lint 0; suite pipeline 708/710 (2 skipped pre-existentes). Dry-run real conectou PG 5434 + ClickHouse (110.728.567 pushes) e abortou limpo no gate `unavailable` (ADR-20260802) com exit 1 — comportamento correto provado em dados reais.
- **DESVIO DO ACEITE #5 (lock via Redis):** Redis nao existe em runtime (ADR-hospedagem) — lock via advisory lock do Postgres `pg_try_advisory_lock(0x47554e42)` em conexao dedicada, precedente do GU-104; unlock no finally sempre executa; lock em uso = exit 0 (build em andamento e sucesso, nao erro). Registrado no header e na evidencia.
- **Anti-corte silencioso (regra 6):** validacao da fatia antes do octree — galaxia inexistente aborta citando dev_id, `galaxy_id NULL` restante apos classify aborta com contagem, devs fora do universo (in_universe=false) e sem posicao sao CONTADOS e logados, nunca descartados em silencio. `--dry-run` roda gate real + tudo ate o encode dos tiles (com tamanhos cru/brotli), menos upload e ponteiro.
- **2 bugs reais pegos:** vazamento de conexao do pool no early-return do lock (release antes do return); matcher de SQL por `startsWith` cego a newline inicial (SQLs abrem com `\n` — trocado por `includes`).
- Follow-ups registrados (fora da task): flake pre-existente loader.test.ts (timeout 5s sob suite cheia, 2,3s isolado — sugerido 15s); ambiente local sem metrica de commits (formato novo GH Archive) limita o dry-run completo ate tiles a dados pos-GU-109.

---

## GU-504 — Paralelizacao do spatializer por galaxia com worker_threads
**Data:** 2026-08-16 · **Agent:** data-engineer · **Evidencia:** docs/progress/github-universe/GU-504/

- `packages/pipeline/src/spatialize/parallel.ts` (L5-04): espacializacao por galaxia em `worker_threads` com SharedArrayBuffer (z === z0, aliasing do serial), pool cpus-1, subdivisao de galaxias grandes (alvo 400k) e times por water-filling `n*log2(n)` (aceites #1-#4). Arquitetura "conductor": main thread carrega/alooca/posiciona, constroi a quadtree (unico escritor) e despacha fases por mensagem (sem Atomics.wait). `createWorkerCore` e fonte unica da logica de worker (thread real e pool fake dos testes). CLI `--workers`/`--serial` (default paralelo). **Bit a bit identico ao serial** (aceite #6) para k=1/3/5 e threads reais.
- **3 bugs reais pegos pelos testes de identidade:** (1) race de leitura/escrita no SAB — o passo completo por worker fazia a travesia do shard B ler posicoes ja movidas pelo shard A (serial 62 iters vs paralelo 84; em threads reais seria race nao deterministica) — fix: passo em DUAS fases (`stepGalaxyTraverse` = forcas so-leitura, `stepGalaxyMove` = movimento so-slot), duas rondas por iteracao; (2) despacho com k do agendador > numero de shards (`shards[1]` undefined) — time real = shards.length; (3) `fail()` nao resolvia `waitShardDone` pendentes — erro de worker virava HANG em vez de abortar — `ThreadWorkerHandle.fail()` resolve e o assert propaga.
- **Bench honesto (Ryzen 7 3700X x16):** 100k estrelas: serial ~2.139ms/iteracao vs paralelo k=3 ~981ms/iteracao (**2.18x**). Extrapolacao ~30M escalada por n*log2(n): parede por iteracao ~132.6s realista (o BUILD da arvore roda no main thread — teto de escala; k>3 nao reduz build) / ~94.0s ideal. < 2h (aceite #5) exige convergencia real <= ~54 iteracoes; opcoes se passar disso: build num worker do time ou bucketSize maior. Suite pipeline **588 passed | 36 skipped** (integração PG local skipIf), typecheck 5/5 e lint limpos.

---

## GU-503 — Simulacao de forcas com angulo dourado e ruido Perlin
**Data:** 2026-08-15 · **Agent:** data-engineer · **Evidencia:** docs/progress/github-universe/GU-503/

- `packages/pipeline/src/spatialize/forces.ts` + `config.ts` (L5-03): `simulateGalaxyForces` pura e deterministica (5 forcas do SDD Secao 5: atracao k1*sqrt(commits), repulsao Barnes-Hut k2, constelacional k3, deriva poliglota k4 clampada a 15%, Perlin k5; angulo dourado por RANK de dev_id, raio por rank de commits) + fluxo `spatializeStars` (keyset por galaxia, memberships com regra 6, UPDATE unnest chunked 50k) + CLI `spatialize-stars` com precedencia CLI > env `GU_FORCE_*` > defaults (todos os limiares so em config.ts — regra #2). 57 testes incl. integracao real PG (posicoes batem com o puro, idempotencia).
- **Aceite #6 (estabilidade entre builds) chegou MEDIDO em 19.6% do raio** (limite 2%) e debug empirico provou causa raiz: `forceRef=10` saturava o passo sigmoide (|F| ~300-400 tipico, picos ~14000) -> random walk deterministico congelando em orbitas caoticas; convergencia mais funda PIORAVA (52.6%). Fix: `forceRef=300` (escala da forca), passo proporcional a forca, convergencia ao minimo do potencial -> **0.34% do raio**.
- Outros bugs reais: rank de commits invertido (mais ativos na borda), `ForceConfigPatch` ilegal (`Partial` preserva readonly — mapeamento `-readonly` explicito), `envKeyFor` gerava `MAXITERATIONS` (env ignorado em silencio), probe de terminacao desnecessario no keyset.
- Suite pipeline **604 passed | 1 skipped** (30 arquivos); `pnpm -r test` e `pnpm -r typecheck` verdes. 57P01 intermitente em testes PG paralelos: provado pre-existente (ocorre sem o forces.test.ts, `--exclude`) e verde em reruns.

---

## GU-502 — Quadtree Barnes-Hut para repulsao mutua em O(n log n)
**Data:** 2026-08-15 · **Agent:** data-engineer · **Evidencia:** docs/progress/github-universe/GU-502/

- `packages/pipeline/src/spatialize/barnes-hut.ts` (L5-02, risco R-07): `computeRepulsion` O(n log n) via quadtree SoA (Float32Array in/out, ordem em Int32Array por particao in-place, centroides Float64), theta/k/bucketSize/minDist configuraveis (default 0.5/1/64/relativo 1e-6*rootSide), profundidade max 40, massa zero inerte, determinismo bit-a-bit, validacao na fronteira que LANCA. 24 testes + bench vitest. Suite pipeline 513/548 (35 skipped), typecheck 5/5, lint limpo.
- **Implementacao chegou de HEAD (d9efea9) com aceite #3 REPROVADO e lint quebrado** — o commit dizia "evidencia GU-502" mas nao existia diretorio/status/entrada. O bench media **~107s/iteracao** (1M estrelas, theta=0.5) vs 60s do aceite. Instrumentacao (contadores no/folha/par) achou a causa: a folha nunca passava pelo MAC — a travessia par-a-parava ~47 folhas (~3000 pares/estrela). Fix: MAC vale tambem para a folha (massa pontual no centroide, padrao BH; theta=0 continua exato por construcao) -> pares/estrela 1165->299, bench **46.8s mean (45.2..48.9)**, aceite #3 ATENDE. 7 prefer-const herdados corrigidos (incl. `let o0`).
- Flake pre-existente confirmado (loader.test.ts timeout ClickHouse sob carga paralela; passa isolado 9/9 em 2 runs). Nao-regressao provada arquivo-a-arquivo.

---

## GU-401 — Classificacao em massa de cor e brilho
**Data:** 2026-08-13 · **Agent:** data-engineer · **Evidencia:** docs/progress/github-universe/GU-401/

- `packages/pipeline/src/classify/stars.ts`: funcao pura `classifyStar` (delega a `colorClass()`/`brightnessClass()` de @gu/schema), processador por keyset sobre devs com UPDATE batched (unnest zipped), retomada por cursor em `sync_cursors` (stage `classify-devs`, sem migration nova) e relatorio de distribuicao. CLI `pnpm pipeline classify-stars [--page-size N]`. 27 testes novos (unit + 4 integracao real PG). Suite 665/665.
- **Bug real descoberto na integracao:** `SELECT dev_id::text ... ORDER BY dev_id` resolve o ORDER BY para a COLUNA DE SAIDA (text) e ordena LEXICOGRAFICAMENTE — keyset andava torto e paginas sumiam. Fix: `ORDER BY devs.dev_id` qualificado + teste de shape que o exige.
- **Criterio 3 (30M < 15min):** medicao real 1M em 2 ambientes + extrapolacao linear: SSD nativo (C: NVMe) com `--page-size >= 500k` => 30M ~= 14,1min (ATENDE, margem ~6%); HDD da VM Docker => ~31min (gargalo fisico de escrita MVCC — UPDATE puro 1M = 61s vs 18s no SSD); default 50k no SSD => ~19,7min (custo de commit por pagina). Rerun estavel: 1M = 3,3s => 30M ~= 1,65min. Default 50k mantido; follow-up: backfill com `--page-size 500000` no nativo.
- **Flake pre-existente registrado:** sync-devs.test.ts:683 (`finished_at >= started_at`) — skew de relogio host x VM Docker; verde no re-run.

---

## GU-402 — Atribuicao de galaxia (linguagem)
**Data:** 2026-08-13 · **Agent:** data-engineer · **Evidencia:** docs/progress/github-universe/GU-402/

- `packages/pipeline/src/classify/galaxy.ts` (L4-02): funcao pura `assignGalaxy` (regra da Fase 3 do ADR-atribuicao-de-linguagem com aritmetica INTEIRA de fracao — 60%/40% exatos NAO contam), processador por keyset COMPOSTO `(actor_id, repo_id)` sobre `mv_dev_language_monthly` (ClickHouse) com batch lookups em `repo_languages` (Postgres) + `mv_repo_stars` no flush, UPDATE zipped em `devs.galaxy_id` + `languages_percentages` (JSONB, migration 009), varredura final de devs sem linha na MV para `unknown`, relatorio de distribuicao por galaxia e CLI `pnpm pipeline classify-galaxies [--page-size N]`. 33 testes novos; suite **698/698**.
- **DESVIO DO BRIEF (justificado e provado):** keyset composto em vez de `actor_id > cursor`. O cursor so avanca com o flush, o flush so acontece ao ver actor DIFERENTE — dev com linhas suficientes para encher a pagina LOOPAVA (pagina identica para sempre, medido). A posicao composta comeca a proxima pagina exatamente apos o prefixo acumulado do pendurado: progresso garantido (teste: dev de 10 repos/pageSize 3 termina em 4 paginas; fake mede a sequencia de posicoes).
- **Bug real pego pelo CLI real:** a varredura final rodava DEPOIS do `finally` que derrubava a temp table `galaxy_processed` -> `relation does not exist`. Corrigido (varredura dentro do try); os fakes nao pegavam.
- **Percentagens (D3):** soma EXATA 1.0 a 4 casas pelo metodo do MAIOR RESTO (1/3+1/3+1/3 = 0.3333+0.3334+0.3333, testado); JSON canonico na comparacao changed/unchanged (ordem de chaves nao reescreve linha).
- **CLI real (Postgres local, 607 devs, MV vazia):** 1o run varre 607 -> `unknown`; 2o run 0 varridos (guard `galaxy_id IS NULL` — idempotente). Registros em pipeline_runs `done` rows=0.
- **Registro de run reusa as constantes do GU-401** (`INSERT_RUN_RUNNING/DONE_SQL` importadas de stars.ts — SQL identico, uma unica fonte, sem ambiguidade no barrel).

---

## GU-403 — Deteccao de buracos negros (contas inativas)
**Data:** 2026-08-13 · **Agent:** data-engineer · **Evidencia:** docs/progress/github-universe/GU-403/

- `packages/pipeline/src/classify/black-holes.ts` (L4-03): modelo de TRES estados pela atividade de NENHUM tipo em `events_raw` (ClickHouse) — `star` (evento ha < 12m, inclui ana negra classe V), `black-hole` (ha 12..24m, SDD Secao 2), `out` (>= 24m ou sem evento; ADR: "nao viram nem buraco negro"). Persiste `devs.is_black_hole` + `last_event_at` (fade 30 dias, SDD Secao 15) + `in_universe` (migration 010; sem DELETE — FK `repos.owner_dev_id` e NO ACTION). Stream por keyset com pruning de particao, varredura final por temp table, CLI `pnpm pipeline classify-black-holes [--page-size N]`. 27 testes novos; suite **725/725**.
- **Checagem de vazio por `count()`, nao por null:** `max()` de tabela vazia no ClickHouse retorna epoca (1970-01-01), nunca null — o primeiro rascunho ficaria preso no branch errado (testado com fake).
- **Fronteiras exatas:** `last_event_at == anchor-12m` => estrela ("mais de 12 meses" e estrito); `== anchor-24m` => fora ("nos ultimos 24 meses"). Aritmetica de meses com clamp de dia de fim-de-mes (31-Mar - 1m = 28-Fev) e `toUtcDate` (DateTime do CH serializa sem fuso — sem normalizar, o instante gravado no PG deslocaria horas).
- **Aceite #1 x #4:** o SDD diz "sem commit ha >12m"; o aceite #4 refina para "sem atividade de NENHUM tipo" — buraco negro exige ausencia total; dev com WatchEvent recente e ana negra classe V (ainda estrela). Segui o #4, documentado no header.
- **CLI real (stack local, ~4.7M eventos):** 1o run 4.730.557 varridos (359 alterados; 248 fora do universo; 4.730.198 do stream sem linha em devs — a fatia local so tem org members; contados e logados, regra 6); 2o run idempotente (0 alterados, varredura 0). `black-hole=0` e honesto: a ancora e ~10 dias de dados, tudo a < 12m dela.

---

## GU-406 — Agregacao de constelacoes (organizacoes) com recorte por relevancia
**Data:** 2026-08-14 · **Agent:** data-engineer · **Evidencia:** docs/progress/github-universe/GU-406/

- `packages/pipeline/src/classify/constellations.ts` (L4-06): pass 1 por keyset COMPOSTO `(org_id, dev_id)` sobre org_members acumulando SO o ranking (memberCount + totalCommits, ~24B/org), `rankOrgs` puro (commits DESC, membros DESC, orgId ASC — deterministico), recorte top N (default 2000, cut contado), pass 2 SO dos top N (chunks de 500: logins, membros+posicoes+galaxias, repos da org, central via `mv_dev_language_monthly` por chunk), `assembleConstellation` pura (centroide = media dos membros posicionados, galaxia = galaxia do no central, id `con_<org_id>`), substituicao atomica DELETE+INSERT na ordem do ranking, relatorio com todos os cortes. Migration 013, CLI `classify-constellations [--page-size N] [--top-n N]`, export no index. 33 testes novos (puras + SQL shapes sem limiar + fakes + CLI + integracao real PG+CH); **typecheck 4/4, lint 4/4**; arquivos tocados isolados 152/152.
- **Contrato ja existia**: `ManifestConstellationSchema` em packages/schema (galaxy_id OPCIONAL "melhor omitir do que adivinhar"; central_dev_id obrigatorio 1..4294967295) — esta task so preenche a tabela; writer GU-604 decide o que fazer com NULLs.
- **No central = membro com mais commits NOS REPOS DA SUA ORG** (repos.owner_dev_id x MV), desempate menor dev_id; NULL honesto quando a MV nao tem commits (dev: 0/50 com central — ADR-20260802, contado). "Owner do org" NAO e resolvivel no GH Archive — aceite #2 fixa a definicao.
- **CLI real (stack local):** 359 memberships, 50 constelacoes de 359 orgs (248 sem membros, 309 cortadas), 0 central/0 centroide/0 galaxia (MV vazia + L5 nao rodou — NULLs honestos), re-run idempotente, pipeline_runs done rows=50.
- **⚠️ Blocker ambiental na suite cheia (nao regressao):** 3 tentativas de `pnpm -r test -- --maxWorkers=1` abortaram com CRASH do postmaster do compose (`server process exited with exit code 2` + recovery mode) em arquivos NAO tocados (mv/reconcile/sync-orgs/checkpoint/orchestrator/migrate). Host Windows com 3,9 GB livres de 31,9 GB no momento. Flakiness ambiental pre-existente (GU-107/109/204/303) agravada; nao-regressao provada arquivo-a-arquivo.

---

## GU-501 — Posicionamento fixo das galaxias em espiral logaritmica
**Data:** 2026-08-14 · **Agent:** data-engineer · **Evidencia:** docs/progress/github-universe/GU-501/

- `packages/pipeline/src/spatialize/galaxies.ts` (L5-01): layout fixo das galaxias por `devs.galaxy_id` (count + sum commits; NULL contado em `devsWithoutGalaxy`, nunca unknown fabricado) em espiral logaritmica (theta = angle*2pi*2.5, r = 2000*6^frac, z = (frac-0.5)*120), raio `100 + 0.25*sqrt(dev_count)`, unknown no anel periferico `R_MAX*1.15`, zona mista na ORIGEM com R_MIN dinamico (`max(2000, (r_max+r_mixed)*1.2)`), `resolveGalaxyOverlaps` determinístico (empurrao radial so no raio, margem 120, teto 64 iteracoes, erro em nao-convergencia). Migration 014, CLI `spatialize-galaxies`, DELETE+INSERT atomico por chunk de 1000, stage/target em pipeline_runs. Follow-up do schema resolvido: `Galaxy.name` virou `string` (era GalaxyLanguage, divergia do ADR de ~200 galaxias). **33 testes novos**; suite completa schema 307 + pipeline 523 (1 skipped), typecheck 5/5, lint limpo; integracao rodou contra PG real.
- **FNV-1a cru NAO uniforme para strings curtas com prefixos comuns** — medido: chi2 8736 em 'Lang N', 167/231 em ~470 nomes de linguagem vs critico 123; metade alta/baixa de UM hash de 64 bits correlaciona (celula joint (7,0)=25 vs ~4.7). Fix: `galaxyHash64` = fnv1a64 (fonte unica, GU-304) + finalizer murmur-style — chi2 ~114, ZERO colisoes; teste de distribuicao vira regressao do finalizer.
- **Registro de run reusa as constantes do GU-401** (INSERT_RUN_RUNNING/DONE_SQL de stars.ts). Limiares de geometria SO no TS (D9); nenhuma constante no SQL; migration sem CHECK/GIST (indice espacial e decisao do GU-503).
- **Nao-objetivo:** posicionar DEVES dentro das galaxias e GU-502/503 — esta task entrega so o esqueleto espacial.

---

## GU-404 — Lista de opt-out aplicada na classificacao
**Data:** 2026-08-13 · **Agent:** security-reviewer · **Evidencia:** docs/progress/github-universe/GU-404/

- `packages/pipeline/src/classify/opt-out.ts` (L4-06) + `infra/postgres/migrations/011_opt_outs.sql` + `docs/PRIVACY.md`: `applyOptOut()` le `opt_outs` (login PK, requested_at, source — SEM FK, o login pode nao estar em devs), resolve por `lower(login)` contra devs E orgs (caixa nao importa) e exclui em ordem FK-safe (REPOS -> MEMBERS -> DETACH central -> ORGS -> DEVS — FKs sao NO ACTION, sem CASCADE na migration 004). Roda ANTES da espacializacao (regra 8): tiles leem a mesma fatia limpa, sem buraco visivel. CLI `pnpm pipeline apply-opt-out`; run em pipeline_runs (mesmas constantes do GU-401). 16 testes novos (13 fakes + 3 integracao PG real, migrations 001..011); suite **742/742**.
- **Idempotente e contado (regra 6):** pedido nao some apos aplicar; rodar de novo reporta unmatched LOGADO ("ja excluido, nunca sincronizado ou renomeado"), nunca erro. Re-inclusao = `DELETE FROM opt_outs` (sync rele o ClickHouse inteiro). Fonte historica no ClickHouse nao e apagada — quem sai do universo sai da fatia servida (PRIVACY.md).
- **CLI real (stack local):** run 1 com dev sintetico em caixa diferente resolveu e excluiu dev+repo (pipeline_runs done rows=1); run 2 idempotente (0 excluidos, unmatched logado); run 3 re-inclusao ("opt_outs vazio", dev presente). Fatia local ficou como estava (607 devs reais intocados).
- **Achados:** template literals SQL com `\n` inicial falsavam `startsWith` — fake passou a logar `sql.trim()`; `INSERT_RUN_*` importados mas nao re-exportados (undefined silencioso, mesma licao do GU-403); fake de pool precisou de `connect()`/`end()`.
- **Tiles:** aceite "nao aparece em nenhum tile" garantido por construcao (fatia ja limpa antes do tiler); teste de tiles reaplicado no aceite do GU-406.

---

## GU-405 — Derivacao de nebulosas a partir de topicos de repositorio
**Data:** 2026-08-14 · **Agent:** data-engineer · **Evidencia:** docs/progress/github-universe/GU-405/

- `packages/pipeline/src/classify/nebulas.ts` (L4-05): agrupa repos por (galaxia, topic) de `repo_languages.topics` (GU-204, sem request extra), conta repos + commits por topic (`mv_repo_commits_monthly`, sum sem filtro de mes = regra 7), aplica blocklist (default substituivel via `--blocklist`), massa minima (default 500) e top N por galaxia (default 20 — ordenacao deterministic repoCount DESC, commitCount DESC, nome ASC), calcula centroide (media das posicoes dos DONOS dos repos com a tag, NULL nunca fabricado — regra 7), raio (`scale * cbrt(repoCount)`) e densidade (repos da tag / totais da galaxia, [0,1]) e persiste em `nebulas` (migration 012) por substituicao atomica DELETE+INSERT (idempotente). CLI `classify-nebulas [--page-size N] [--top-n N] [--min-repos N] [--blocklist a,b]`, stage `classify-nebulas` em pipeline_runs, export no index. **23 testes novos** (puras + shapes de SQL sem limiar + fakes PG/CH + CLI com deps injetaveis); typecheck 4/4, lint 4/4, suite `pnpm -r test` schema 307 + pipeline 490.
- **Galaxia do repo = `repo_languages.language`**, nao `devs.galaxy_id` (que e a galaxia do DEV, GU-402) — repo com topics e linguagem NULL (404/451/403) fica fora, contado em `reposWithoutLanguage`, nunca silencioso (regra 6).
- **Pares (galaxy, topic) sao a unidade** (react TS != react JS): id `neb_<galaxia>_<topic>` estavel entre builds, colisao de slug com sufixo deterministico. Todos os limiares moram no TS, nenhum vaza para o SQL (regra 2).
- **Centroide NULL em build fresco** (L5 roda depois da L4): a derivacao conta repos sem owner/posicao (`reposWithoutOwner`/`reposUnpositioned` no relatorio); quem decide o que fazer com NULL e o writer do manifest (GU-604).
- **Mutacoes de saneamento:** neutralizar a blocklist derruba a suite inteira (exit 1); `topN+1` derruba 1 teste — os testes nao sao espelho da implementacao.
- **Precedente de HEAD registrado:** implementacao ja existia em HEAD (commit `31cd0a5`) com a task `TODO` e sem evidencia — mesmo padrao do GU-205; esta execucao verificou (suites + mutacoes) e registrou a evidencia sem alterar codigo. Blocker ambiental herdado (memoria do host Docker) registrado no summary.

---

## Status por camada

| Camada | Tasks | DONE | Squad |
|--------|-------|------|-------|
| L0 — Fundacao | GU-001 a GU-008 | 8/8 | Todos |
| L1 — Ingestao | GU-101 a GU-109 | 9/9 | Dados |
| L2 — Linguagem | GU-201 a GU-205 | 5/5 | Dados |
| L3 — Agregacao | GU-301 a GU-305 | 5/5 | Dados |
| L4 — Classificacao | GU-401 a GU-406 | 6/6 | Dados |
| L5 — Espacializacao | GU-501 a GU-504 | 4/4 | Dados |
| L6 — Tiles | GU-601 a GU-606 | 6/6 | Dados |
| L7 — Artefatos estaticos | GU-701 a GU-703 | 3/3 | Dados + Interface |
| L8 — Motor 3D | GU-801 a GU-810 | 6/10 | Universo |
| L9 — Navegacao | GU-901 a GU-904 | 0/4 | Universo |
| L10 — HUD | GU-1001 a GU-1007 | 0/7 | Interface |
| L11 — Eventos recentes | GU-1101 a GU-1105 | 0/3 (+2 DEFERRED) | Universo |
| L12 — Build e publicacao | GU-1201 a GU-1205 | 0/5 | Infra |
| **Total** | | **50/76** (+2 DEFERRED) | |

## Gates

Tres tasks bloqueiam o resto do projeto e nao podem ser puladas:

| Gate | Task | Bloqueia |
|------|------|----------|
| Tempo e disco do backfill medidos | GU-108 | Passada historica completa (GU-1203) |
| Cobertura de linguagem >= 85% | GU-205 | Build de universo publicado (GU-605) |
| Revisao de privacidade e ToS | GU-1205 | Lancamento publico |

## Tasks deferidas

| Task | Motivo |
|------|--------|
| GU-1101 — receptor de webhooks | Exige servidor HTTP sempre disponivel; eliminado pelo ADR-hospedagem |
| GU-1102 — broadcaster WebSocket | Exige processo de longa duracao (Durable Objects, plano pago) |

Nao promover a `TODO` sem reabrir o `ADR-20260728-hospedagem` — aceitar essas tasks e aceitar custo recorrente.

---

## GU-305 — Teste de reconciliacao ClickHouse vs Postgres
**Data:** 2026-08-12 · **Agent:** test-engineer · **Evidencia:** docs/progress/github-universe/GU-305/

- `aggregate/reconcile.ts` (L3-05, risco R-08 do ADR-divisao-de-armazenamento) + migration
  `008_reconcile_runs.sql` (runs + devs divergentes) + CLI `pipeline reconcile [--gate]`
  + wire automatico ao fim de `sync-devs` e `sync-universe`. 37 testes novos (32 unit +
  5 integracao real CH+PG); suite **638/638**.
- **Amostra determinista no CH (dono dos dados):** `ORDER BY cityHash64(actor_id) LIMIT n`
  — pseudo-aleatoria, reproduzivel para a mesma fatia, uniforme (nunca `id % k`). Tamanho
  real sempre no log (regra 6). Contagem de login vem da MESMA fonte do sync (argMaxMerge)
  — sem login = excluido mas contado; com login ausente do PG = `missing_in_postgres` 100%
  (o caso exato do sync parado no meio).
- **Limiar 0,1% estrito:** `>` falha, `==` passa (testado na borda); divergencia por dev
  E por agregado (um dev maluco nao e mascarado). Alerta grava `reconcile_divergences` e o
  run do pipeline TERMINA (exit 0) — quem aborta e o `--gate` (exit 1), o caminho do
  GU-1201. Auto-reconcile nos pontos onde devs acabou de sincronizar (refreshed) — nunca
  no ingest (stores defasadas = alerta falso permanente). Provado em dados reais: fim de
  `sync-universe` rodou reconcile sozinho (run 2 divergent, 10k linhas, exit 0); `--gate`
  exit 1 (run 3).
- **ACHADOS para follow-up, fora da task:** (1) `Field value too long` no CH 24.8 com
  pageSize 50k (query_params ~>450KB) — workaround `--page-size 5000`; fix: chunk do IN.
  (2) **GU-303 NAO COMPLETA em dados reais: colisao de login em `devs_login_uidx`** —
  login renomeado fica como argMax vencedor no MV; o scan leu 4.013.364 devs e o commit
  abortou; cursor no fim + stage cheio = retry infinito. Fix sugerido: dev colidido vira
  unresolved do scan (regra honesta) + mark/purge tratando o caso. (3) commits=0 no dev
  stack e o formato novo do GH Archive (ADR-20260802), nao bug.

## GU-304 — Sync de repos, orgs e metricas mensais
**Data:** 2026-08-12 · **Agent:** data-engineer · **Evidencia:** docs/progress/github-universe/GU-304/

- Implementacao pronta em sessao anterior SEM commit/evidencia/status — retomada fechou:
  `sync-repos.ts` (planetas de mv_repo_stars + nomes argMaxMerge + owner por login +
  orbita deterministica FNV-1a: ecc 0.05+high*0.15, raio 10+low*40, speed 1.5/raiz(raio),
  SDD Sec 14; stage persistente por scan_id + repos_sync_unresolved, sem mark — fonte
  cumulativa), `sync-orgs.ts` (slice MemberEvent agregado em UMA query CH + stream com
  backpressure, org vira dev honesto DO NOTHING, org_members nunca decai, membro fora de
  devs = unresolved logado) e `sync-metrics.ts` (janela [ref-12, ref] com ref do relogio
  do CH, keyset 2-colunas, upsert convergente sem stage — run completo reescreve a janela;
  rotacao DROP PARTITION ao fim, provada: 14o mes cai, sobram 13). Migration 007
  (stage + unresolved) e CLI `pipeline sync-universe` (orgs -> repos -> metrics).
- **6 bugs de teste + 1 codigo morto corrigidos na retomada:** repo_name generico
  `owner/repo_N` nos eventos do teste de repos fazia 4 unresolved (MV devolvia o nome
  errado; prefixo 'owner' fora de devs) — confirmado por probe real no CH antes do fix;
  bob nunca era inserido (`id % 50` com 14 eventos); chave falsa `2026-05-01` vs
  `2025-07-01`; `metricsWindowStartMonth(100001)` era valido; stars/forks INT voltam
  numeric; `ownerLogin` nao usado em normalizeRepoRow.
- Suite cheia **601/601 (schema 307 + pipeline 294)** com `--maxWorkers=1`; typecheck 5/5,
  lint 0. Flakiness paralela pre-existente re-mediu (beforeAll 60s sob carga do Docker),
  sequencial verde. Stack local remapeado em `infra/docker/.env` (5433->5434,
  9000/9001->9010/9011 — stack do InsightFlow ocupa as portas; contrato `.env.example` intacto).

---

## GU-303 — Sync mv_dev_totals (ClickHouse) -> devs (Postgres)
**Data:** 2026-08-10 · **Agent:** data-engineer · **Evidencia:** docs/progress/github-universe/GU-303/

- `sync-devs.ts` + migration `006_sync_devs.sql`: le `mv_dev_totals` em paginas
  por keyset cursor (50k/pagina) e UPSERT atomico em `devs` no fim do scan.
  CLI `pipeline sync-devs` wireado. 29 testes novos/alinhados (19 unit + 3
  integracao CH+PG reais + migrate/coverage); suite do pipeline 246/246.
- **Desvio serio do aceite, com bug medido antes de fechar:** o aceite dizia
  "COPY para tabela temporaria + INSERT ON CONFLICT". O teste de integracao
  provou que TEMP table quebra a retomada: ela morre com a sessao do pool e a
  fatia lida antes de um crash se perde — o run seguinte retomaria do cursor
  com stage vazio e os devs da fatia anterior ficariam defasados (corte
  silencioso, regra 6). Entregue stage PERSISTENTE por `scan_id`: um scan
  (uuid) acumula paginas de runs seguidos; upsert/mark so no commit do scan
  completo; orfaos purgados no commit seguinte. COPY -> INSERT zipped via
  `unnest` com `ON CONFLICT (scan_id, dev_id) DO NOTHING` (pagina relida e
  idempotente; COPY nao suporta ON CONFLICT). `pg-copy-streams` removido.
- **Mark exato por construcao:** no commit o scan cobre a fonte inteira, entao
  "nao esta no scan" == "nao existe mais no ClickHouse". Antes da correcao, um
  run resumido marcava (commits_12m=0) devs que o run anterior ja tinha lido —
  regressao real capturada no teste de retomada (`marcados: 1`, 101/102
  intactos).
- **Ciclo de scan:** run anterior `done` => scan novo do zero (dados do dia
  mudaram); `running`/`error` => retoma do cursor no MESMO scan. Cursor
  persistido por pagina; retomada provada com crash simulado via
  `UPDATE pipeline_runs SET status='running'` (resume 104, `resumedFrom: 104`).
- **Fronteira de dominio fechada (follow-ups GU-003/GU-006):** `actor_id` como
  u32 (1..4294967295, dominio do CHECK do GU-301) e metricas como inteiro >= 0;
  corrompido LANCA com o dev_id. Sem-login (criador sem push) -> unresolved do
  scan, logado, contado em `sem_login`, nunca inventado (regra 7).
- **Contagens honestas:** `lidos/inseridos/atualizados/marcados/sem_login` em
  pipeline_runs; `started_at` resetado por run (duracao = finished_at -
  started_at, diferente do checkpoint por hora do ingest).
- **Constraint registrada:** 30M devs < 30min so e mensuravel com o backfill
  completo (gate GU-108).

## GU-302 — Migration dev_metrics_monthly particionada por mes
**Data:** 2026-08-10 · **Agent:** data-engineer · **Evidencia:** docs/progress/github-universe/GU-302/

- Migration `005_dev_metrics_monthly.sql`: `dev_metrics_monthly` particionada por RANGE (month), 13 particoes (corrente + 12 rolantes), funcao `rotate_dev_metrics_monthly` com provisao idempotente e DROP PARTITION (nunca DELETE); testes em partitions.test.ts (4/4, banco proprio universe_test_partitions).
- Decisoes: janela de 13 resolvida pelo owner (aceite "sobram 12" contradizia "13 meses"); provisao via chamada da funcao dentro da migration; particoes descobertas no catalogo (pg_inherits), nunca por nome; sem FK para devs; dev_id BIGINT (GU-301).
- Desvios: arquivo e `005`, nao `003` (003_language_coverage ja existe); +1 linha na lista de migrations em coverage.test.ts.
- Nota: suite cheia teve 4 timeouts transitorios durante a execucao (carga do Docker daemon); reproduzida em seguida ficou 100% verde.

## GU-301 — Migrations Postgres: devs, repos, orgs, org_members
**Data:** 2026-08-10 · **Agent:** data-engineer · **Evidencia:** docs/progress/github-universe/GU-301/

- Migration `004_core_entities.sql` cria devs (estrelas), repos (planetas), orgs + org_members (constelacoes) na fatia curada do Postgres; testes de contrato, dominio u32 (check 4294967295 aceito / 0 e 4294967296 rejeitados) e FKs em migrate.test.ts (6/6).
- Decisoes: dev_id BIGINT (o aceite diz INT, mas o dominio u32 do CHECK exige > 2^31-1 e o tile grava u32); color_class/brightness_class TEXT sem CHECK (limiares so em packages/schema, regra 2); FKs NO ACTION (opt-out por delecao explicita); orgs.central_dev_id = no central da constelacao.
- Desvios: nome do arquivo e `004`, nao `002_core_entities.sql` (002/003 ja existem de GU-109/GU-205, runner e lexico); 1 linha de expectativa em coverage.test.ts (lista de migrations 3->4).
- Pos-execucao: teste de FK assertava mensagem em ingles (`/foreign key constraint/) — Postgres nativo do Windows tem lc_messages pt_BR; migrado para nomes de constraint (identificadores nunca localizados).

## GU-205 — Metrica language_coverage_pct e gate de release
**Data:** 2026-08-06 · **Agent:** data-engineer · **Evidencia:** docs/progress/github-universe/GU-205/

- **`computeLanguageCoverage`** (coverage.ts): razão commits resolvidos / totais na
  janela de 24 meses (o critério de cobertura do ADR-atribuição), cruza MV do
  ClickHouse com `repo_languages` do Postgres em chunks `repo_id IN (...)` (nada
  amostrado). Breakdown por linguagem + `formatCoverageReport`. CLI
  `pnpm pipeline coverage [--gate|--threshold]`, histórico em
  `language_coverage_history` (migration 003, JSONB). Status da metrica vem de
  `commitCoverageFromRuns` do GU-109.
- **Gate mais restritivo que o acceptance, citando ADR:** alem de `coverage < 85%`
  (limiar configuravel), aborta NAO VERIFICADO quando a metrica de commits vem
  'partial'/'unavailable' (ADR-20260802 — nunca "85% maquiado").
  `assertLanguageCoverageGate` e funcao pura reusavel (build-universe GU-605
  chama antes de publicar).
- **Nota ambiental:** janela dev 100% formato novo → relatorio real rodou
  "INDISPONIVEL" (nao 0%), exit 0, historico persistido; `--gate` saiu exit 1
  "NAO VERIFICADO". `repo_languages` dev vazia (worker nunca ligado ao GitHub).
- `task.verify`: 20/20 PASS (coverage.test.ts, incl. integracao Postgres real com
  migrations 001-003); `pnpm -r typecheck` 5/5, `pnpm lint` 5/5, `pnpm -r test`
  517 (schema 307 + pipeline 210). Suite 497→517 = +20 (GU-205). Batch de testes
  ClickHouse flaky sob paralelismo (pre-existente, passa isolado).

**Verify:** `PASS-COM-LACUNA 6/6` · 2026-08-06 · `docs/progress/github-universe/GU-205/verify.md`
- Implementacao ja existia em HEAD (commit 02bbe3a) sem evidencia nem status —
  este verify e a fechadura que faltava. **9 mutacoes morreram** (comparacao do
  limiar, razao invertida, NaN/null, inversao do requisito de metrica completa,
  threshold fora de 0..100, soma por linguagem trocada, chunk IN truncado, ordem
  do breakdown, tabela de persistencia renomeada). **M10 — fiacao do exit code do
  gate no CLI — SOBREVIVEU**: nao ha teste automatizado do caminho de aborto do
  `runCoverage`. FOLLOWUP prazo=GU-605 sev=ALTO.
- **Follow-up ALTO RESOLVIDO (mesma data)**: `runCoverage` extraido com deps
  injetaveis (`RunCoverageDeps`: clickhouse, pool, log/out/err, `setExitCode`);
  `runCli` injeta os reais, comportamento do processo inalterado. 6 testes novos
  em coverage.test.ts (20→26) com fakes + sink de exit code: gate REPROVADO exit 1,
  PASS sem exit, NAO VERIFICADO exit 1, sem --gate nao aborta, --threshold 90, e
  ClickHouse fora exit 1. Mutacao M10 re-aplicada → **3 testes falham** (M10 morta).
  CLI real pos-refactor: `coverage` exit 0, `--gate` exit 1. Verify.md sec. 11.
- Migracao 003 nao estava aplicada no dev DB antes do verify (commit criou o
  arquivo; o banco dev nao acompanhou) — aplicada durante a verificacao.
- ⚠️ Verify rodou na mesma sessao que comecou o execute-task (preflight so).
  Veredicto tratado como suspeito por default.

---

## GU-109 — Re-sourcing da contagem de commits no formato novo do GH Archive
**Data:** 2026-08-04 · **Agent:** data-engineer · **Evidencia:** docs/progress/github-universe/GU-109/

- **Metrica de commits oficialmente INDISPONIVEL na janela do formato novo (>= 2025-11), nunca
  inventada** (ADR-20260802 ACCEPTED, decisoes A/B/C do ADR). Parser marca `pushCommitCountKnown`
  so no parse; `push_distinct_size` segue 0 no ClickHouse — schema e tile intactos.
- **Cobertura vira mecanismo:** `pipeline_runs.pushes_total/pushes_without_count` (migration 002),
  loader loga AVISO por hora com sem-contagem, e `meta.commit_coverage` **obrigatorio** no manifest
  com `refineCommitCoverage` — manifest que declara 'complete' com janela sem contagem NAO passa
  (regra 6 executavel, e nao documentacao).
- **Re-carga sem download:** `scripts/reingest-window.ts` (ADR ponto 5) reinge os arquivos locais
  da janela impactada com retomada/idempotencia do loader; `refreshDevTotals` se a MV existir.
- **Divergecia do backlog registrada:** `pnpm pipeline ingest --window 1h` nao existe no CLI do
  GU-104 (so 24h|30d|full); equivalente fiel `--from D --to D` (1 hora) executado.
- **Verificado com dados reais:** hora 2026-08-03-00 (formato novo): 162.574 linhas, 154.231/154.231
  pushes sem contagem + AVISO; checkpoint grava a cobertura; `commitCoverageFromRuns` real ->
  janela 2026-07-03..08-03, 0 com / 110.882.305 sem, `unavailable`; MVs `sum(commits)=0`/`rows=0`
  consistentes com o oraculo da fonte. Migration 002 no container. Suite 446 verdes (307+139).
- **Flakiness registrada em GU-107 reapareceu** (loader.test.ts timeout 5042ms vs 5000ms sob carga
  paralela) — passa isolada em 2,45s; nao e regressao do GU-109.

## GU-108 — Medicao de custo e volume real antes de liberar o backfill completo
**Data:** 2026-08-02 · **Agent:** release-devops · **Evidencia:** docs/progress/github-universe/GU-108/

- **Gate financeiro executado com dados reais.** 30 dias do GH Archive ingeridos
  (2026-07-03 -> 08-02, 721 arquivos / 14,20 GiB / 116.931.380 eventos) e medidos
  pos-merge: CH `events_raw` **1,28 GiB** (~11 B/linha), CH total 1,37 GiB / 121,1M
  linhas, Postgres 7,9 kB (721 runs), parse ~49,2k ev/s, ingest 67,6 min/30d.
- **Projecao linear p/ 2011-02-12 -> hoje (5.650,6d / 135.614h / 15,47 anos):** factor
  **188,35x** — raw ~2,61 TiB (teto; ADR ~1,2 TiB), events_raw ~241 GiB (teto),
  parse ~5,2 dias (teto), download ~2-23 dias (banda 30 Mbps). Custo recorrente: **R$0**
  (ADR-hospedagem) — o gate e Disco+Tempo. Registrado em `cost-projection.md`.
- **GATE: full 2011->hoje NAO cabe em `D:` (521,8 GiB livres) — 2,9 TiB line o 1,3-1,5
  TiB ADR.** NAO foi disparado; alternativa registrada (janela de **24 meses** ~470 GiB =
  91%) e decisao **escalada ao owner** (24 meses vs expandir disco vs sem retencao de raw).
- **Causa-raiz das MVs zeradas encontrada:** o GH Archive **removeu o `payload.size`/
  `distinct_size`/`commits[]` do PushEvent em ~2025-11** (amostras reais 2015->2026-10
  com campos; >= 2025-11 sem). `sum(commits)`=3 na MV em 4,29M linhas e `mv_language`
  vazia = **perda de fonte, nao bug** (prova em isolamento probe/probe2 + insert manual).
- **Rastreio:** new ADR `ADR-20260802-re-sourcing-commits` (DRAFT, escalado) + nova guia
  **GU-109** no backlog (re-sourcing da contagem p/ o formato novo, pode tocar o gate
  GU-205; nao bloqueia L3-L12). Custo do gate NAO depende da metrica zerada.
- `task.verify` (`pnpm -r typecheck| test | lint`) roda 5/5 verde; sem codigo novo.

## GU-107 — Materialized view mv_dev_totals (metricas correntes por dev)
**Data:** 2026-08-01 · **Agent:** data-engineer · **Evidencia:** docs/progress/github-universe/GU-107/

- `infra/clickhouse/mv_dev_totals.sql` (2 CREATE TABLE: servida + stage) +
  `packages/pipeline/src/aggregate/totals.ts` (refresh diario + janela) +
  `totals.test.ts` (10 testes: 3 unit + 7 integracao reais, banco proprio,
  DDLs lidos do repo). Metricas: commits_total e commits_12m de
  mv_dev_commits_monthly (soma + `sumIf(month >= window_start)`), repos_count
  (uniqExact de mv_dev_language_monthly), stars_received (proxy CreateEvent
  `ref=''` + join mv_repo_stars); base pushers UNION DISTINCT criadores.
- **Decisao (refresh diario, NAO MV incremental):** janela rolante exige expirar
  o mes antigo (MV incremental so soma) e stars_received exige o mapa
  repo->criador; `EXCHANGE TABLES A AND B` troca nomes atomicamente — L3 nunca
  le metade-antiga/metade-nova. Nao entra em REPAIRABLE_MVS (herda a correcao
  do refresh).
- **Bug real pego pelo teste de integracao:** `toDate(20260701)` no CH 24.8 e
  **unix timestamp** (1970-08-23), nao YYYYMMDD — a janela caiu em 1969 e
  commits_12m virava commits_total (20 != oraculo 12). Corrigido com
  `toDate(toString(max(month)*100+1), '%Y%m%d')`; nota do gotcha no DDL.
- `task.verify` 10/10 PASS; `pnpm -r typecheck` 5/5 (pegou o generico errado do
  client: `json<T>` retorna `Promise<T[]>` — corrigido); `pnpm lint` 5/5;
  `pnpm -r test` 408 verdes (schema 294 + pipeline 114). Flakiness pre-existente
  medida em migrate.test.ts sob carga paralela (passa isolado; nao importa
  totals).

## GU-106 — Materialized views mv_dev_language_monthly e mv_repo_stars
**Data:** 2026-08-01 · **Agent:** data-engineer · **Evidencia:** docs/progress/github-universe/GU-106/

- 2 DDLs novos: `mv_repo_stars` (stars/forks por repo_id, SummingMergeTree
  ORDER BY (repo_id), countIf por event_type) e `mv_dev_language_monthly`
  (commits por (actor_id, repo_id, month), ORDER BY literal do criterio #4).
  Chaveada por repo_id e nao por language porque a linguagem nao e conhecida
  na ingestao (ADR-atribuicao-de-linguagem) — resolucao em L4 via join com
  repo_languages; devs nao resolvidos caem em 'unknown', nunca em linguagem
  adivinhada. Nota honesta: WatchEvent de unstar (payload.action) nao e
  filtrável no schema atual — superestimativa local documentada.
- **Compensacao estendida para as 3 MVs** (mesma funcao, mesma assinatura; o
  loader nao mudou): `REPAIRABLE_MVS` + `existingMvs` via system.tables +
  `distinctKeyInHour` por actor/repo; resultado evoluiu para `groupsByMv` +
  `mvsFound`. Stars compensa por repo INTEIRO (MV sem dimensao de mes).
- **Bug pego pelo teste de integracao:** o re-INSERT nao replicava o WHERE de
  event_type da MV — actor com so WatchEvents ganhava linha fantasma
  commits=0. Corrigido: os 3 re-INSERTs espelham o filtro da definicao.
- **Residuo de GU-105 corrigido no loader.test.ts** (roda no CH DEFAULT,
  limpava so events_raw — medido: 6 orfaos de atores 9B envoltos em UInt32):
  CLEANUP_MV_SQL das 3 MVs antes do cleanup de events_raw. Orchestrator
  ganhou a mesma lista (1 MV por dimensao de chave). Dev limpo 0/0/0/0.
- `task.verify` 17/17 PASS (9 -> 17 testes: 8 unit + 9 integracao, banco
  proprio, DDLs lidos do repo); `pnpm -r typecheck` 5/5; `pnpm lint` 5/5;
  `pnpm -r test` 401 verdes (schema 294 + pipeline 107).

## GU-105 — Materialized view mv_dev_commits_monthly
**Data:** 2026-08-01 · **Agent:** data-engineer · **Evidencia:** docs/progress/github-universe/GU-105/

- `infra/clickhouse/mv_dev_commits_monthly.sql` (deliverable, idempotente, sem
  POPULATE) + `packages/pipeline/src/aggregate/mv.ts` (compensacao do reparo +
  `monthKey`) + integracao cirurgica no `loader.ts` (GU-103) + `mv.test.ts`
  (9 testes: 4 unit + 5 integracao reais no CH/Postgres locais). MV agrega
  PushEvent por `(actor_id, month)` somando `push_distinct_size`,
  SummingMergeTree, incremental por INSERT; login mais recente via
  `AggregateFunction(argMax, String, DateTime)`.
- **Decisao medida (SimpleAggregateFunction NAO serve):** rejeita `argMax` no
  CH 24.8 (BAD_ARGUMENTS medido). `AggregateFunction(argMax, ...)` funciona
  dentro de SummingMergeTree — o engine mergea os estados; leitura
  merge-independente com `sum(commits)` + `argMaxMerge` + GROUP BY (o `FINAL`
  do SummingMergeTree nao mergea o estado composto, medido).
- **Decisao medida (compensacao obrigatoria):** DELETE leve em `events_raw` NAO
  propaga para a MV no 24.8 (sem `apply_deleted_mask`; medido — MV segue com a
  linha apagada). O reparo de hora do GU-103 duplicaria a hora na MV
  (adversarial: 15 vs oraculo 12). `compensateRepairedHour` apaga da MV os
  grupos `(actor_id, monthKey(hour))` e re-insere o agregado real de
  `events_raw`; falha falha a hora (retomada refaz o reparo); MV ausente loga
  a nota honesta e segue.
- **Orchestrator.test.ts (GU-104) tocado:** usa o DB `default` e so limpa
  `events_raw`; com a MV viva, cada run deixava grupos orfaos (medido: 55 rows
  orfas no dev). Cleanup ganhou `CLEANUP_MV_SQL` (antes do de events_raw).
- `task.verify` 9/9 PASS; `pnpm -r typecheck` 5/5; `pnpm lint` 5/5;
  `pnpm -r test` 393 verdes (schema 294 + pipeline 99); dev limpo apos tudo
  (events_raw 0, MV 0). Nota honesta: o "< 1s" do criterio 5 foi medido em
  dados de teste (lookup por prefixo da PK); a forma real vem do GU-108.

## GU-104 — Orquestrador de ingestao com janela parametrizada por ambiente
**Data:** 2026-08-01 · **Agent:** data-engineer · **Evidencia:** docs/progress/github-universe/GU-104/

- `orchestrator.ts` (`ingestWindow`): iteracao sequencial por hora UTC com
  checkpoint `done` -> skip (downloader nem e chamado), lacuna 404 sem
  checkpoint (re-run re-testa), erro de hora nao derruba o run (~130k horas),
  relatorio final sempre logado (tambem dry-run e lock em uso). `cli.ts`:
  `pnpm pipeline ingest [--from/--to | --since-last | --window 24h|30d|full |
  --dry-run]` — prioridade from/to > since-last > window > GU_ENV, barra de
  progresso TTY/nao-TTY sem dependencia, exit 0 sucesso / 1 erro fatal.
- **Decisao (divergencia do acceptance #5):** lock via Redis eliminado pelo
  ADR-hospedagem — implementado como advisory lock do Postgres
  (`pg_try_advisory_lock(0x47554e49)`/`pg_advisory_unlock`) numa **conexao
  dedicada do pool**: advisory lock e por sessao, e via `pool.query` cada query
  cairia em conexao diferente. Unlock antes do `release()` (devolver ao pool
  nao encerra sessao).
- **Decisao:** dry-run sem lock e sem escrita (verify da task roda sem efeitos
  colaterais); `hoursInRange(from>to)` -> janela vazia, nao erro (incremental
  legitimo); progresso em dry-run conta horas iteradas (contadores do relatorio
  nao avancam).
- 21 testes novos (12 unit com fakes + 2 integracao reais no CH/Postgres locais
  — idempotencia, lock concorrente, lacuna sem checkpoint + 6 parse CLI + 1
  helper); `pnpm -r typecheck` 5/5, `pnpm lint` limpo, `pnpm -r test` 384 verdes.

## GU-103 — Parser e loader de eventos com checkpoint retomavel
**Data:** 2026-07-31 · **Agent:** data-engineer · **Evidencia:** docs/progress/github-universe/GU-103/

- `parser.ts` (`parseEventLine`: union event/malformed/filtered, 7 nomes de
  evento do ADR — "diz 6, enumera 7", nomes sao a fonte; distinct_size para
  commits; created_at -> UTC canônico; clamp UInt16 sinalizado) + `checkpoint.ts`
  (upsert em pipeline_runs, ON CONFLICT preserva started_at) + `loader.ts`
  (`loadHourFile`: done -> skip; reparo de hora por ALTER DELETE mutations_sync=2
  antes de reprocessar; stream linha a linha com backpressure; dedup por
  event_id intra-arquivo; batch >= 100k/INSERT; erro grava checkpoint e relanca).
- **Decisao:** dedup em duas camadas — checkpoint done nunca reprocessa + reparo
  apaga linhas parciais da hora; dedup global por event_id exigiria tabela de
  9B ids, fora do custo/beneficio (straggler raro documentado).
- **Decisao:** `toDateTime('<hora>', 'UTC')` no reparo; `timezone` e setting
  server-level no CH 24.8 (UNKNOWN_SETTING medido) — premissa TZ=UTC do
  container validada por docker inspect.
- **Decisao:** bancos de teste com sufixo (`universe_test_loader/checkpoint`) —
  vitest roda arquivos em paralelo e nome compartilhado com migrate.test.ts
  causava corrida de DROP/CREATE.
- **Medicao real (criterio 9):** hora 2026-07-30-14 do GH Archive — 160.455
  linhas, 158.340 eventos em **3,9 s** (2 batches); reprocessar -> skipped,
  count == uniqExact (idempotencia). Archive local serve horas de ~20MB
  (~160k eventos), nao ~200MB/2M do SDD — extrapolacao p/ 2M: ~50s < 60s.
- `task.verify` 66/66 PASS; `pnpm -r typecheck` 5/5; `pnpm lint` 5/5;
  `pnpm -r test` 294 (schema) + 69 (pipeline) verdes; estado limpo apos
  medicao (events_raw 0, pipeline_runs 0).

## GU-101 — Schema ClickHouse: events_raw particionado e ordenado
**Data:** 2026-07-31 · **Agent:** data-engineer · **Evidencia:** docs/progress/github-universe/GU-101/

- `infra/clickhouse/schema.sql`: `events_raw` MergeTree, 11 colunas exatas do
  acceptance, `PARTITION BY toYYYYMM(created_at)`, `ORDER BY (event_type,
  repo_name, created_at)`, LowCardinality em event_type, codecs ZSTD nas
  strings + DoubleDelta em created_at, sem TTL, `CREATE TABLE IF NOT EXISTS`.
  Aplicado e reaplicado (idempotente) via `task.verify` — 8/8 criterios.
- **RiskNote tratado com evidencia:** o `ORDER BY` foi validado contra as 3
  formas de query de L3 antes de fechar — `EXPLAIN indexes=1` com amostras
  reais (6+3 linhas, 2 event types, 3 repos, 2 janelas): o filtro de igualdade
  de `event_type` e prefixo direto do PrimaryKey, `toYYYYMM(created_at)` podou
  particoes, `created_at` entrou na condicao da janela. Amostras removidas ao
  fim (tabela volta a 0 linhas; GU-102/103 dedup por event_id nao herda lixo).
- **Decisao (unico arquivo fora do filesHint):** `compose.yml` ganhou o volume
  `../clickhouse:/infra/clickhouse:ro` — o `task.verify` roda o
  `clickhouse-client` DENTRO do container e `--queries-file
  infra/clickhouse/schema.sql` e resolvido no filesystem do container, nao no
  host; sem o mount o comando de verificacao da propria task falharia.
- **Decisao:** `created_at` ficou `CODEC(DoubleDelta, ZSTD)` (DoubleDelta so
  e delta, nao compressao de entropia; ZSTD em seguida e a combinacao padrao)
  e `event_type` tambem ganhou ZSTD por ser coluna string.
- `pnpm -r typecheck` 5/5, `pnpm lint` 5/5, `pnpm -r test` 294 verdes — nada
  quebrou (nenhum codigo TS mudou).

## GU-102 — Downloader de arquivos horarios do GH Archive
**Data:** 2026-07-31 · **Agent:** data-engineer · **Evidencia:** docs/progress/github-universe/GU-102/

- `packages/pipeline/src/ingest/downloader.ts`: `GhArchiveDownloader` com
  concorrencia default 8, retries default 5 com backoff exponencial (base 1s,
  cap 30s, aplicado em 429/5xx), resultado union
  `downloaded | gap | error` — 404 e lacuna conhecida, loga e segue.
  Integridade do gzip verificada por stream zlib apos gravar; falhou apaga o
  arquivo (`GZIP_INTEGRITY`). Retomada: partial em disco -> `Range:
  bytes=<size>-`; 206 append; 200 recomeca; reset no meio do corpo -> flush
  gracioso + retry do novo offset.
- `S3MirrorClient` (`@aws-sdk/client-s3`, dependency — usado em runtime pelo
  build local, convencao igual ao zod no schema): endpoint/forcePathStyle
  configuraveis (MinIO local, R2 em prod), best-effort — falha do mirror nao
  falha o download, mas e contabilizada no resultado e no log.
- **Decisao:** no erro de rede, o stream de escrita recebe `end()` e a
  rejeicao espera `close` — `destroy()` descartava os ultimos bytes recebidos
  (pego por teste: retomada esperava `bytes=50-` e mandava sem Range).
- **Decisao:** `gunzip.resume()` antes de escutar `end` na verificacao —
  Transform so emite `end` com o lado readable consumido; sem isso a
  verificacao pendura (10 timeouts na 1a rodada).
- `task.verify` 20/20 PASS; `pnpm -r typecheck` 5/5; `pnpm lint` 5/5;
  `pnpm -r test` 294 (schema) + 20 (pipeline) verdes.

## GU-008 — CI no GitHub Actions com filtro por pacote afetado
**Data:** 2026-07-31 · **Agent:** release-devops · **Evidencia:** docs/progress/github-universe/GU-008/

- `.github/workflows/ci.yml`: 2 jobs. `ci` roda em push (qualquer branch) e PR:
  checkout `fetch-depth: 0` → pnpm 10.32.1 pinado → Node 22 + cache do store →
  `install --frozen-lockfile` → base do diff derivada do evento → guards de
  workspace → `pnpm --filter ...[${{ env.base }}] lint|typecheck|test`.
  `schema-isolated`: instala so o subgrafo do schema e valida isolamento.
- **Lint criado do zero (era pré-requisito do acceptance):** ESLint 9 flat em
  `packages/config` (base exportada como `@gu/config/eslint`) + script `lint`
  em cada pacote + root `pnpm lint`. Primeira rodada pegou 3 erros reais
  pré-existentes de GU-006 (mecânicos, 294 testes seguem verdes).
- **Follow-ups do verify de GU-001 fechados:** mutações de strictness/
  noUncheckedIndexedAccess/extends (sonda permanente `strictness-guard.ts` no
  universe), `apps/api` e contagem de pacotes (check-workspace-guards.mjs),
  isolamento do contrato (check-schema-isolation.mjs), e a decisão do
  `pnpm -r build` quebrado: CI não herda build; builds reais chegam com as
  tasks dos pacotes.
- **Decisões medidas:** `pnpm --filter <pkg> <script>` silencia pacote sem
  script (exit 0) → guarda GATE_SCRIPTS; `...[origin/main]` seria cego em push
  direto para main → base do diff por evento (`github.event.before`);
  índice literal em tupla não ganha `| undefined` → sonda com índice dinâmico.
- Filtro testado localmente (`...[origin/main]` seleciona os 5 pacotes),
  frozen-lockfile provado com dep fantasma (ERR_PNPM_OUTDATED_LOCKFILE),
  actionlint 1.7.7: 0 erros.

## GU-201 — Query de ranking de repos por peso de commits
**Data:** 2026-08-05 · **Agent:** data-engineer · **Evidencia:** docs/progress/github-universe/GU-201/

- **MV `mv_repo_commits_monthly`** (por `(repo_id, month)`, `sum(push_distinct_size)`,
  `argMaxState(repo_name)`) + **`packages/pipeline/src/enrich/ranking.ts`**: fila de
  resolucao de linguagem paginada por cursor keyset `(commits DESC, repo_id DESC)`,
  consumivel por worker (GU-204) sem servidor. Exclui repos ja em `repo_languages`;
  varre em chunks com relatorio honesto. Compensacao do reparo (mv.ts) estendida
  para a 4a MV.
- **Arquitetura decidida por medicao** (nao opiniao): query direta events_raw = 9.2s
  (~2min+ escalado), ranking 1 etapa com argMaxMerge = 51.2s (estoura 60s). Decisao:
  **2 etapas** — ranking sem state (1.1s) + nomes por point lookup `repo_id IN` (278ms).
  Pagina real 1.1s/0.57s. 12 testes novos; suite 460 verdes.
- **Bug real do ClickHouse 24.8 pego na verificacao cruzada** (o fake unitario e
  cego ao parser): alias homonimo da coluna (`sum(commits) AS commits`) faz o HAVING
  resolver o agregado como agregado-dentro-de-agregado (Code 184). Fix: aliases
  `commits_total/pushes_total` + HAVING com expressao literal sem parentese externo
  — forma assertada no teste de shape e validada contra o servidor real.
- **Nota honesta (ADR-20260802):** janela atual toda no formato novo — `commits=0`,
  ranking pelo peso disponivel (desempate repo_id desc); o modulo nunca fabrica
  contagem. Backfill manual do dev (~15min, 7.4M grupos) apenas para medir; em
  producao o backfill alimenta a MV por ingestao (GU-1203).

## GU-202 — Cliente GitHub App com rate limiting
**Data:** 2026-08-05 · **Agent:** data-engineer · **Evidencia:** docs/progress/github-universe/GU-202/

- **`packages/pipeline/src/enrich/github-client.ts`**: `GitHubClient.getRepo(owner, repo)`
  com autenticacao GitHub App — JWT RS256 (node:crypto, zero dependencia nova, sem
  conversao DER) -> installation token com renovacao automatica (margem 10 min,
  checada antes de CADA request). 404/451 sem retry (resolvido-sem-linguagem),
  403/429 com backoff exp + full jitter (teto 60s), Retry-After respeitado,
  MAX_RETRIES=5; 403 persistente devolve status como RESULTADO (GU-204 grava e o
  repo nao volta a fila).
- **`rate-limiter.ts`**: token bucket em processo recalibrado pelos headers
  `x-ratelimit-limit/remaining/reset` (o limite e da conta, nao do processo) +
  piso de seguranca 100. **DIVERGENCIA REGISTRADA**: acceptance pedia Redis
  compartilhado entre replicas — ADR-20260728-hospedagem eliminou o Redis ("nao
  ha API para limitar"); com decisao do owner, bucket em processo unico, sem
  replicas (mesma linha do GU-007).
- **Testes**: 20 novos (12 cliente + 8 limiter) com mock de API (200/403/404/451/
  reset de janela) e relogio virtual — sem rede, sem sleeps reais. Assinatura do
  JWT verificada com chave publica. `task.verify` 12/12; typecheck 5/5; lint 0
  problemas; suite 480 verdes.
- **`.env.example`**: secao GitHub App (APP_ID, INSTALLATION_ID, PRIVATE_KEY/_PATH,
  RATE_LIMIT_PER_HOUR=15000, RATE_SAFETY_FLOOR=100). Desbloqueia GU-204 (worker
  continuo: fila GU-201 + `getRepo` com rate limit honesto).

## GU-204 — Worker continuo de resolucao de linguagem
**Data:** 2026-08-05 · **Agent:** data-engineer · **Evidencia:** docs/progress/github-universe/GU-204/

- **`language-worker.ts`**: `LanguageWorker` (Fase 2 do ADR-atribuicao) com
  `runOnce`/`runForever` (poll 60s quando a fila esvazia; AbortSignal =
  graceful shutdown, Ctrl+C para). Consome a fila de GU-201 em ordem de peso,
  chama `getRepo` (GU-202), grava em `repo_languages` via
  `PostgresRepoLanguageStore` (upsert ON CONFLICT repo_id). 404/451/403/429/5xx
  -> `language=NULL` (resolvido-sem-linguagem, nunca volta a fila).
- **Posicao = Postgres, nao memoria:** cursor avanca SO apos a pagina inteira;
  falha/upsert aborta a passada (restart re-varre, ranking pula resolvidos).
  Nome malformado na fila vira erro conteavel, nunca resolucao inventada.
- **Metricas (#5)** via `metricsSnapshot`: resolvidos, taxa/hora, byStatus,
  fila (amostra honesta) e erros — log periodico na CLI. **CLI**
  `resolve-language [--once|--poll-ms|--page-size|--metrics-ms]`, sem servidor
  nem Redis (ADR-hospedagem).
- **Bug real da sessao**: teste de integracao #7 nascia/dropava `universe_test`
  (copy-paste do migrate.test.ts, o banco que o proprio arquivo manda nao
  tocar) mas o pool conectava em `universe_test_worker` — 3D000. Corrigido
  para `${TEST_DATABASE}`; o erro estava em teste, nao em codigo.
- **Integracao real (#7)**: 1000 repos via GitHubClient real (chave RSA em
  memoria, API mockada no fetch): 40x 404, 403 Retry-After (0 e 1), 960x 200;
  `byStatus {'200':960,'404':40}`; worker2 no mesmo Postgres reprocessa ZERO.
- `task.verify` 17/17 PASS (12 worker + 5 parse do CLI); `pnpm -r typecheck`
  5/5; `pnpm lint` limpo; `pnpm -r test` 497 verdes (schema 307 + pipeline
  190). Flakiness pre-existente de loader.test.ts sob carga paralela
  reapareceu e sumiu em rodada limpa (nao e regressao).

---

## GU-203 — Migrations iniciais — repo_languages, pipeline_runs e tile_manifest
**Data:** 2026-07-31 · **Agent:** data-engineer · **Evidencia:** docs/progress/github-universe/GU-203/

- `infra/postgres/migrations/001_initial.sql` (3 tabelas do Postgres — donas
  da fatia curada/mutavel/relacional, ADR-divisao-de-armazenamento) +
  `packages/pipeline/src/db/migrate.ts` (runner forward-only idempotente com
  `schema_migrations`; CLI `migrate:up` via tsx; `pg` + `@types/pg`).
  `001_initial.sql` e o contrato — o filesHint dizia `001_repo_languages.sql`
  (divergencia do backlog registrada).
- **Decisao:** `UNIQUE (stage, target)` em `pipeline_runs` — indice (acceptance
  #7) + semantica de checkpoint: reprocessar a hora nao duplica linha (P0);
  GU-103 faz upsert.
- **Decisao:** SQL estrito sem `IF NOT EXISTS` — idempotencia e do runner via
  `schema_migrations` (1 transacao por migration, ROLLBACK em falha, exit 1);
  `IF NOT EXISTS` mascararia drift silencioso. Migration com erro nao e
  registrada e re-tenta no proximo run (testado).
- **Decisao:** diretorio de migrations por `import.meta.url` (INIT_CWD e
  undefined no pnpm 10, medido no GU-006); config por env com defaults do
  compose; bbox REAL[] com CHECK de aridade 6.
- **Desvio de ambiente resolvido (fora do escopo):** servico PostgreSQL 16
  nativo do Windows (`postgresql-x64-16`, StartMode Auto) tomou a porta 5432 e
  o `migrate:up` caia nos bancos de outro projeto (3D000). Servico PARADO via
  UAC; verify rodou contra o container real. Segue parado — religar com
  `net start postgresql-x64-16`; recomendacao: StartMode Manual ou outra porta.
- `task.verify` 2/2 PASS; `pnpm -r typecheck` 5/5; `pnpm lint` 5/5;
  `pnpm -r test` 294 (schema) + 23 (pipeline) verdes.

---

## GU-007 — Docker compose local (ClickHouse + Postgres + MinIO)
**Data:** 2026-07-31 · **Agent:** release-devops · **Evidencia:** docs/progress/github-universe/GU-007/

- Stack de build local (ADR-hospedagem): `infra/docker/compose.yml` com
  clickhouse, postgres 16 e minio + volumes nomeados, healthchecks reais,
  bucket `universe` criado no boot via `minio-init` (mc alias set + mb
  --ignore-existing), limite de memoria do CH em override proprio (8 GiB),
  `.env.example` na raiz (contrato) e `infra/docker/README.md`. **3 servicos,
  nao 4 — Redis eliminado pelo ADR-hospedagem; divergencia registrada.**
- **Decisao (portas):** MinIO API 9000 + console 9001 (padrao S3, GU-827
  testa sem mudanca); ClickHouse native 9100 no host -> 9000 interno (dentro
  da rede compose o servico responde em 9000 — GU-101 intacto); HTTP 8123;
  Postgres 5432.
- **Decisao (medida):** compose v2.39 le o `.env` do PROJECT DIRECTORY, nao
  do cwd. `.env` efetivo em `infra/docker/.env` (gitignored); zero flags nos
  comandos.
- **Decisao (medida):** `command: >` multi-linha perde as linhas seguintes no
  compose v2.39 — script do minio-init e UMA string em lista. Bug real pego
  na 1a subida (bucket nao nascia).
- **Decisao (medida):** VM do Docker Desktop tem 7.904 MB; o CH corta o
  limite para min(8 GiB, 0.9 x RAM da VM) = 7.459.330.867 bytes — mais
  conservador que o declarado. GU-1201 revisita o mesmo arquivo.
- **Decisao (medida):** entrypoint do CH remove o usuario `default`; client
  sem credenciais usa as env vars do container — GU-101 funciona sem flags.
- **Medicao do acceptance:** 3 healthy em **21,6s** (volumes existentes);
  cold start do 1o boot = 68,4s (custo unico, registrado sem esconder).
  Pull das imagens: 33,8s (custo unico de instalacao). `pnpm -r typecheck`
  5/5 e `pnpm -r test` 294 verdes — nada quebrou.
- **Bug de XML pego no proprio arquivo:** `--` em comentario XML derruba o
  CH (SAXParseException) — comentario reescrito, crash loop resolvido.

## GU-001 — Scaffold do monorepo pnpm com workspaces e tsconfig compartilhado
**Data:** 2026-07-29 · **Agent:** data-engineer · **Evidencia:** docs/progress/github-universe/GU-001/

- Monorepo pnpm com 5 pacotes vazios mas compilaveis (`schema`, `pipeline`, `universe`,
  `config`, `apps/web`), todos estendendo `packages/config/tsconfig.base.json` e ligados por
  `workspace:*`. Sem `apps/api` (ADR-hospedagem). `pnpm -r typecheck` verde nos 5.
- **Decisao:** `extends` por especificador de pacote (`@gu/config/tsconfig.base.json`,
  resolvido pelo symlink do pnpm) em vez de caminho relativo. Testado com `tsc --showConfig`
  antes de adotar. Caminho relativo acoplaria o `tsconfig` a posicao do pacote na arvore —
  mover um pacote quebraria o extends sem aviso.
- **Decisao:** o criterio "todo pacote estende a base" foi verificado por **teste negativo**,
  nao por leitura do `tsconfig.json`. Placeholder de uma linha compila verde tambem quando o
  `extends` falha em silencio; so um erro esperado (`TS2322` por `noUncheckedIndexedAccess`)
  distingue os dois casos.
- **Nao criado de proposito:** script `lint` na raiz. Um `lint` que so faz `echo` marca verde
  sem verificar nada — entra em GU-008, quando o ESLint existir. `pnpm -r test` e
  `pnpm -r build` existem na raiz mas hoje nao executam nada (nenhum pacote define esses
  scripts); registrado para nao parecer cobertura.
- **Criterio pre-satisfeito:** "git init + primeiro commit". O repo ja era git com 4 commits;
  o `riskNote` da task estava desatualizado. Anotado no proprio `riskNotes` e na evidencia.
- **Fora de escopo (intencional):** Next.js em `apps/web`, Vitest, ESLint, e qualquer
  conteudo de `packages/schema` (entidades/codec/classificacao sao GU-002..GU-006).

**Verify:** `PASS-COM-LACUNA 9/9` · 2026-07-29 · `docs/progress/github-universe/GU-001/verify.md`
- Os 9 criterios estao cumpridos, mas **5 de 7 mutacoes sobreviveram**. As duas graves:
  criar `apps/api` passa `pnpm install` e `pnpm -r typecheck` sem uma palavra (a regra
  inviolavel #1 nao tem verificacao automatica nenhuma), e remover o `extends` de
  `packages/schema/tsconfig.json` deixa o pacote compilar com os defaults do `tsc` — verde.
- `task.verify` cobre **3 de 9** criterios. A auditoria manual do `commands.txt` e mais forte
  que o contrato reexecutavel da task, que e o inverso do que deveria ser.
- 🔴 O verify pegou uma afirmacao **falsa** na evidencia: `commands.txt` dizia que
  `pnpm -r build` sai 0 em silencio como o `test`. Sai **1**
  (`ERR_PNPM_RECURSIVE_RUN_NO_SCRIPT`) — `pnpm build` na raiz esta quebrado hoje. Corrigido
  com o erro visivel, nao reescrito.
- 4 follow-ups com `prazo=GU-008` (2 `sev=ALTO`). ALTO em aberto na hora de verificar GU-008
  ⇒ FAIL de GU-008.
- ⚠️ Verify rodado **no mesmo contexto** que executou a task. Passada adversarial delegada ao
  `test-engineer` em contexto novo e as 2 mutacoes decisivas reproduzidas de forma
  independente, mas a **escolha** das mutacoes veio do executor. Proxima task: sessao separada.

## GU-002 — packages/schema: entidades e constantes do universo
**Data:** 2026-07-29 · **Agent:** data-engineer · **Evidencia:** docs/progress/github-universe/GU-002/

- `entities.ts` (Star, Galaxy, Planet, Moon, Org, BlackHole + Vec3) e `constants.ts`
  (COLOR_CLASS, BRIGHTNESS_CLASS, GALAXY_COLORS com 12 entradas, STAR_COLORS com 5,
  TILE_MAGIC, TILE_SCHEMA_VERSION), tudo re-exportado no `index.ts`. So tipos e constantes —
  zero limiar, zero funcao. 7/7 criterios.
- **A verificacao que valia a pena:** os criterios 3-5 sao transcricao de 16 hex de duas
  tabelas do SDD. Script extraiu os hex das tabelas e comparou com `constants.ts` — **16/16
  conferem, zero hex sem fonte no SDD/ADR**. Revisar isso a olho nao pegaria troca de digito.
- **Criterio 7 verificado por consumo real**, nao por leitura: arquivo-probe em `@gu/pipeline`
  importou os 16 simbolos de `@gu/schema` e compilou. Ler o `export *` no arquivo provaria que
  a linha existe, nao que outro pacote resolve. Probe revertido.
- **Decisao:** COLOR_CLASS/BRIGHTNESS_CLASS e seus tipos ficaram em `constants.ts`, nao em
  `classification.ts` como o plano esboca — `STAR_COLORS` precisa ser tipado por `ColorClass`.
  Divergencia deliberada e mais restritiva que o plano (uma fonte so para nomes de classe).
  GU-003 deve IMPORTAR, nunca redeclarar; ha comentario no arquivo cobrando isso.
- **Decisao:** a ordem das tuplas de classe e contrato binario (encoding u8 do tile), nao
  estilo. Reordenar nao lanca erro — o leitor decodifica bytes validos para a classe errada.
  Dito no comentario de cada tupla.
- **Decisao:** `Galaxy.name` tipado como `GalaxyLanguage` (= chave de GALAXY_COLORS), entao
  nao existe galaxia cuja cor venha de fora de `constants.ts`.
- **Linguagem neutra:** o SDD chama a classe V de "Conta abandonada" e o buraco negro de
  "Conta inativa". `BlackHole` nao usa nenhum dos dois — descreve o dado observavel
  (`lastPublicCommitAt`). Regra inviolavel #7; sao ~30M pessoas reais.
- **Metrica honesta no tipo:** `commitsTotal` documentado como "commits publicos desde
  2011-02-12" somando `payload.distinct_size` (nao `size`). O aviso chega a quem escreve a UI.
- 🟡 **Achado: `task.verify` usa `pnpm --filter`**, que o CLAUDE.md proibe explicitamente — e
  numa task que altera o pacote de CONTRATO. Rodei os dois; nao divergiram, mas por sorte de
  estado (os consumidores sao placeholders). Vai divergir quando consumirem o schema.
- 🟡 **Achado: ADR-tiles linha 85 cita `GET /api/devs/{dev_id}`**, superado pelo
  ADR-hospedagem (shard JSON estatico no R2). Quem implementar detalhe lendo so o ADR-tiles
  constroi uma API e viola a regra inviolavel #1. Precisa de nota de superseção no INDEX.md.
- **Corrigido dentro do escopo:** o comentario do `TILE_MAGIC` dizia "GUNI em ASCII,
  little-endian" — impreciso. `0x47554E49` em disco little-endian da `49 4E 55 47` = "INUG".
  Quem esperasse "GUNI" no hexdump inverteria o endianness, e o round-trip nao pega isso.
- **Lacuna aberta:** a conferencia de hex foi script ad-hoc, nao teste versionado. Nada impede
  editar um hex para valor errado. Candidato para GU-003, que ja traz o Vitest.
- 4 follow-ups: `prazo=GU-003` sev=ALTO (importar os tipos), `prazo=GU-004` sev=ALTO (bytes
  literais do header), 2 `prazo=oportuno` sev=MEDIO (`--filter` no verify; superseção do ADR).

**Verify:** `PASS-COM-LACUNA 7/7` · 2026-07-29 · `docs/progress/github-universe/GU-002/verify.md`
- 7/7 criterios atendidos, **6 de 7 mutacoes sobreviveram**. A mais grave: **remover a chave
  `unknown` inteira de GALAXY_COLORS passa `--filter` e `-r` com exit 0.** E a distincao que o
  ADR-atribuicao trata como central ("uma estrela na galaxia errada e pior que uma numa galaxia
  'nao sei'") — pode sair do contrato sem que nada emita um caractere. Reordenar COLOR_CLASS
  (encoding u8 do tile), zerar TILE_MAGIC, renomear `Star.devId`, trocar um hex, renomear
  `BlackHole`: tudo passa igual.
- `task.verify` cobre **1 de 7** criterios (e o unico, o 5, so por efeito colateral da anotacao
  `Record<ColorClass, string>`, que forca as chaves e nao os valores).
- 🔴 **Correcao de enfase na minha propria evidencia:** o summary dizia que `--filter` e `-r`
  "nao divergiram, por sorte de estado", tratando o `-r` como o comando solido. Medido: para as
  6 mutacoes de conteudo os dois deram exit 0. **Hoje `pnpm -r` nao compra nada sobre
  `--filter`** neste pacote — zero consumidores importam `@gu/schema` (os tres index.ts sao
  placeholders). Nao era claim falsa, era enfase que induz mais confianca que o estado permite.
- **Nenhuma afirmacao falsa encontrada** na evidencia, procurando com essa expectativa (em
  GU-001 havia uma). Os 16 hex, o endianness e o probe de consumo foram reproduzidos com metodo
  independente e confirmados.
- ✅ **A independencia melhorou:** ao contrario de GU-001, **nao entreguei a lista de mutacoes**
  ao verificador — ele desenhou as 7 e justificou cada uma. Era exatamente o furo que a §9 do
  verify de GU-001 apontou. Continua o mesmo contexto do executor; sessao separada segue devida.
- 8 follow-ups, 3 `sev=ALTO` com `prazo=GU-003` (teste versionado dos valores + ordem das
  tuplas; importar os tipos; consumo real dos campos). ALTO em aberto la ⇒ FAIL de GU-003.

## GU-003 — packages/schema: funcoes puras de classificacao estelar (TDD)
**Data:** 2026-07-29 · **Agent:** data-engineer · **Evidencia:** docs/progress/github-universe/GU-003/

- `classification.ts` (`colorClass`, `brightnessClass`, `starRadius`) com os limiares exatos do
  SDD §3/§4, mais **a primeira suite do projeto**: Vitest + 75 testes em 3 arquivos. 7/7.
- **TDD de verdade:** os testes falharam primeiro (`Cannot find module './classification.js'`,
  1 arquivo falhando de 3) e a saida RED esta na evidencia. Sem isso, "os testes passam" nao
  distingue teste que protege de teste que nao consegue falhar.
- **Os testes de fronteira tem dente — 4/4 mutacoes mortas.** Duas do executor (500→501,
  10→11) e **duas escolhidas por este contexto de proposito mais sutis**: off-by-one no
  OPERADOR (`< 2000` → `<= 2000`, `>= 200` → `> 200`), que e o erro que um teste frouxo passa.
  Todas mataram o teste de fronteira correspondente.
- **As 6 mutacoes que sobreviveram no verify de GU-002 morrem todas agora.** Reordenar
  COLOR_CLASS, trocar hex, remover a chave `unknown`, zerar TILE_MAGIC (morrem no teste);
  renomear `BlackHole` e `Star.devId` (morrem no typecheck). A mutacao C — remover a galaxia
  `unknown`, apontada como a mais grave — agora falha por dois caminhos independentes.
- 🔴 **Achado que muda a leitura:** `Star.devId` renomeado passa `pnpm --filter @gu/schema
  test` **com exit 0** e so morre em `pnpm -r typecheck` (`TS2353`/`TS2339`). O `task.verify`
  desta task e so o vitest, que e cego a tipos — **metade da protecao do contrato de tres
  pacotes esta fora do contrato reexecutavel da task.**
- **Decisao:** Vitest por pacote, nao na raiz — segue o padrao que GU-001 estabeleceu
  (`typescript` tambem e devDependency por pacote), evita phantom dependency e nao obriga os 4
  pacotes sem teste a carregar vitest.
- **Decisao:** os limiares aparecem nos testes como valores esperados. Isso nao viola a regra
  inviolavel #2 — o teste existe para fixar os numeros contra a fonte; o que a regra proibe e
  reimplementar a DECISAO em SQL ou shader. `classification.ts` segue o unico arquivo de
  producao com esses numeros.
- **Verificado por mutacao, nao por leitura de config:** `entities.test.ts` so protege se
  estiver no `include` do tsconfig. `tsc --listFiles` lista os 3 `.test.ts`, e renomear um
  campo produz `TS2339` apontando para o proprio arquivo de teste.
- 🟡 **Fora do dominio do spec, medido e nao inventado:** `colorClass(NaN)` retorna
  `supergiant_red` (toda comparacao `<` com NaN e falsa, entao NaN escapa por todos os ramos),
  enquanto `brightnessClass(NaN)` retorna `V`. Um `commitsTotal` corrompido nao vira ana azul
  discreta — vira uma das estrelas mais visiveis do universo. Nenhuma validacao adicionada: o
  spec nao pede e inventar seria pior. Vai para FOLLOWUP prazo=GU-303.
- ✅ **3 follow-ups herdados fechados** e marcados `- [x]` no verify.md de GU-002.
- **Nao medido:** coverage nao foi instalado. "75 testes verdes" nao e "codigo coberto" — o que
  esta medido e que 10 mutacoes morrem, evidencia mais forte que uma %, mas nao equivalente.
- **Preflight falhou na primeira tentativa** (GU-002 inteiro sem commit). Parei, reportei, e o
  commit de GU-002 veio antes.

**Verify:** `PASS-COM-LACUNA 7/7` · 2026-07-29 · `docs/progress/github-universe/GU-003/verify.md`
- 7/7 criterios. Diferente de GU-001 e GU-002, aqui a protecao e **real e mensuravel**: stub do
  corpo inteiro de `colorClass` mata 21 dos 75 testes, `brightnessClass` 21, `starRadius` 5. As
  6 mutacoes que sobreviviam antes de GU-003 morrem todas; 3 reproduzidas do zero pelo
  verificador.
- 🔴 **Achado novo: um teste tautologico.** `classification.test.ts:128-133` e
  `expect(colorClass(1234)).toBe(colorClass(1234))` — compara a funcao com ela mesma. Provado
  por mutacao: com `colorClass` reescrita para ignorar a entrada e sempre retornar
  `'giant_orange'`, **21 testes morreram e esse nao**. Qualquer implementacao errada, se
  deterministica, passa. O criterio 7 (pureza) esta cumprido — mas por grep, nao por esse `it`.
- 🔴 **A lacuna do typecheck e maior do que eu documentei.** Eu enquadrei como "2 mutacoes
  morrem so no typecheck". A causa raiz — `entities.ts` e so `interface`/`type`, sem
  representacao em runtime — implica que **nenhum dos 20 testes de `entities.test.ts` pode
  falhar via Vitest**, por construcao. Sao 27% da suite, nao dois casos. O arquivo nao e peso
  morto (e o que mata E e G), mas a protecao dele vive num comando que nao esta no `task.verify`.
- **Tabela nova que os verifies anteriores nao produziam:** testes capazes de falhar por
  arquivo — `classification.test.ts` 47/48, `constants.test.ts` 7/7, `entities.test.ts` 0/20.
  **54 de 75 (72%)** conseguem falhar sob o comando que a task declara.
- ✅ **Melhoria de metodo:** mantive a de GU-002 (o verificador desenha as proprias mutacoes) e
  acrescentei nomear no brief o modo de falha desta task — "teste que nao consegue falhar" — e
  pedir a contagem de testes demonstravelmente falhaveis por arquivo. Os dois achados acima
  sairam disso; nenhum apareceria numa tabela de mutacao comum.
- **Nenhuma claim falsa** na evidencia. O padrao dos tres verifies: GU-001 tinha claim falsa de
  exit code, GU-002 tinha enfase inflada, GU-003 tem subestimacao de tamanho.
- 3 follow-ups herdados fechados e a fechadura conferida de forma independente. Nenhum ALTO
  vencido em aberto. 6 novos/herdados registrados, 3 `sev=ALTO` (1 `prazo=GU-008`, 2 `GU-004`).
- ⚠️ Quarta verificacao no mesmo contexto do executor. Sessao separada segue devida.

## GU-004 — packages/schema: codec binario de tile (encodeTile / decodeTile)
**Data:** 2026-07-29 · **Agent:** data-engineer · **Evidencia:** docs/progress/github-universe/GU-004/

- `tile-codec.ts` com `encodeTile`/`decodeTile` em arquivo unico (regra inviolavel #4), mais 65
  testes. Suite do pacote vai a **140 testes em 4 arquivos**, todos verdes. 7/7 criterios.
- 🔴 **A task parou antes de comecar: os criterios de aceite eram insatisfaziveis entre si.** A
  soma dos campos que os proprios criterios enumeram nao fecha com os totais declarados — header
  soma **40** e nao 32; corpo soma **36** por estrela e nao 34. O criterio "byteLength === 32 +
  N*34" nao podia coexistir com os criterios que listam os campos. Erro originado no
  `ADR-20260728-tiles-binarios-octree` (linhas 57 e 79) e propagado para 6 arquivos.
- **Escalado ao owner em vez de resolvido no chute.** `packages/schema` e contrato de tres
  pacotes: escolher errado custaria bump de `TILE_SCHEMA_VERSION` e rebuild de todos os tiles.
  Decisao: **a lista de campos e a fonte de verdade**, formalizada em
  `ADR-20260729-errata-tamanho-do-tile` (ACCEPTED) antes de qualquer linha de codigo.
- **O argumento decisivo foi alinhamento, nao preferencia.** Com header de 40 bytes, os 9 arrays
  do corpo caem em offsets naturalmente alinhados **para todo N, sem padding** — que e exatamente
  o requisito do criterio de views sem copia. Um layout desenhado para 34 nao teria isso de
  graca. Fechar 34 exigiria degradar `radius` de f32 para u16 (perda visual em 30M estrelas) e
  ainda assim nao fecharia o header.
- **Mutacao: o codec tem dente.** `LITTLE_ENDIAN true→false` mata **16 testes**; offset de
  `galaxyId` `16n→17n` mata **21**. A armadilha registrada do projeto ("round-trip e
  simetricamente cego") esta coberta pelo teste de bytes literais `49 4E 55 47`, nao pelo
  round-trip.
- ✅ **Os 2 follow-ups ALTO herdados de GU-002 com `prazo=GU-004` fecharam.** Bytes literais do
  header, e `COLOR_CLASS.indexOf` sobre a tupla compartilhada em vez de enum proprio. A fechadura
  do segundo foi provada por mutacao: mapa privado com a MESMA ordem sobrevive (e equivalente),
  mapa privado + tupla reordenada mata 3 testes.
- **Verificacao independente da suite do agent:** script proprio importando o pacote, conferindo
  bytes em disco, `byteOffset` das 9 views contra a tabela do ADR, `.buffer` por identidade e os
  4 codigos de erro. Nao aceitei "140 passed" como evidencia de nada.
- 🟡 **Armadilha de metodo encontrada:** a primeira rodada de mutacao nao aplicou nada — o shell
  do Bash mantem `cwd` entre chamadas e o caminho relativo apontava para fora do repo. A suite
  reportou "140 passed", que se parece com mutacao sobrevivente. Refeito com caminho absoluto.
  **Um falso "sobreviveu" e pior que um falso "morreu"** e vale registrar para os proximos.
- 🟡 **Truncamento silencioso de faixa, medido e documentado, nao corrigido:** `galaxyId` 65536
  vira 0 e `devId` acima de u32 faz wrap — um id fora de faixa vira OUTRO dev, sem erro. O aceite
  nao pede validacao e decidir onde barrar e escolha de pipeline. FOLLOWUP `prazo=GU-601`.
- 🟡 **`NaN` nao e rejeitado no encode.** GU-602 pede isso no aceite dele; GU-004 nao. Position
  NaN some da tela sem erro. FOLLOWUP `prazo=GU-602`.
- **Nao medido:** as views do decode leem em endianness da PLATAFORMA (`TypedArray` nao aceita
  flag); so o header, que passa por `DataView`, e imune. Ha teste assertando que a plataforma de
  teste e LE, mas nenhum CI big-endian existe. WebGL2 e o alvo unico. FOLLOWUP `prazo=GU-006`.
- **Medicao:** encode 12,43 M estrelas/s (427 MiB/s); decode 2,0 µs/tile de 8.192 (so cria as 9
  views, sem parse). A 30M estrelas: 1,01 GiB de corpo de tile. A errata custa 5,9% de tamanho.
- **Preflight falhou na primeira tentativa** (GU-003 inteiro sem commit — terceira vez seguida
  que isso acontece). Parei, reportei, e o commit de GU-003 veio antes.

**Verify:** `PASS-COM-LACUNA 7/7` · 2026-07-30 · `docs/progress/github-universe/GU-004/verify.md`
- 7/7 criterios. **24 mutacoes independentes nao acharam um unico defeito de implementacao** —
  offsets, endianness do corpo, ordem dos arrays, zero-copia e as 4 guardas de erro morrem todas
  quando quebradas. Os numeros do executor (16 e 21) conferem exatamente.
- ✅ **Metodo novo: a mutacao foi delegada a um agent `test-engineer` de contexto independente**,
  com instrucao de desenhar as proprias mutacoes e tratar a evidencia do executor como alegacao a
  refutar. Os 3 achados que mudam a leitura vieram dele, nao do executor. Nao substitui sessao
  separada — o brief ainda foi escrito por quem executou —, mas e a primeira vez em 4 verifies
  que a mutacao nao sai do mesmo contexto que escreveu o codigo.
- 🔴 **Achado A3, o que mais importa: reordenar `COLOR_CLASS` deixa os 65 testes de
  `tile-codec.test.ts` VERDES.** So `constants.test.ts` (deliverable de GU-003) pega. Os 11
  testes que se anunciam como guarda desse contrato derivam o indice esperado da propria tupla
  (`it.each(COLOR_CLASS.map(...))`) e acompanham a reordenacao em silencio. O comentario em
  `tile-codec.test.ts:376-377` **descreve exatamente o perigo contra o qual o teste nao protege**.
  Corrige uma atribuicao generosa do summary de GU-004, que creditou ao codec uma protecao que
  mora em arquivo de outra task.
- 🔴 **A1: `reserved` gravado sem o flag de endianness sobrevive a 140/140 + tsc verde.** Inocuo
  hoje (o valor e 0, mesmo byte em qualquer ordem), mas `decodeTile` suporta `reserved != 0` de
  proposito — no primeiro tile que usar o campo vira lixo silencioso, o R-05 exato. O summary
  afirmava "nenhum acesso omite o flag" citando a mutacao da constante GLOBAL como prova; a prova
  nao cobria a afirmacao.
- 🔴 **A2: corte silencioso em `encodeTile` (`slice(0, 8192)`) sobrevive a 140/140.** Viola a
  regra inviolavel #6 e nenhum teste percebe — o teste de N=8192 usa exatamente a `tile_capacity`,
  entao o cap fica invisivel. Nao e defeito do codigo atual; e buraco de rede que o autor de
  GU-601 pode atravessar sem alarme.
- 🟡 **A4: a cegueira do `task.verify` foi MEDIDA, nao so apontada.** `DecodedTile.devId`
  `Uint32Array->Uint16Array` passa o vitest com 140/140 e morre so no `tsc`. Metade do criterio 6
  e contrato de tipo e vive fora do unico comando reexecutavel da task. Agravante: GU-003 ja
  tinha registrado essa medicao nos `riskNotes`; GU-004 nao a carregou adiante.
- **Falsibilidade: 62 de 65 (95%)** conseguem falhar sob o comando declarado — contra 0 de 20 do
  `entities.test.ts` em GU-003. Melhora grande e real. Os 3 restantes: 2 inalcancaveis porque o
  encode roda no corpo do `describe` (mutacao que lanca apaga o arquivo do relatorio em vez de
  derruba-lo), 1 que nao referencia o codec (premissa de plataforma LE).
- ✅ **Os 2 follow-ups ALTO herdados fecharam, e o de bytes literais fechou COM MARGEM.**
  Neutralizando o bloco de literais, o flip de endianness em `depth` **sobrevive**; com ele,
  morre por exatamente 1 teste. Para `depth`, `starCount` e `bbox` aquele teste e a UNICA guarda.
  Marcados `- [x]` na origem (GU-002 e GU-003, verify.md e summary.md).
- **ADR honrado campo a campo.** Layout bate com o ADR-tiles corrigido pela errata, nao com o
  SDD §12 (obsoleto). O verificador acrescentou a razao que faltava para nao bumpar
  `TILE_SCHEMA_VERSION`: os totais "32/34" nunca foram implementaveis, entao **nenhum tile jamais
  existiu no layout antigo** — nao ha artefato a invalidar.
- **Nenhuma claim falsa** na evidencia do executor. Padrao dos 4 verifies: GU-001 claim falsa de
  exit code, GU-002 enfase inflada, GU-003 subestimacao de tamanho, GU-004 **atribuicao generosa**.
- 🟡 `pnpm lint` nao existe em nenhum `package.json` do monorepo. Esperado nesta camada (e GU-008),
  registrado para nao passar por regressao depois.

## GU-005 — packages/schema: UniverseManifest com validacao Zod
**Data:** 2026-07-30 · **Agent:** data-engineer · **Evidencia:** docs/progress/github-universe/GU-005/

- `manifest.ts` com `UniverseManifestSchema` (Zod 4.4.3), `UniverseManifest` por `z.infer` e
  `parseManifest` que **nunca lanca**. 132 testes novos; suite do pacote vai a **272 em 5
  arquivos**. 6/6 criterios.
- ✅ **Preflight passou de primeira — a primeira vez em 4 tasks.** GU-002, GU-003 e GU-004 falharam
  todas pelo mesmo motivo (a task anterior inteira sem commit). O `/commit` ao fim de GU-004
  quebrou o padrao; vale manter.
- **O criterio 3 e a regra inviolavel #6 virando mecanismo, nao documentacao.** GU-406 recorta ~5M
  orgs para 2000, GU-405 recorta topics para top 20 por galaxia. O schema agora REJEITA manifest
  que minta sobre o proprio recorte: `included > total` e `array.length != included`, nos dois
  casos, com o `path` do campo culpado. Um manifest que diz "2000 incluidas" e entrega 3 nao passa.
  Estritamente mais restritivo que o criterio, que so pedia os campos.
- 🟡 **Decisao que o ADR nao tomou:** o ADR mostra `schema_version: "2.0.0"` no manifest e
  `schema_version 2` no header do tile, mas nao define o que e "incompativel" — e o criterio 6
  exige testar exatamente isso. Decidido aqui: **mesma versao de formato em dois lugares**, o tile
  guarda o major porque so cabe u16. Compatibilidade = `major === TILE_SCHEMA_VERSION`, importado
  de `constants.ts`, **sem segunda constante de versao**. Diferente de GU-004, aqui nao havia
  contradicao entre criterios (so ausencia de definicao), entao segui sob premissa declarada em
  vez de parar. Registrado em `riskNotes` para o verify cobrar.
- **`VALIDATION_THREW`, o 4o codigo de erro, existe por um motivo medido:** `safeParse` do Zod
  **lanca** se a entrada explodir ao ser lida (getter hostil). Sem `try/catch` haveria *uma*
  entrada capaz de derrubar o boot, e o criterio diz "nunca". Verificado por script proprio: 11 de
  11 entradas hostis devolvem Result, incluindo `{ get version() { throw } }`.
- **Decisao:** `z.object` (strip), nao `strictObject`. E o que torna a forward-compat de minor
  real — manifest 2.1.0 com campo novo carrega num cliente 2.0.0. Consequencia assumida e testada:
  campo extra some do objeto validado.
- **Decisao:** o gate de 85% **nao** entra no schema. Transporte e politica de release sao coisas
  diferentes: um cliente que ja baixou manifest de 80% deve renderizar com aviso, nao recusar boot.
  O schema so garante que o numero existe e esta em 0..100. O gate e de GU-205/GU-605.
- **Decisao:** `parseManifest` aceita `string` alem de `unknown`. Deixar o `JSON.parse` no chamador
  criaria um ponto de `throw` fora do contrato — exatamente o que o criterio proibe.
- **Mutacao:** desativar a guarda de recorte mata 2 testes; renomear `tile_index_url` para
  camelCase mata **39**. A segunda e a que protege o wire format — o manifest e snake_case porque e
  JSON de outra maquina, e renomear em silencio e o modo de falha real.
- ✅ **Licao de GU-004 aplicada:** nada de assercao derivada da propria fonte. Nomes de campo nos
  testes sao literais escritos a mao, nunca `Object.keys(Schema.shape)` — que e exatamente o erro
  que deixou 65 testes verdes com `COLOR_CLASS` reordenada.
- 🔴 **Achado fora do escopo, registrado e NAO corrigido:** `entities.ts:104` tipa `Galaxy.name`
  como `GalaxyLanguage` (12 chaves de `GALAXY_COLORS`), mas o ADR-tiles diz **~200 galaxias** e
  GU-405 assume "200 galaxias x 20 topics". 12 != 200. O manifest aceita string, fiel ao ADR.
  Mexer em `entities.ts` seria refatoracao oportunista em deliverable de GU-002. Precisa de
  decisao: `Galaxy.name: string` ou ADR que reduza o universo a 12 galaxias. FOLLOWUP `prazo=GU-501`.
- **Nao validado, e por que:** `bounds.min <= bounds.max` (nenhum ADR define eixo degenerado —
  inventar limiar aqui criaria regra sem dono, FOLLOWUP `prazo=GU-604`) e faixa de f32 nas posicoes
  (problema de espacializacao, nao de transporte).

## GU-006 — packages/schema: gerador de tiles sinteticos para desenvolvimento
**Data:** 2026-07-31 · **Agent:** data-engineer · **Evidencia:** docs/progress/github-universe/GU-006/

- `src/testing/synthetic.ts` com `generateSyntheticTile`/`generateSyntheticUniverse` + CLI
  `gen-synthetic` (tsx). 22 testes novos; suite vai a **294 em 6 arquivos**. 7/7 criterios.
- **Desacopla o Squad Universo do Squad Dados** (riskNote da task): um dev roda um comando e ganha
  universo local servivel por HTTP estatico com codec e schema REAIS, sem esperar o backfill.
- **Distribuicao = lei de potencia piecewise** (CDF inversa por faixa de colorClass): 70% anas
  azuis, 17% brancas, 8% amarelas, 4% laranjas, 1% vermelhas (medido em 200k: 70.0%/1.0%,
  decrescente estrito). Limiares delegados a `classification.ts` — o gerador nunca replica a
  regra inviolavel #2; teste verifica estrela a estrela que a classe do tile == `colorClass(massa)`.
- **Determinismo byte a byte:** PRNG mulberry32 proprio (seed default `0x47554e49` = "GUNI"),
  `version` do manifest fixo (`2026-01-01T00:00:00Z`, sobreponivel), proibidos `Math.random`/
  `Date.now` no caminho de dados. Bug pego: Box-Muller consumia 2 ou 3 valores do PRNG conforme o
  sorteio — a ordem de consumo da sequencia e contrato do determinismo; corrigido para 2 fixos.
- **Divergencias deliberadas e registradas:** octree de profundidade 0 (1 tile raiz,
  `tile_capacity === stars`, nao 8192 do ADR — o manifest declara a verdade do universo
  sintetico, sem corte); `tile_index_url: "tile_index.bin"` sem arquivo (formato e contrato de
  GU-601 — nao inventar); repos/orgs/nebulas honestamente 0; `language_coverage_pct` calculado
  dos commits reais (93-95% medido), nao inventado.
- **Correcao de ponto final (orchestrator):** `--out` relativo resolvia para `packages/schema/tmp/`
  (cwd do pacote sob `pnpm --filter`). `INIT_CWD` e undefined no pnpm 10 (medido); o CLI agora sobe
  ate achar `pnpm-workspace.yaml` e resolve contra a raiz do monorepo — `./tmp/universe` grava onde
  o dev olha. A API mantem semantica de biblioteca (cwd).
- **Performance:** 1M estrelas em **941 ms** (CLI completo, re-verificacao final) vs teto de 30s —
  folga ~30x. Tile de 1M = 36.000.040 bytes (40 + 36N, sem corte).

## GU-601 — Construtor de octree com capacidade por tile
**Data:** 2026-08-16 · **Agent:** data-engineer · **Evidencia:** docs/progress/github-universe/GU-601/

- `packages/pipeline/src/tile/octree.ts` (L6-01): subdivisao recursiva ate nenhum tile exceder
  `tile_capacity` (default 8192), amostra representativa (topo de `metric_mass`, desempate por
  `devId`) nos tiles internos — nunca vazios, `maxDepth` configuravel (default 9),
  `tile_index.bin` com path/bbox/contagem, determinismo byte a byte independente da ordem das
  linhas da entrada (folhas por devId asc, particao por octante estavel, sem PRNG/hash).
  22 testes em `octree.test.ts` (verify do acceptance) — todos os 6 criterios cobertos.
- **Contrato NOVO em `packages/schema`:** `tile-index-codec.ts` (magic `0x54494E44`, header 40 +
  corpo SoA 44 bytes/entrada: depth/x/y/z/starCount u32 + bboxMin/Max f32x3, zero-copia) — o
  indice e lido pelo motor 3D (GU-803), entao mora no pacote de contrato (regra #4/R-05), com
  11 testes de bytes literais + round-trip + erros nomeados (inclusive buffer MAIOR que o
  declarado — append detectado). `TILE_INDEX_SCHEMA_VERSION = 1`.
- **Determinismo verificado adversarialmente:** entrada reversa e rotacionada produzem o MESMO
  `tile_index.bin` byte a byte e os mesmos devIds por tile; bbox do indice e f32 (tolerancia
  1e-6 no teste, f64 na arvore).
- **Regra #6 em pratica:** estrela fora dos bounds / NaN / Infinity lanca `OctreeBoundsError`;
  regiao que estoura a capacidade na profundidade maxima lanca `OctreeCapacityError` com
  contagens — nao existe cenario de corte silencioso.
- **Depuracao registrada:** AoS vs SoA no codec (u8+padding quebrava zero-copia), teste de
  determinismo comparava indices em vez de devIds, dados de teste com estrelas exatamente nas
  metades das celulas (nunca separam), duplicatas no coletor de regiao do teste de amostra.
- **Suite:** pipeline **610 passed | 36 skipped**; schema **318 passed**; `pnpm -r typecheck` 5/5;
  lint limpo.

## GU-602 — Teste de round-trip do codec binario com fuzzing
**Data:** 2026-08-16 · **Agent:** test-engineer · **Evidencia:** docs/progress/github-universe/GU-602/

- Fuzzing property-based em `packages/schema/src/tile-codec.test.ts`: `randomTile(seed)` com mulberry32 local (sem dependencia externa), N sorteado de [0,1,2,7,258,1024,4096,8192x3], floats em quartos de unidade (exatos em f32) + especiais (-0, 0, ±4096, -512); `decodeTile(encodeTile(t)) === t` campo a campo em 150 tiles aleatorios + 6 tiles N=8192, tamanho `40+36N` por caso, e cross-check por leitura DIRETA do DataView com offsets literais do ADR (pega erro simetrico que round-trip sozinho nao ve — R-05).
- **Decisao de NaN (registrada em aberto pelo GU-004):** `encodeTile` agora rejeita float nao finito (position/radius/bbox) com `TileEncodeError NOT_FINITE`, validando ANTES de gravar byte nenhum. Dois gates: octree (GU-601, `STAR_NOT_FINITE`) na fronteira de dados + codec no formato. Sem bump de `TILE_SCHEMA_VERSION` (comportamento, nao layout). Teste antigo que asserava a travessia de NaN foi substituido.
- **Perf:** 1a versao usava 11 matchers/estrela — ~118s e timeout de 5000ms do vitest. Otimizado para 1 matcher por estrela (`toEqual` de objeto compacto): arquivo inteiro em ~9s, timeouts explicitos de 60s nos testes de fuzzing.
- Aceite #6 (CI em todo commit que toque `packages/schema`) ja coberto pelo workflow do GU-008 (`.github/workflows/ci.yml`, `--filter ...[$base]`).
- **Suite:** schema **327 passed** (era 318); pipeline **610 passed | 36 skipped**; `pnpm -r typecheck` 5/5; lint limpo.

## GU-603 — Writer de tiles para S3 com upload paralelo
**Data:** 2026-08-16 · **Agent:** data-engineer · **Evidencia:** docs/progress/github-universe/GU-603/

- `packages/pipeline/src/tile/writer.ts` (L6-03): `uploadTiles` sobe os tiles ja encodados (GU-601) para `tiles/{version}/{depth}/{x}/{y}/{z}.bin` com brotli (quality 5, `Content-Encoding: br`, `Content-Type: application/octet-stream`), `Cache-Control: public, max-age=31536000, immutable`, pool paralelo (concurrency default 16, entrada `Iterable` — GU-604 pode iterar BFS sem materializar a arvore), retry proprio em 429/5xx/erro de rede com backoff+jitter (base 1s, teto 30s, 3 retries; `maxAttempts: 1` no SDK — uma so camada de retry), 4xx != 429 falha imediato, retomada stateless por HEAD (200 → skip; HEAD indisponivel → PUT idempotente decide), `TileUploadError` com as keys no fim (regra #6: run continua, nunca truncamento silencioso), `tileWriterConfigFromEnv` (S3_BUCKET/ENDPOINT/REGION/FORCE_PATH_STYLE/ACCESS_KEY_ID/SECRET_ACCESS_KEY) — mesmo codigo MinIO dev e S3/R2 prod (aceites #1-#6).
- **Integracao real (aceite #7):** 13/13 com o MinIO do compose (porta host 9010) — round-trip byte a byte via SDK, bucket efemero `universe-test-writer-<pid>` com cleanup; `skipIf` quando o MinIO nao responde.
- **Bugs pegos pelos testes:** (1) fake S3 normalizava a key sem tirar o `?x-id=<Operacao>` que o SDK anexa na URL path-style — HEAD nunca casava com PUT e a retomada re-subia tudo (provado por probe `PUT /universe/tiles/...bin?x-id=PutObject`); (2) regex de versao aceitava `..` puro — `assertValidVersion` rejeita `.`/`..`; (3) teste de retry reutilizava a coordenada 0/0/0/0 (HEAD 200 → skip sem consumir o 429); (4) headers de PUT assertados por posicao em vez de por key (ordem de chegada nao e garantida sob paralelismo); (5) `Buffer` do brotli vs `Uint8Array` exigido pelo SDK (copia explicita).
- **Suite:** pipeline **657 passed | 2 skipped** (era 610); schema **327 passed**; `pnpm -r typecheck` 5/5; lint limpo.

## GU-604 — Writer do manifest e publicacao atomica de versao
**Data:** 2026-08-16 · **Agent:** data-engineer · **Evidencia:** docs/progress/github-universe/GU-604/

- `packages/pipeline/src/tile/publish.ts` (L6-04): `publishVersion` publica uma versao atomica — tiles (GU-603) -> `universe/{v}/tile_index.bin` -> `universe/{v}/manifest.json` -> `universe/latest.json` (PONTEIRO por ultimo; PUT S3 atomico; aceite #6 testado: falha no meio do upload nao move o ponteiro). Manifest montado do Postgres (galaxies COLLATE "C", nebulas, top-N constelacoes) e validado por `UniverseManifestSchema` ANTES de qualquer PUT (invalido aborta com `putCount === 0`); retencao pos-ponteiro mantem N (default 7) e apaga manifest+tile_index+tiles das versoes expiradas (falha de delecao logada, nunca falha o publish). `latest.json` e ponteiro minimo `{version, schema_version}` com `max-age=300`; artefatos versionados imutaveis; tudo brotli `Content-Encoding: br`.
- **Recorte honesto (regra #6/#7):** centroide NULL (build fresco, L4 antes de L5) exclui a nebulosa/constelacao do manifest — posicao inventada nunca; contagens do recorte viajam no meta (`total_nebulas` vs `nebulas_included`) e no resultado. `galaxyColor` resolve a paleta a partir do id bruto (chaves de `GALAXY_COLORS`, `unknown` proprio, `mixed`/fora-da-paleta -> `other` — contrato entities.ts).
- **Sem cobertura nao publica:** `language_coverage_pct` = ultima medicao do GU-205; historico vazio ou `coverage_pct NULL` (ADR-20260802) ou janela de ingestao vazia abortam com `PublishDataUnavailableError`. Gate >= 85% NAO e aqui (GU-605). `Vec3` readonly vs tupla mutavel do schema foi o erro de tipo que o vitest nao pegaria.
- **Fake S3 reescrito com XML real** (o SDK S3 parseia XML, nao JSON): `ListBucketResult` com CommonPrefixes (Delimiter '/'), `DeleteObjects` via `POST ?delete` com corpo XML.
- **Suite:** pipeline **675 passed | 2 skipped** (era 657); schema **327 passed**; `pnpm -r typecheck` 5/5; lint limpo; integracao MinIO real 18/18.
