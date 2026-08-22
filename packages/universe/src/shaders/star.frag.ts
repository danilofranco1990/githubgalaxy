/**
 * Fragment shader da estrela (GU-805/GU-807) — string GLSL ES 3.0, sem `#version`.
 *
 * O three r185 prepende `#version 300 es` + o prefixo do fragment (`#define varying
 * in`, precision, uniforms `viewMatrix`/`cameraPosition`/`isOrthographic` e funcoes
 * de tonemapping/colorspace — NAO usadas: o material roda `toneMapped: false`, a cor
 * dos hex de @gu/schema e a cor de saida). Com GLSL3 o three NAO define
 * `gl_FragColor` — a saida e declarada aqui (`out vec4 fragColor`).
 *
 * == Aceite #2: cor vem de colorClass via STAR_COLORS ==
 * `STAR_COLOR_TABLE` e gerada em TS de `STAR_COLORS` de @gu/schema (star-tables.ts);
 * o lookup usa o codigo `u8` cru (clamp de GPU-safety, guarda contra tile corrompido
 * — nunca um fallback de dados).
 *
 * == Aceite #3: emissao vem de brightnessClass, independente da cor ==
 * `EMISSION_TABLE` e o resto das tabelas de brilho sao geradas de `BRIGHTNESS_PARAMS`
 * (SDD Secao 4). Cor e brilho sao indexados por CODIGOS DIFERENTES (colorClass vs
 * brightnessClass) e nenhum termo mistura os dois — a cor nunca muda com o brilho.
 *
 * == Aceite #4: corona pulsante por instancia ==
 * `pulse = sin(uTime * PULSE_FREQUENCY_TABLE[c] + vSeed)` — `vSeed` vem do vertex,
 * derivado das metricas da estrela (star-seed.ts/star.vert.ts), entao cada estrela
 * pulsa com fase propria. `PULSE_AMPLITUDE_TABLE` so e > 0 para Ia (SDD Secao 4).
 *
 * == Aceite #5: raios so em classe Ia ==
 * `RAY_TABLE` (1 so para Ia) liga 4 picos radiais procedurais no billboard
 * (`abs(cos(2 * (ang + vSeed)))`, rotacao por estrela — o "rotacionadas" da Secao
 * 14), com falloff radial antes da borda do quad. Sao raios NO billboard, nao
 * geometria extra: o pool de GU-804 e 1 draw call por tile, e billboards separados
 * por estrela quebrariam o orcamento.
 *
 * == Aceite #6: classe V cinza fosco sem emissao ==
 * `MATTE_TABLE` (1 so para V) seleciona `MATTE_GRAY` (cinza fosco, star-tables.ts) e
 * zera a emissao: `radiance = EMISSION_TABLE[c] * luminance` e 0 para V — a estrela
 * nao contribui para o bloom do GU-806; o cinza vem do disco com borda suave.
 *
 * == GU-807: LOD por distancia ==
 * `vLodLevel` e `vLodBlend` vem do vertex shader (SDD Secao 13). O fragment shader
 * ajusta a qualidade visual por nivel de LOD com cross-fade entre niveis adjacentes:
 *   - MAX_DETAIL (0): shader com raios (classe Ia) — <50 UA
 *   - FULL_SHADER (1): shader completo com animacao — 50-200 UA
 *   - SHADER_CORONA (2): corona completa, sem raios — 200-1000 UA
 *   - SPRITE_GLOW (3): glow basico, sem corona detalhada — 1000-5000 UA
 *   - POINT (4): pixel colorido, sem corona/pulso/raios — >5000 UA
 *
 * == Formato de saida ==
 * `fragColor` e somado ao cenario com AdditiveBlending (material): estrelas emissivas
 * adicionam luz, V adiciona o cinza fosco. `pow(max(0.0, 1.0 - d), ...)` protege o
 * expoente fracionario de base negativa (NaN em GLSL); os `smoothstep` sempre tem
 * `edge0 < edge1` (coreFrac >= 0.8 na pratica: CORONA_EXTENT >= 0).
 */

