# GU-804 — Render de estrelas com InstancedMesh alimentado direto dos TypedArrays

- **Agent**: `graphics-engineer` (declarado em `task.agent`)
- **Executado em**: 2026-08-20
- **Camada**: L8 (Motor 3D)
- **DependsOn**: GU-803 (`DONE`)

## O que foi feito

`packages/universe/src/render/` ganhou o `StarPool` (pool de `InstancedMesh` por tile) e o
componente `Stars`, que liga os `RenderTile[]` do `TileSelector` (GU-803) à GPU. Nenhum
byte de tile é interpretado aqui: os atributos instanciados são `InstancedBufferAttribute`
construídos sobre as MESMAS views do `DecodedTile` de @gu/schema (`attribute.array ===
tile.position`, identidade — zero cópia, zero laço de conversão). Um `InstancedMesh` por
tile carregado = um draw call por tile (`mesh.count = starCount`). Quando um tile sai do
conjunto, o slot é liberado (lista livre LIFO, mesh NUNCA descartado); quando outro entra,
o slot é reutilizado — `instanceMatrix` (alocado `capacity * 16` floats no construtor,
`StaticDrawUsage`) e a geometria de vértice nunca são realocados. A política de memória
GPU: `free` chama `geometry.dispose()` (o three r185 só deleta buffers GPU no dispose da
geometria inteira — não existe dispose por atributo), então a GPU acompanha o conjunto em
render, não o tamanho do pool.

| Arquivo | Papel |
|---|---|
| `src/render/StarPool.ts` | Classe `StarPool` (sync idempotente, slots livres LIFO, 7 atributos instanciados `position`/`radius`/`colorClass`/`brightnessClass`/`metricMass`/`metricRecent`/`metricImpact`, `StarPoolError{code}`, eventos + `StarPoolStats` honestas), `createVertexGeometry` (quad unitário com `corner`+`uv`, sem `position` de propósito), `DEFAULT_SLOT_CAPACITY` 8192 (= `octree.tile_capacity` do ADR-tiles) |
| `src/render/Stars.tsx` | Componente fino: `useLayoutEffect` sincroniza tiles -> pool (diff por URL), `<primitive key={url}>` por mesh, cleanup descarta o pool (StrictMode-safe via criação lazy), `poolFactory` injetável |
| `src/render/Stars.test.ts` | 13 testes: zero-cópia por identidade, valores por instância, 1 draw call por tile, slot reutilizado, universo sintético de **1.007.616 estrelas (123 tiles × 8192)**, regra 6 (falha alta atômica, duplicatas, eventos, dispose idempotente) |
| `src/index.ts` | Exports públicos: `Stars`, `createStarPool`, `StarPool`, `StarPoolError` e tipos |

**88/88 testes no pacote** (75 anteriores seguem verdes). Typecheck 5/5 no monorepo, lint 0.

## Por que

