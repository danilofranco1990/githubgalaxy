# GU-805 — Shaders de estrela com cor por classe e brilho por classe

- **Agent**: `graphics-engineer` (declarado em `task.agent`)
- **Executado em**: 2026-08-21
- **Camada**: L8 (Motor 3D)
- **DependsOn**: GU-804 (`DONE`)

## O que foi feito

O quinto bloco do motor 3D: os shaders de estrela em `packages/universe/src/shaders/`.
Na tarefa anterior (GU-804) o pool liga 7 `InstancedBufferAttribute` sobre os TypedArrays
do tile, com nomes literalmente iguais aos campos do `DecodedTile`. Esta task escreve o
GLSL que consome esse contrato — a primeira renderização de verdade das ~30M estrelas.

| Arquivo | Papel |
|---|---|
| `src/shaders/star-tables.ts` | Ponte @gu/schema -> GLSL: tabelas numericas GERADAS como strings GLSL de `STAR_COLORS` (cor) e `BRIGHTNESS_PARAMS` (SDD Secao 4). `hexToRgb01`, `clampClassCode`, `formatFloatGLSL`, `buildFragmentTablesGLSL`, `buildQuadScaleTableGLSL`. **Nenhum limiar de classificacao mora aqui** |
| `src/shaders/star.vert.ts` | `STAR_VERTEX_SHADER`: billboard em view space; o quad (do GU-804) cresce por `radius` e encolhe com a distancia (aceite #1); `uMinSize` piso p/ estrela de 0 commits; fase da pulsacao derivada das metricas u32 |
| `src/shaders/star.frag.ts` | `STAR_FRAGMENT_SHADER`: cor por `colorClass` via `STAR_COLOR_TABLE[k]` (aceite #2); emissao/halo/pulso/raios/matte por `brightnessClass` indexado por `c` DIFERENTE de `k` (aceite #3); corona `sin(uTime*freq+seed)` (aceite #4); `RAY_TABLE` so Ia (aceite #5); `MATTE_GRAY` + `MATTE_TABLE` so V (aceite #6) |
| `src/shaders/star-seed.ts` | Fase da pulsacao `[0,2π)` — `coronaSeed(devId)` (modelo) e `coronaSeedFromMetrics` (espelho GPU); o shader computa a fase das metricas da instancia, pois o contrato GU-804 nao carrega devId na GPU. Mix Wang + mascara de 24 bits (float tem mantissa de 24 bits) |
| `src/shaders/star-sim.ts` | Mirror 1:1 da matematica GLSL em TS puro (`evaluateStarFragment`, `evaluateVertexSize`, `smoothstep`) — a especificacao executavel que os testes validam, porque jsdom nao compila GLSL |
| 4 arquivos `.test.ts` | 82 testes nos shaders |

**82/82 testes nos shaders**, suite do pacote **170/170** (GU-801 a GU-804 seguem verdes),
`pnpm -r typecheck` 5/5, lint 0.

## Por que

GU-805 e onde o modelo de dados vira cor e brilho na tela. Os dois principios do SDD
(Seções 3 e 4) sao: cor vem exclusivamente de `colorClass` (massa historica) e brilho de
`brightnessClass` (12 meses) — eles sao **independentes**. A bug tragica seria um shader
que acopla os dois (ex: emissao dependendo da cor), quebra o modelo de dados e so aparece
como "universo feio" sem erro nenhum. As regras de independencia, pulsacao por instancia e
cinza da classe V sao portanto testadas explicitamente.

## Decisoes nao obvias

### 1. Tabelas geradas do TS, nunca escritas no GLSL (regra #2)

`buildFragmentTablesGLSL`/`buildQuadScaleTableGLSL` formatam `STAR_COLORS`/`BRIGHTNESS_PARAMS`
como constant arrays GLSL. Se alguem mudar um hex em @gu/schema, o shader muda junto — nao
ha segunda fonte de verdade que divirja em silencio. O teste `regra #2` garante por regex
que nenhum limiar do SDD (100, 500, 1000...) aparece como literal solto nos shaders.

### 2. `position` e INJETADO pelo three (nao redeclarado)

O three r185 prepende `#define attribute in` + os atributos `position`/`normal`/`uv` e os
uniforms/padrao do programa ao shader. Redeclarar qualquer um deles e erro de compilacao.
O shader declara so `corner` (quad) e os 6 atributos instanciados; `position` (a posicao
da estrela instanciada) e apenas USADO (`vec4(position, 1.0)`). Teste asserta que `position`
nao e declarado como `in`.

### 3. Seed da pulsacao das METRICAS (nao devId) na GPU

O contrato GPU do GU-804 liga 7 atributos e nao inclui `devId`. Adicionar um oitavo seria
mudanca de contrato fora do escopo desta task. O vertex computa a fase das unicas `uint`
por instancia (as tres metricas) com o mesmo mix de 32 bits. `coronaSeedFromMetrics` e o
espelho TS. Consequencia aceita/documentada: estrelas com a MESMA tupla de metricas pulsam
em fase — sao visualmente identicas, a correlacao residual nao e observavel; a sincronia
GLOBAL (que a regra proibe) nao acontece.

### 4. Aceite #7 (screenshot) e compilacao remetidos ao GU-808

jsdom nao compila GLSL e nao mede fps. A estrategia honesta: `star-sim.ts` mirror 1:1 +
assercao de string dos shaders (nomes de atributos/uniforms/tabelas e a forma das formulas)
+ teste por combinacao classe x brilho. A compilacao real (three via webpack WebGL) e o
screenshot (Playwright headless) sao do GU-808, ja apontado nas tasks anteriores.

### 5. `formatFloatGLSL` emite `'500.'` (nao `'500.0'`)

`value.toFixed(8).replace(/0+$/, '')` remove os zeros a direita incl. o `0` do `.0`:
inteiros viram `'N.'` (`500.`, `0.`, `1.`), fracionarios `'1.35'`/`'0.5'`. O `.` final e o
que impede o literal de ser `int` no contexto `float[]`. Corrigi os testes para o formato
real — nao mexi na funcao (o `.` final ja satisfaz o proposito).

### 6. Lint pre-existente corrigido

`star-tables.ts` importava `BRIGHTNESS_CLASS` mas so a usava em comentarios. Import limpo.
Nenhuma outra correcao fora do escopo.

## Criterio -> evidencia

| # | Criterio | Veredito | Evidencia |
|---|---|---|---|
| 1 | Vertex dimensiona o ponto por radius e distancia | **PASS** | `evaluateVertexSize` (aceite #1): cresce com radius (x10), encolhe com distancia (~1/d), `uSizeScale` linear, halo de Ia > halo de IV, piso `uMinSize` para radius 0 |
| 2 | Cor vem de colorClass via STAR_COLORS | **PASS** | `STAR_COLOR_RGB[i] = hexToRgb01(STAR_COLORS[COLOR_CLASS[i]])`; tabela de cores em `buildFragmentTablesGLSL` contem os vec3 parseados; hue de `giant_orange` conservada ao mudar brilho |
| 3 | Emissao por brightnessClass, independente da cor | **PASS** | teste `emissao por brilho, independe da cor`: MESMA radiance para cores diferentes no mesmo uv; `EMISSION_TABLE[c]` indexada por `c` (brilho) nunca por `k` (cor); radiance Ia > II > IV > V=0 |
| 4 | Corona pulsante por instancia, seed do devId | **PASS** | `star-seed.test`: `coronaSeed` deterministico, fase em [0,2π), decorrelacao (200 devIds -> >150 fases); pulso varia com seed; V nao pulsa (coronaGain=1); amplitude Ia em [1±0.35] |
| 5 | Classe Ia ganha raios via billboard | **PASS** | `RAY_TABLE` so 1.0 em Ia; `evaluateStarFragment` Ia tem `rays>0` em angulo fora do nucleo, classes nao-Ia `rays=0`; simetria de 4 picos (iguais a cada 90deg, vales em 45deg); somem antes da borda |
| 6 | Classe V cinza fosco sem emissao | **PASS** | `MATTE_GRAY=#6b7280`; V emite `color=MATTE_GRAY*nucleo` (nao a cor da classe), `radiance=0`, `emission=[0,0,0]` — nao alimenta o bloom do GU-806 |
| 7 | Screenshot cena com cada combinacao classe x brilho | **GU-808** | jsdom nao compila GLSL. Coberto aqui por simulacao + string; o visual real via Playwright fica no orcamento de performance |

## Mutacao — os testes conseguem falhar?

| Mutacao hipotetica | Resultado |
|---|---|
| Sen seed (todas pulsam em fase) | **MORTA** — `star-seed.test` (determinismo/decorrelacao) e `pulsacao por instancia` falham |
| Cor acoplada ao brilho (ex: emissao usa `k`) | **MORTA** — `emissao por brilho, independe da cor` + `cor e brilho usam indices DISTINTOS` falham |
| Classse V emissiva (MATTE qubrado) | **MORTA** — `classe V (aceite #6)` falha (radiance != 0 / cor != cinza) |
| Raios em classe != Ia | **MORTA** — `raios so na classe Ia` falha (rays > 0 em II) |
| Hex de cor errado em @gu/schema | **MORTA** — `STAR_COLOR_RGB[i]` fail (valor diferente) |
| Limiar de classificacao no shader | **MORTA** — `regra #2` (regex de limiar solto) |
| `position` redeclarado no vertex | **MORTA** — `declara os atributos...` (asserta que NAO declara `in vec3 position`) |

## Nao-objetivos (deliberados)

| Fora de escopo | Onde entra |
|---|---|
| Compilacao real do GLSL (three via WebGL) | `GU-808` (Playwright headless) |
| Screenshot de regressao visual por combinacao class x brilho | `GU-808` no mesmo orcamento de performance |
| Post-processing (bloom seletivo por brilho) | `GU-806` |
| LOD por distancia (faixas do SDD Secao 13) | `GU-807` |
| Medicao de fps/GPU a 5M estrelas | `GU-808` |
| Conectar os shaders ao `StarPool` (material do mesh) | segue em `GU-806`/`GU-807` (o pool aceita material injetado desde o GU-804) |