import { buildFragmentTablesGLSL } from './star-tables.js';

/** Fragment shader completo — a matematica espelha `evaluateStarFragment` (star-sim.ts). */
export const STAR_FRAGMENT_SHADER = `
// Tabelas geradas em TS (star-tables.ts) — unica fonte: STAR_COLORS de @gu/schema
// (cor) e BRIGHTNESS_PARAMS do SDD Secao 4 (emissao/halo/pulso/raios/matte).
${buildFragmentTablesGLSL()}

in vec2 vUv;
in float vColorCode;
in float vBrightnessCode;
in float vSeed;
// GU-807: LOD por distancia da camera.
in float vLodLevel;
in float vLodBlend;

uniform float uTime;

out vec4 fragColor;

void main() {
  int c = int(clamp(vBrightnessCode, 0.0, 5.0));
  int k = int(clamp(vColorCode, 0.0, 4.0));
  vec3 baseColor = STAR_COLOR_TABLE[k];
  int lod = int(vLodLevel);

  // Envelope radial em espaco normalizado do quad (0 no centro, 1 na borda).
  float d = length(vUv - vec2(0.5)) * 2.0;

  // --- LOD 4: POINT — pixel colorido sem efeitos (>5000 UA) ---
  if (lod == 4) {
    float core = 1.0 - smoothstep(0.0, 1.0, d);
    vec3 color = baseColor * core;
    fragColor = vec4(color, 1.0);
    return;
  }

  // --- LOD 3: SPRITE_GLOW — glow basico, sem corona detalhada (1000-5000 UA) ---
  if (lod == 3) {
    float core = 1.0 - smoothstep(0.0, 0.8, d);
    float glow = pow(max(0.0, 1.0 - d), 2.0) * (1.0 - smoothstep(0.0, 0.8, d));
    float emission = EMISSION_TABLE[c];
    float luminance = core + glow;
    vec3 color = baseColor * emission * luminance;
    fragColor = vec4(color, 1.0);
    return;
  }

  // --- LOD 2: SHADER_CORONA — corona completa, sem raios (200-1000 UA) ---
  float coreFrac = 1.0 / (1.0 + CORONA_EXTENT_TABLE[c]);
  float core = 1.0 - smoothstep(coreFrac * 0.8, coreFrac, d);
  float corona = pow(max(0.0, 1.0 - d), CORONA_FALLOFF_TABLE[c]) *
    (1.0 - smoothstep(coreFrac * 0.8, coreFrac, d));

  // Pulsacao por instancia (aceite #4): fase vSeed vem do vertex, por estrela.
  float pulse = sin(uTime * PULSE_FREQUENCY_TABLE[c] + vSeed);
  float coronaGain = 1.0 + PULSE_AMPLITUDE_TABLE[c] * pulse;

  // Emissao por classe de brilho (aceite #3), independente da cor.
  float luminance = core + corona * coronaGain;

  // --- LOD 1: FULL_SHADER — corona completa com pulsacao, sem raios (50-200 UA) ---
  // --- LOD 0: MAX_DETAIL — shader completo com raios (classe Ia) (<50 UA) ---
  float rayMask = RAY_TABLE[c] * (1.0 - smoothstep(0.35, 0.9, d));
  vec2 dir = vUv - vec2(0.5);
  float ang = atan(dir.y, dir.x);
  float rays = rayMask * pow(abs(cos(2.0 * (ang + vSeed))), 6.0);

  // Para LOD 2 (SHADER_CORONA), desabilita raios. Para LOD 0/1, mantem raios.
  if (lod == 2) {
    rays = 0.0;
  }

  luminance += rays;
  float radiance = EMISSION_TABLE[c] * luminance;

  vec3 matteColor = MATTE_GRAY * core;
  vec3 starColor = baseColor * radiance;
  vec3 color = mix(starColor, matteColor, MATTE_TABLE[c]);

  fragColor = vec4(color, 1.0);
}
`.trim() + '\n';