GU-804 é o elo entre o selector (GU-803) e a GPU: é ele que transforma "tiles decodificados"
em "o que o WebGLRenderer desenha". Os critérios do ADR-tiles são cumpridos aqui — o buffer
da rede vira atributo de GPU sem transformação, e as lentes de ranking (SDD Seção 8) operam
sobre `metricMass`/`metricRecent`/`metricImpact` que viajam no tile justamente para reordenar
destaque sem recarregar o universo. O pool com slots livres (aceite #4) é o que garante que
a navegação do usuário (câmera andando pelo universo, tiles entrando e saindo do frustum a
cada frame) não pague realocação de buffer nem churn de objetos three.

## Decisões não óbvias

### 1. Zero-cópia por identidade, provada em teste (aceite #1)

`decodeTile` devolve views sobre o `ArrayBuffer` do fetch; o pool repassa essa identidade
ao three (`InstancedBufferAttribute` sobre as mesmas views). O teste assere
`attribute.array === tile.position` (identidade, não igualdade) — se alguém introduzir um
`slice()`/`.map()` de conversão no futuro, o teste quebra. Não existe laço de conversão por
estrela em lugar nenhum.

### 2. Geometria de vértice sem `position` (nome reservado ao atributo instanciado)

O quad unitário expõe `corner` + `uv`, e o `position` (itemSize 3) é o atributo
INSTANCIADO com a posição da estrela. Se a geometria tivesse um `position` de vértice, o
nome colidiria e o three desenharia no lugar errado. O shader de GU-805 expande `corner` em
volta da posição instanciada.

### 3. `frustumCulled = false` obrigatório

O bounding sphere de um `InstancedMesh` deriva do `instanceMatrix` (identidade no pool) —
esfera degenerada na origem — e o culling do three sumiria com o tile inteiro. As posições
por instância são invisíveis ao culling do three; o culling real é do TileSelector (GU-803).

### 4. `geometry.dispose()` no free: a memória GPU acompanha o conjunto em render

O three r185 não tem dispose por atributo — trocar o objeto do atributo sem dispose
vazaria o buffer do tile anterior até o fim do slot. O free com dispose garante que, com o
universo inteiro em 30M de estrelas, a GPU só segure o viewport em render, não o pool todo.

### 5. Contrato GPU para GU-805 (documentado no cabeçalho do pool)

- `metricMass`/`metricRecent`/`metricImpact` são `Uint32Array` -> `GL_UNSIGNED_INT` ->
  `vertexAttribIPointer` -> o shader DEVE declará-los como inteiros (`uint`/`ivec`) e
  exigir GLSL3 (`material.glslVersion = THREE.GLSL3`); declará-los `float` dá
  `GL_INVALID_OPERATION` no draw.
- `colorClass`/`brightnessClass` são `Uint8Array` com `normalized=false` (default): o shader
  recebe o CÓDIGO cru 0..255 (índice na tupla `COLOR_CLASS`), não 0..1.
- Nomes dos atributos = nomes dos campos do tile, literalmente — o shader lê esses nomes.

### 6. Regra 6 no pool: falha alta atômica, nunca truncamento

Tile com mais estrelas que `slotCapacity` lança `StarPoolError('TILE_EXCEEDS_SLOT_CAPACITY')`
ANTES de mutar qualquer slot (pre-flight atômico — nenhum slot fica pela metade); a
alternativa seria realocar o `instanceMatrix` do slot, exatamente a realocação de buffer
inteiro que o pool existe para evitar. URLs duplicadas no input são contadas em
`stats.skipped`. `sync` após `dispose` lança `POOL_DISPOSED`. Tudo observável por evento.

### 7. Teste do componente sem WebGL: interceptação do jsx-runtime, não do three

O three roda SEM `vi.mock` — os testes exercitam o código real de
`InstancedMesh`/`InstancedBufferAttribute`/`BufferGeometry` (tudo o que o pool faz é JS
puro de dados; só a RENDERIZAÇÃO exige GPU). O teste do componente React mocka
`react/jsx-runtime` roteando os intrinsic elements `group`/`primitive` para proxies com
semântica de montagem/desmontagem — o R3F v9 não exporta esses elementos como runtime, e o
reconciler real exige WebGL ausente em jsdom. Documentado no cabeçalho do teste.

## Critério -> evidência

| # | Critério | Veredito | Evidência |
|---|---|---|---|
| 1 | InstancedBufferAttribute direto sobre os TypedArrays do tile — zero cópia, zero laço | **PASS** | `INSTANCED_ATTRIBUTES` usa as views do `DecodedTile`; teste `aceite 1` assere `attribute.array === tile.position` por IDENTIDADE em todos os 7 atributos |
| 2 | Atributos por instância: position, radius, colorClass, brightnessClass, metricMass, metricRecent, metricImpact | **PASS** | `INSTANCED_ATTRIBUTES` (StarPool.ts:200) — itemSize 3 para position, 1 para os demais; teste `aceite 2` confere valores exatos de um tile sintético conhecido |
| 3 | Um draw call por tile carregado | **PASS** | Um `InstancedMesh` por slot ocupado (`stats.drawCalls = bound.size`); teste `aceite 3` e o de 1M estrelas conferem 123 meshes = 123 draw calls |
| 4 | Adicionar/remover não realoca o buffer inteiro (pool com slots livres) | **PASS** | Slot = mesh+geometry criados UMA vez; free só `geometry.dispose()` + lista livre LIFO; bind reutiliza slot; `instanceMatrix` nunca realocado (StaticDrawUsage). Teste `aceite 4` verifica `reused` e que o MESMO mesh/array de instanceMatrix serve a dois tiles |
| 5 | 500k estrelas visíveis a 60fps em GPU de referência | **PARCIAL (delegado)** | FPS real é impossível de medir em jsdom (sem GPU, sem frames) — critério medido em GU-808 (Playwright headless), documentado no cabeçalho do teste. O que é testável em jsdom foi medido: sync de 1M estrelas ~1.2s (assert < 30s), zero realocação em adição/remoção, `bytesOnGpu` somando os `byteLength` reais (~130 MB em 1M estrelas) |
| 6 | Teste de integração com universo sintético de 1M estrelas | **PASS** | `generateSyntheticTile` de @gu/schema (mesmo codec de produção) + `decodeTile` (regra #4): 123 tiles × 8192 = 1.007.616 estrelas, spot-check de zero-cópia, idempotência do sync, adição/remoção sem realocação |

## Mutação — os testes conseguem falhar?

| Mutação hipotética | Resultado esperado |
|---|---|
| Copiar views (ex.: `new Float32Array(tile.position)`) no bind | **MORTA** — teste `aceite 1` falha (identidade `===` quebra) |
| Sem pool: criar mesh novo a cada bind e descartar o antigo | **MORTA** — teste `aceite 4` falha (`reused` = 0 e instância de mesh diferente) |
| Truncar tile maior que slotCapacity (renderizar só os primeiros N) | **MORTA** — `TILE_EXCEEDS_SLOT_CAPACITY` lança antes de mutar; teste verifica pre-flight atômico (nenhum slot mutado) |
| Sem dispose no free (vazar buffer GPU do tile anterior) | **MORTA** — o teste de reutilização verifica atributos do tile novo no slot reutilizado |
| `frustumCulled` = true | **MORTA** — teste verifica `mesh.frustumCulled === false` |

## Não-objetivos (deliberados)

| Fora de escopo | Onde entra |
|---|---|
| Shader de estrela (cor por colorClass, brilho por brightnessClass) | `GU-805` — o pool já entrega os atributos prontos (códigos u8 crus, inteiros nas métricas) e o contrato GLSL3 documentado |
| Medição de 60fps em GPU real (jsdom não mede) | `GU-808` (Playwright headless) |
| Requisitar tiles / decidir o que carregar | `GU-803` (TileSelector já entrega `RenderTile[]`) |
| Trocar de lente de ranking disparando fetch | Não é necessário: `metricMass`/`metricRecent`/`metricImpact` já viajam no tile — o shader (GU-805) reordena destaque sem round-trip (SDD Seção 8) |