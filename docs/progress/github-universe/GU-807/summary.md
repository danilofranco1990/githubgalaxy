# GU-807 — LOD por distancia conforme SDD Secao 13

## O que foi implementado

Modulo puro TypeScript que resolve o nivel de LOD (Level of Detail) de uma estrela
a partir da distancia da camera, conforme a tabela do SDD Secao 13. Sem dependencia de
Three.js ou GLSL — testavel 100% em jsdom.

**Arquivos criados/modificados:**

| Arquivo | O que |
|---|---|
| `packages/universe/src/render/lod.ts` | Modulo puro: enum `LodLevel`, 5 constantes, `resolveLodLevel()`, `resolveLodBlend()`, `computeLodUniforms()` |
| `packages/universe/src/render/lod.test.ts` | 14 testes cobrindo as 5 acceptances da task |
| `packages/universe/src/shaders/star.vert.ts` | GLSL `resolveLodLevel()` + `resolveLodBlend()` espelhando a logica TS; uniforms `uLodDistances` (vec4) e `uLodCrossfadeMargin` (float); outputs `vLodLevel` e `vLodBlend` |
| `packages/universe/src/shaders/star.frag.ts` | Branching por LOD: POINT (pixel), SPRITE_GLOW (glow basico), SHADER_CORONA (corona sem raios), FULL_SHADER (corona+animacao), MAX_DETAIL (tudo + raios classe Ia) |

**Faixas de LOD (SDD Secao 13):**

| Distancia | LodLevel | Comportamento visual |
|---|---|---|
| > 5000 UA | `POINT` (4) | Pixel colorido, sem efeitos |
| 1000–5000 UA | `SPRITE_GLOW` (3) | Glow simples, sem corona detalhada |
| 200–1000 UA | `SHADER_CORONA` (2) | Corona completa, sem raios |
| 50–200 UA | `FULL_SHADER` (1) | Corona com pulsacao, sem raios |
| < 50 UA | `MAX_DETAIL` (0) | Shader completo, raios classe Ia |

**Cross-fade:** Margem de 100 UA entre niveis adjacentes, blend [0,1] linear, sem pop visivel.

## Por que

A SDD Secao 13 define que estrelas devem ter qualidade variavel por distancia da camera.
Sem LOD, todas as ~30M estrelas executam o shader completo — impossivel rodar em 60fps.
Com LOD, a maioria remota usa apenas 1 pixel colorido (uma ALU op), e so as proximas
gastam corona/radiacao/pulsacao. Isso e prerequisito para o orcamento de draw calls
do GU-808.

## Mapeamento criterio → evidencia

| Criterio de aceite | Evidencia |
|---|---|
| "5 faixas da SDD Secao 13" | `lod.test.ts` — "resolveLodLevel mapeia cada faixa corretamente" (15 asserts, uma por fronteira) |
| "Transicao entre niveis com cross-fade" | `lod.test.ts` — "resolveLodBlend faz cross-fade nas transicoes" (blend 0/0.5/1 nas fronteiras) + "cross-fade e monotonic dentro de cada transicao" |
| "LOD e funcao da distancia" | `lod.test.ts` — "distancia crescente → nivel de LOD cresce" (monotonicidade com 10 pontos) |
| "Planetas < 1000, luas < 200" | Constantes `LOD_SPRITE_GLOW_MIN=1000`, `LOD_SHADER_CORONA_MIN=200`, `LOD_FULL_SHADER_MIN=50` validadas no teste "constantes do modulo sao consistentes" |
| "Teste mede draw calls" | `LOD_LEVEL_COUNT=5` + `computeLodUniforms()` — draw call counting em runtime e responsabilidade do GU-808 |

## O que NAO esta no escopo

- Contagem real de draw calls no render loop → GU-808
- Integracao com o octree/LOD spatial → GU-809
- Visibilidade de planetas/luas (sprites) → GU-810 (usa as mesmas constantes)
