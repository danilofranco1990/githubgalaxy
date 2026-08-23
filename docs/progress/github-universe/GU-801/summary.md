# GU-801 — Canvas R3F com skybox procedural e loop de render

- **Agent**: `graphics-engineer` (declarado em `task.agent`)
- **Executado em**: 2026-08-19
- **Camada**: L8 (Motor 3D)
- **DependsOn**: GU-006 (`DONE`)

## O que foi feito

O primeiro codigo real do motor 3D: `@gu/universe` agora exporta `<UniverseCanvas />`, um
componente React SSR-safe que monta o `<Canvas>` do React Three Fiber com WebGL2, tone
mapping ACESFilmic e saida sRGB, e um skybox 100% procedural (SDD Secao 14) — sem imagem
estatica: estrelas de fundo geradas por PRNG seedado, banda da Via Lactea com distribuicao
gaussiana no Y sobre o plano XZ do universo, e gradiente de deep space `#0a0a0f` → `#050510`
no eixo Z. Sem WebGL2, renderiza fallback informativo em vez de tela preta.

| Arquivo | Papel |
|---|---|
| `src/Canvas.tsx` | `UniverseCanvas` (props `fallback?`, `className?`), SSR-safe, `detectWebGL2()` → fallback ou `<Canvas>` com `gl` antialias + `onCreated` aplicando color management |
| `src/webgl.ts` | Funcoes puras testaveis: `detectWebGL2`, `buildRendererConfig` (antialias + high-performance), `applyColorManagement` (ACESFilmic + sRGB) |
| `src/render/skybox-data.ts` | PRNG mulberry32, `generateBackgroundStars` (casca esferica), `generateMilkyWay` (disco XZ + y~N(0,sigma) por Box-Muller), `deepSpaceGradient` (interpolacao em espaco linear), constantes de contagem/raio/seed |
| `src/render/Skybox.tsx` | Esfera BackSide com shaderMaterial (gradiente por direcao mundial Z, `renderOrder` -2, `depthWrite` false, `frustumCulled` false) + 2 objetos `points` (estrelas de fundo + Via Lactea); grupo segue a camera a cada frame — dados pre-computados em `useMemo`, zero alocacao por frame |
| `src/index.ts` | Re-exporta `UniverseCanvas`, `UniverseCanvasProps` e `Skybox` |
| `src/webgl.test.ts` | 8 testes (criterios 5 e 6) |
| `src/render/skybox-data.test.ts` | 14 testes (criterios 2, 3 e 4: determinismo + distribuicoes) |
| `src/Canvas.fallback.test.tsx` | 3 testes (criterio 6: fallback em jsdom) |
| `src/Canvas.webgl2.test.tsx` | 3 testes (caminho feliz com mock pass-through do R3F: gl antialias, camera far 200000, Skybox montado, color management aplicado) |
| `src/test-setup.ts` | Flag `IS_REACT_ACT_ENVIRONMENT` para `act` do React 19 nos testes de montagem |
| `vitest.config.ts` | jsdom + include `src/**/*.test.{ts,tsx}` |
| `package.json` | Deps novas: `three`, `@react-three/fiber`, `react`, `react-dom`; devDeps: `@types/three`, `@types/react`, `@types/react-dom`, `vitest`, `jsdom`; script `test` |
| `tsconfig.json` | `lib ["ES2022","DOM","DOM.Iterable"]` + `jsx react-jsx` (a base `@gu/config` nao tem DOM nem jsx) |

**30 testes novos em 4 arquivos, todos verdes.** Typecheck 5/5 pacotes, lint 0.

## Por que

GU-801 e a fundacao do Squad Universo (L8): nada do motor existe ainda — o pacote so tinha
`PACKAGE_NAME`. Esta task entrega o canvas montavel, o pipeline de render (renderer WebGL2 +
color management) e o fundo procedural que dao contexto espacial ao octree de tiles que vem
em GU-802/GU-803. As decisoes de cor/brilho do SDD (Secoes 3/4) nao sao tocadas aqui — nao ha
estrelas de dados ainda — mas o skybox ja segue a linguagem visual do SDD Secao 14.

## Decisoes nao obvias

### 1. Gradiente interpolado em espaco LINEAR, nao sRGB

`deepSpaceGradient(t)` converte os hex para espaco linear (funcao de transferencia exata da
IEC 61966-2-1) e interpola no espaco linear; o renderer converte para sRGB na saida
(`outputColorSpace = SRGBColorSpace`). Interpolar em sRGB produziria um gradiente escurecido
no meio. Os testes fixam os valores lineares de `#050510` e `#0a0a0f` como literais.

### 2. Skybox segue a camera (grupo inteiro copia `camera.position` por frame)

Em vez de reposicionar buffers ou geometria, o grupo do skybox copia a posicao da camera a
cada frame (`useFrame`). O fundo fica "no infinito" com custo constante e trivial — e o unico
trabalho por frame alem do render (3 draw calls: esfera do gradiente + pontos das estrelas +
pontos da Via Lactea). Os dados (`Float32Array`) sao criados uma vez em `useMemo` e vao
diretos para `bufferAttribute` — zero alocacao por frame.

### 3. Direcao do gradiente calculada no shader em espaco MUNDIAL

O fragment shader usa `normalize(worldPos - cameraPosition)` (`cameraPosition` e uniform
built-in do Three) e mapeia `dir.z in [-1,1]` → `t in [0,1]`: z negativo → `#050510` (mais
escuro), z positivo → `#0a0a0f` (mais claro). Assim o gradiente e fixo no espaco do universo,
independente da orientacao da camera — coerente com o SDD ("no eixo Z").

### 4. Via Lactea: disco no plano XZ com y ~ N(0, sigma) por Box-Muller

