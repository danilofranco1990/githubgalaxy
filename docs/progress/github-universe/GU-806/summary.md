# GU-806 — Post-processing com bloom seletivo por classe de brilho

- **Agent**: `graphics-engineer` (declarado em `task.agent`)
- **Executado em**: 2026-08-21
- **Camada**: L8 (Motor 3D)
- **DependsOn**: GU-805 (`DONE`)

## O que foi feito

O sexto bloco do motor 3D: o post-processing com bloom seletivo, o primeiro efeito
pós-render sobre a cena do `@gu/universe`. Tem dois arquivos novos:

| Arquivo | Papel |
|---|---|
| `src/render/postfx-core.ts` | **Lógica pura** e testável em jsdom: `luminanceOf` (Rec.709), `resolveBloomThreshold()` (limiar **derivado** de `MATTE_GRAY_RGB` do GU-805), `resolveBloom(quality)` (qualidade degradável) e `resolvePostFX(quality, enabled)` (o que o componente passa aos elementos). |
| `src/render/PostFX.tsx` | Componente fino: monta `<EffectComposer>` + `<Bloom>` do `@react-three/postprocessing`, consumindo `resolvePostFX` via `useMemo`. |
| `src/render/postfx.test.ts` | 23 testes (verify oficial da task). |
| `src/index.ts`, `package.json`, `pnpm-lock.yaml` | Exports do `PostFX`/lógica + dependência `@react-three/postprocessing@3.0.5` instalada. |

**23/23 testes** no `postfx.test.ts`, suite do pacote **193/193** (GU-801..805 seguem
verdes), `pnpm -r typecheck` 5/5, lint 0.

## Por que

O SDD (Seção 9 e 14) pede bloom via `@react-three/postprocessing`. O aceite mais delicado é
o #2/#3: o bloom precisa ser **seletivo por classe de brilho**, não uniforme na cena. A
solução aproveita o design do GU-805: o shader de estrela já emite `radiance` por
`brightnessClass` (Ia=1.6 ... IV=0.25, V=0), e o `BloomEffect` do postprocessing usa um
`luminanceThreshold` — só pixels acima do limiar florescem. O resultado é seletivo **por
construção**, sem buffer de emissão separado nem seleção por objeto:

- classes emissivas florescem, com intensidade crescente por brilho (Ia mais que II/III);
- a classe V (emissão 0, cinza fosco `MATTE_GRAY`) fica **abaixo** do limiar e não contribui.

O limiar não é um número mágico: é derivado de `MATTE_GRAY_RGB` (a única cor da classe V) +
margem — respeitando a regra #2 (o corte vem dos parâmetros visuais do modelo, nunca
hardcoded no efeito).

## Decisões não óbvias

### 1. Bloom seletivo por `luminanceThreshold` derivado do modelo (não buffer separado)

Em vez de um mapa de seleção por objeto (SelectiveBloom) ou um buffer de emissão à parte, o
limiar de luminance do `BloomEffect` é derivado de `MATTE_GRAY_RGB`: `MATTE_LUMINANCE +
margem`. Como o shader do GU-805 já emite radiance por classe, a seletividade emerge dos
dados. Regra #2 garantida: o limiar é `f(MATTE_GRAY_RGB)`, e o teste prova o vínculo.

### 2. Teste do componente por função pura, não por montagem ReactDOM

jsdom não tem WebGL, logo o `EffectComposer`/`Bloom` reais não montam. A montagem via
`createRoot` + mock do módulo falhou de forma **persistente** ("Element type is invalid...
got undefined") mesmo com o módulo validado como resolvível (typeof em Node e no Vite). Em
vez de insistir na montagem, a config que o componente aplica foi movida para
`resolvePostFX(quality, enabled)` — função pura que devolve exatamente as props dos dois
elementos. O `PostFX.tsx` só consome isso. Os testes de componente validam `resolvePostFX`
sem montar nada: determinista, sem WebGL, sem fricção de jsdom.

### 3. TS1149 — colisão de case no Windows (`postfx.ts` vs `PostFX.tsx`)

Num filesystem case-insensitivo, `postfx.ts` e `PostFX.tsx` compartilham a base "postfx" e
o tsc reporta `TS1149: differs only in casing`. Corrigido renomeando a lógica para
`postfx-core.ts` (bases diferentes) e usando imports ESM com extensão `.js` explícita.

### 4. Custo real (< 4ms a 1080p, aceite #4) fica para GU-808

jsdom não mede ms de GPU. O orçamento de performance do post-processing (e as métricas de
fps/GPU, já apontadas nas tasks anteriores) é medido em `GU-808` (Playwright headless).
Aqui ficam as decisões de custo documentadas: `mipmapBlur` (bloom moderno, não
resolução-era), `multisampling: 4`, e a degradação por `resolutionScale` do
`EffectComposer`.

## Criterio -> evidencia

| # | Criterio | Veredito | Evidencia |
|---|---|---|---|
| 1 | Unreal Bloom via @react-three/postprocessing | **PASS** | `@react-three/postprocessing@3.0.5` instalado; `PostFX` monta `<EffectComposer>` + `<Bloom>` |
| 2 | Bloom seletivo, nao uniforme | **PASS** | seletividade por construção (luminanceThreshold + emissão por classe); teste `resolvePostFX` repassa threshold/intensity; teste `resolveBloom` mostra limiar derivado |
| 3 | Ia bloom intenso; V nao contribui | **PASS** | `MATTE_LUMINANCE` < `resolveBloomThreshold()` (V abaixo do limiar); emissão Ia=1.6 > limiar; `BRIGHTNESS_EMISSION[5]=0` |
| 4 | Custo medido e documentado (<4ms a 1080p) | **GU-808** | decisões de custo documentadas (mipmapBlur, multisampling 4, resolutionScale); medição real via Playwright no GU-808 |
| 5 | Qualidade degradavel (reduz resolucao, nao desliga) | **PASS** | `resolveBloom`: high=1.0, medium=0.75, low=0.5 (resolutionScale) + raio menor em low; teste `qualidade baixa reduz a resolucao` + `nao desliga` |

## Mutacao — os testes conseguem falhar?

| Mutacao hipotetica | Resultado |
|---|---|
| Limiar hardcoded (nao derivado de MATTE_GRAY) | **MORTA** — `limiar derivado do MATTE_GRAY` falha (`resolveBloomThreshold()` != luminance+margin) |
| Classe V emissiva no modelo | **MORTA** — `BRIGHTNESS_EMISSION[5]` != 0 falha |
| Threshold abaixo da luminance da classe V | **MORTA** — `classe V fica abaixo do limiar` falha (`V < threshold`) |
| Qualidade sem degradacao (low = high) | **MORTA** — `qualidade baixa reduz a resolucao` falha |
| Componente ignora enabled | **MORTA** — `enabled=false desliga o composer` falha |
| Componente ignora quality | **MORTA** — `a config muda com a prop quality` falha |

## Nao-objetivos (deliberados)

| Fora de escopo | Onde entra |
|---|---|
| Custo real do post-processing (fps/GPU a 5M estrelas) | `GU-808` (Playwright headless) |
| Conectar os shaders/material de estrela ao pool | `GU-806` nao toca no material; requer `GU-805`/`GU-807` (LOD) |
| Outros efeitos (SSAO, vignette, DOF) | fora do escopo do GU-806; SDD lista SSAO como futuro |
| LOD por distancia (faixas do SDD Sec 13) | `GU-807` |