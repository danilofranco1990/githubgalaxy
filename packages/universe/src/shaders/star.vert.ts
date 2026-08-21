/**
 * Vertex shader da estrela (GU-805) — string GLSL ES 3.0, sem `#version`.
 *
 * O three r185 prepende `#version 300 es` + o prefixo do programa (WebGLProgram.js):
 * `#define attribute in` / `#define varying out` (GLSL3), precision, os uniforms
 * `modelMatrix`/`modelViewMatrix`/`projectionMatrix`/`viewMatrix`/`normalMatrix`/
 * `cameraPosition`/`isOrthographic`, e os atributos `in vec3 position`, `in vec3
 * normal`, `in vec2 uv`. Redeclarar QUALQUER um deles aqui e erro de compilacao.
 *
 * `position` (injetado) e o atributo INSTANCIADO do tile — o contrato GPU do GU-804
 * liga o nome `position` a posicao da estrela (divisor 1), e a geometria de vertice do
 * slot NAO tem `position` de proposito. O quad unitario (`corner` + `uv`, GU-804) e
 * expandido em volta dessa posicao instanciada; `instanceMatrix` NAO e usado (o three
 * so liga o que o programa declara — e o GU-804 a mantem identidade).
 *
 * == Aceite #1: dimensao por radius e distancia da camera ==
 * Billboarding em view space: `sizeWorld = uSizeScale * max(radius, uMinSize) *
 * QUAD_SCALE_TABLE[brilho]` (o halo cresce o quad alem do disco), convertido para
 * NDC com `projectionMatrix[1][1]` (= 1/tan(fov/2)) dividido pela distancia — a
 * perspectiva encolhe estrelas distantes e o `radius` do tile (sqrt dos commits,
 * @gu/schema) escala o tamanho por estrela. `uMinSize` garante o piso visual: uma
 * estrela de 0 commits (classe V "ainda visivel no mapa", SDD Secao 4) tem radius 0
 * e nao pode sumir.
 *
 * == Aceite #4: seed por instancia ==
 * `coronaSeedFromMetrics` deriva a fase da pulsacao das tres `uint` por instancia
 * (desvio do `devId` registrado em star-seed.ts — o contrato GU-804 nao carrega
 * devId na GPU). Mesma aritmetica do espelho TS `coronaSeedFromMetrics`.
 */

import { buildQuadScaleTableGLSL } from './star-tables.js';

/**
 * Vertex shader completo. Os unicos atributos declarados aqui sao os que o three NAO
 * injeta: `corner` (geometria do quad) e os instanciados do tile. As metricas sao
 * `uint` — Uint32Array -> `vertexAttribIPointer` no three r185, e declara-las `float`
 * daria GL_INVALID_OPERATION no draw (contrato GU-804, obrigatorio GLSL3).
 */
export const STAR_VERTEX_SHADER = `
// Tabela gerada de BRIGHTNESS_PARAMS (star-tables.ts): fator do quad por classe de
// brilho (1 + coronaExtent) — Ia/Ib com halo ampliado, IV/V sem halo.
${buildQuadScaleTableGLSL()}

// Mix de 32 bits identico ao hashU32 de star-seed.ts (wrap de uint = modulo 2^32).
uint hashU32(uint x) {
  x ^= x >> 16u;
  x *= 0x85ebca6bu;
  x ^= x >> 13u;
  x *= 0xc2b2ae35u;
  x ^= x >> 16u;
  return x;
}

// Fase da pulsacao [0, 2pi) a partir das metricas u32 por instancia. Espelha
// coronaSeedFromMetrics (star-seed.ts): mesma mistura, mesma mascara de 24 bits
// (float tem mantissa de 24 bits — a divisao por 16777216.0 e exata).
float coronaSeedFromMetrics(uint mass, uint recent, uint impact) {
  uint h = mass;
  h ^= recent + 0x9e3779b9u + (h << 6u) + (h >> 2u);
  h ^= impact + 0x9e3779b9u + (h << 6u) + (h >> 2u);
  return float(hashU32(h) & 0xFFFFFFu) / 16777216.0 * 6.28318530718;
}

in vec3 corner;
in float radius;
in float colorClass;
in float brightnessClass;
in uint metricMass;
in uint metricRecent;
in uint metricImpact;

uniform float uSizeScale;
uniform float uMinSize;

out vec2 vUv;
out float vColorCode;
out float vBrightnessCode;
out float vSeed;

void main() {
  vUv = uv;
  vColorCode = colorClass;
  vBrightnessCode = brightnessClass;
  vSeed = coronaSeedFromMetrics(metricMass, metricRecent, metricImpact);

  // Billboarding em view space + escala NDC por radius e distancia (aceite #1).
  vec4 mvPosition = modelViewMatrix * vec4(position, 1.0);
  int bClass = int(clamp(vBrightnessCode, 0.0, 5.0));
  float quadScale = QUAD_SCALE_TABLE[bClass];
  float sizeWorld = uSizeScale * max(radius, uMinSize) * quadScale;
  float projScale = projectionMatrix[1][1];
  float distanceToCamera = max(1e-4, -mvPosition.z);
  float ndcSize = sizeWorld * projScale / distanceToCamera;

  gl_Position = projectionMatrix * mvPosition;
  gl_Position.xy += corner.xy * ndcSize * gl_Position.w;
}
`.trim() + '\n';