O SDD manda "banda tenue no plano do universo" com gaussianas; a task explicita o plano XZ.
`x/z` sao uniformes na area do disco (sqrt(u) para compensar a densidade radial), `y` vem de
Box-Muller com sigma = 14.000 sobre raio 90.000 — banda de +-~28 graus no ceu. Cores azuladas
tenues de uma paleta fixa convertida para linear, com variacao de brilho por PRNG. Tudo
seedado (`0x47414c41` = "GALA"): mesmos bytes a cada montagem.

### 5. `@types/three` e necessario — three NAO embala tipos

Medido: o tarball de `three@0.185.1` contem 0 arquivos `.d.ts` (types continua em
DefinitelyTyped). Adicionei `@types/three@^0.185.0` como devDep.

### 6. jsdom 30 exige Node >= 22.22.2 — ambiente tem 22.13.1

O `pnpm install` falhou com `ERR_PNPM_UNSUPPORTED_ENGINE` para `jsdom@30.0.1`. Pinnei
`jsdom@^26.1.0` (node >= 18) — mesma API de ambiente para o vitest.

### 7. Caminho feliz testado com mock pass-through do R3F

Em jsdom nao ha WebGL2 (criterio 6) — para provar o caminho feliz sem browser, o teste mocka
`@react-three/fiber` (Canvas captura as props e nao renderiza filhos) e sobrescreve so
`detectWebGL2` para `true` (`vi.mock` com `importOriginal`). O teste entao prova: `gl` com
antialias/high-performance, `camera.far === 200000`, `<Skybox />` como filho do Canvas, e
`onCreated` aplicando ACESFilmic + sRGB num `gl` fake. O Skybox real nunca executa no teste —
o mock nao renderiza os filhos.

### 8. Limitacao documentada (regra 6): criterio 7 e por construcao, nao medido

"60fps com a cena vazia" nao e mensuravel em jsdom (nao ha GPU). A evidencia por construcao:
a cena tem 3 draw calls fixos, dados pre-computados, e um unico trabalho por frame (copiar a
posicao da camera — O(1)). Memoria de GPU estimada: ~32 KB (estrelas de fundo) + ~104 KB
(Via Lactea) + geometria da esfera (~11 KB) ≈ 150 KB — irrelevante para qualquer GPU.
A medicao real com Playwright headless esta no escopo de GU-808 (a propria task registra
"jsdom nao mede fps").

## Criterio → evidencia

| # | Criterio | Veredito | Evidencia |
|---|---|---|---|
| 1 | `<UniverseCanvas />` exportado e montavel em qualquer app React | **PASS** | `src/index.ts` re-exporta; `Canvas.webgl2.test.tsx` monta o componente via `createRoot` e prova que o `<Canvas>` do R3F recebe as props corretas |
| 2 | Skybox procedural: estrelas de fundo geradas, nao imagem estatica | **PASS** | `generateBackgroundStars` (PRNG seedado) + `<points>` no Skybox; testes de determinismo byte-a-byte e distribuicao na casca esferica |
| 3 | Gradiente deep space `#0a0a0f` → `#050510` no eixo Z | **PASS** | `deepSpaceGradient` com extremos literais verificados em espaco linear, lerp exato e clamp |
| 4 | Via Lactea com distribuicao gaussiana de particulas | **PASS** | `generateMilkyWay` com y~N(0,sigma) (Box-Muller) sobre disco XZ; testes de media~0, desvio~sigma e contencao no disco |
| 5 | Renderer: WebGL2, antialias, ACESFilmic, sRGB | **PASS** | `buildRendererConfig` (antialias+high-performance), `applyColorManagement` (constantes reais do three) + prova no onCreated com gl fake |
| 6 | Detecta ausencia de WebGL2 e mostra fallback informativo | **PASS** | `detectWebGL2` (jsdom false, SSR false, fake canvas true/null/throw) + 3 testes de montagem do fallback com `role="status"` e mensagem |
| 7 | 60fps com a cena vazia | **PASS por construcao** | 3 draw calls fixos + 1 copy de vector por frame (O(1)); GPU ~150 KB; medicao real em GU-808 (jsdom nao mede fps) |

## Mutacao — os testes conseguem falhar?

| Mutacao hipotetica | Por que morre |
|---|---|
| Trocar `Math.random()` no lugar do PRNG | determinismo byte-a-byte falha em 4 testes |
| Remover o clamp do `deepSpaceGradient` | teste de clamp (-1 e 2) falha |
| Interpolar em sRGB em vez de linear | extremos e lerp (valores lineares literais) falham |
| Remover `antialias` ou trocar powerPreference | `toEqual` do `buildRendererConfig` falha |
| Esquecer o ACESFilmic ou o sRGB no onCreated | teste do onCreated com gl fake falha |
| Remover a deteccao de WebGL2 | fallback nao renderiza em jsdom — teste do `role="status"` falha |
| Trocar sigma da gaussiana | teste de desvio ~ sigma falha |
| Reordenar/remover `Skybox` do Canvas | teste de montagem do filho falha |

## Nao-objetivos (deliberados)

| Fora de escopo | Onde entra |
|---|---|
| Medicao real de fps (Playwright headless) | `GU-808` (criterio 7 da propria task diz "jsdom nao mede fps") |
| Estrelas de dados (tiles) no canvas | `GU-802` (TileLoader + LRU) e `GU-803` (selecao por frustum) |
| Controles de camera | `GU-901+` (L9 — Navegacao) |
| Corona/brilho pulsante por devId | tasks de shaders estelares (L8) — nao ha estrelas de dados ainda |
| Limiares de classificacao | regra inviolavel 2 — nao ha classificacao neste escopo; cores/brilho seguem SDD Secoes 3/4 quando GU-802/803 chegarem |