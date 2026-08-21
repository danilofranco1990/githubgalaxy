/**
 * Simulacao deterministica dos shaders de estrela (GU-805) — a especificacao
 * executavel da matematica GLSL em TS puro.
 *
 * jsdom nao tem WebGL: GLSL nao compila em teste, e o screenshot real (aceite #7) e
 * do GU-808 (Playwright headless). A estrategia honesta para testar o comportamento
 * do shader aqui e espelhar a aritmetica em funcoes puras — `evaluateStarFragment`
 * e a transcricao 1:1 do fragment shader (star.frag.ts), `evaluateVertexSize` do
 * vertex (star.vert.ts). As TABELAS sao as mesmas constantes TS que geram o GLSL
 * (star-tables.ts), entao tabela e simulacao nao podem divergir do shader; o que
 * fica escrito duas vezes (TS e GLSL) e a FORMA das formulas, coberto por: (1)
 * assercao de string de que o GLSL referencia os nomes corretos de atributos/
 * uniforms/tabelas e os valores formatados das tabelas; (2) o teste de regressao
 * visual simulada, estrela a estrela, por combinacao classe x brilho. A compilacao
 * real e o screenshot ficam para GU-808.
 */

import {
  BRIGHTNESS_PARAMS,
  CORE_SOFTNESS,
  MATTE_GRAY_RGB,
  RAY_END,
  RAY_SHARPNESS,
  RAY_START,
  STAR_COLOR_RGB,
  clampClassCode,
  type Rgb01,
} from './star-tables.js';

// ---------------------------------------------------------------------------------------
// Primitivas GLSL em TS
// ---------------------------------------------------------------------------------------

/** Mirror de `smoothstep(edge0, edge1, x)` do GLSL (Hermite, clamp 0..1). */
export function smoothstep(edge0: number, edge1: number, x: number): number {
  const t = Math.min(1, Math.max(0, (x - edge0) / (edge1 - edge0)));
  return t * t * (3 - 2 * t);
}

// ---------------------------------------------------------------------------------------
// Vertex shader (aceite #1) — star.vert.ts
// ---------------------------------------------------------------------------------------

/** Entrada de `evaluateVertexSize` — os termos da formula do vertex shader. */
export interface VertexSizeInput {
  /** `radius` do tile (sqrt dos commits totais, @gu/schema). */
  readonly radius: number;
  /** Distancia da camera ao plano da estrela (`-mvPosition.z`). */
  readonly distanceToCamera: number;
  /** Uniform `uSizeScale` (unidades de mundo por unidade de radius). */
  readonly sizeScale: number;
  /** Uniform `uMinSize` (piso de tamanho — estrela de 0 commits nao some). */
  readonly minSize: number;
  /** Codigo `u8` cru de `brightnessClass` (0..5). */
  readonly brightnessClassCode: number;
  /** `projectionMatrix[1][1]` = 1/tan(fov/2) da camera. */
  readonly projScale: number;
}

/**
 * Mirror do vertex: tamanho do quad em NDC. `sizeWorld` cresce com `radius` (com piso
 * `minSize`) e com o fator de halo da classe de brilho; a divisao pela distancia
 * encolhe estrelas longe da camera — aceite #1.
 */
export function evaluateVertexSize(input: VertexSizeInput): number {
  const brightness = BRIGHTNESS_PARAMS[clampClassCode(input.brightnessClassCode, BRIGHTNESS_PARAMS.length)]!;
  const quadScale = 1 + brightness.coronaExtent;
  const sizeWorld = input.sizeScale * Math.max(input.radius, input.minSize) * quadScale;
  const distanceToCamera = Math.max(1e-4, input.distanceToCamera);
  return (sizeWorld * input.projScale) / distanceToCamera;
}

// ---------------------------------------------------------------------------------------
// Fragment shader — star.frag.ts
// ---------------------------------------------------------------------------------------

/** Entrada de `evaluateStarFragment` — os `in` do fragment shader + o tempo. */
export interface StarFragmentInput {
  /** Codigo `u8` cru de `colorClass` (0..4). */
  readonly colorClassCode: number;
  /** Codigo `u8` cru de `brightnessClass` (0..5). */
  readonly brightnessClassCode: number;
  /** `vUv.x` (0..1 no quad). */
  readonly uvX: number;
  /** `vUv.y` (0..1 no quad). */
  readonly uvY: number;
  /** Uniform `uTime` (segundos). */
  readonly time: number;
  /** Fase `[0, 2π)` da pulsacao — `coronaSeed(devId)` (modelo) ou `coronaSeedFromMetrics` (GPU). */
  readonly seed: number;
}

/** Saida de `evaluateStarFragment` — o que o fragment shader computa, campo a campo. */
export interface StarFragmentOutput {
  /** Cor final de saida (`fragColor.rgb`) — somada ao cenario com AdditiveBlending. */
  readonly color: Rgb01;
  /** Contribuicao de emissao (`baseColor * radiance`) — o que o bloom do GU-806 consome. Zero para V. */
  readonly emission: Rgb01;
  /** `EMISSION_TABLE[c] * luminance` — intensidade de emissao da classe de brilho. */
  readonly radiance: number;
  /** `core + corona * coronaGain + rays` — envelope de luz da estrela. */
  readonly luminance: number;
  /** Disco central (1 no centro, 0 na borda do disco). */
  readonly core: number;
  /** Halo (`pow(1-d, falloff)` fora do disco, antes do gain de pulso). */
  readonly corona: number;
  /** `1 + pulseAmplitude * pulse` — modulador do halo. */
  readonly coronaGain: number;
  /** `sin(uTime * frequency + seed)` — a pulsacao por instancia (aceite #4). */
  readonly pulse: number;
  /** Contribuicao dos raios neste uv (aceite #5) — 0 fora da classe Ia. */
  readonly rays: number;
  /** True quando a classe e V (cinza fosco sem emissao, aceite #6). */
  readonly matte: boolean;
}

/**
 * Mirror 1:1 do fragment shader (star.frag.ts). Mesma ordem de operacoes, mesmas
 * tabelas, mesmos clamp de codigo — mudar um sem mudar o outro e o tipo de
 * divergencia que este modulo existe para pegar (a assercao de string do teste
 * ancora os nomes; a compilacao real e do GU-808).
 */
export function evaluateStarFragment(input: StarFragmentInput): StarFragmentOutput {
  const brightness = BRIGHTNESS_PARAMS[clampClassCode(input.brightnessClassCode, BRIGHTNESS_PARAMS.length)]!;
  const baseColor = STAR_COLOR_RGB[clampClassCode(input.colorClassCode, STAR_COLOR_RGB.length)]!;

  const d = Math.hypot(input.uvX - 0.5, input.uvY - 0.5) * 2;
  const coreFrac = 1 / (1 + brightness.coronaExtent);
  const core = 1 - smoothstep(coreFrac * CORE_SOFTNESS, coreFrac, d);
  const corona =
    Math.pow(Math.max(0, 1 - d), brightness.coronaFalloff) *
    (1 - smoothstep(coreFrac * CORE_SOFTNESS, coreFrac, d));

  const pulse = Math.sin(input.time * brightness.pulseFrequency + input.seed);
  const coronaGain = 1 + brightness.pulseAmplitude * pulse;

  const ang = Math.atan2(input.uvY - 0.5, input.uvX - 0.5);
  const rayMask = (brightness.rays ? 1 : 0) * (1 - smoothstep(RAY_START, RAY_END, d));
  const rays = rayMask * Math.pow(Math.abs(Math.cos(2 * (ang + input.seed))), RAY_SHARPNESS);

  const luminance = core + corona * coronaGain + rays;
  const radiance = brightness.emission * luminance;

  // Indices literais: `Rgb01` e tupla (mesmo padrao de star-tables.ts).
  const emission: Rgb01 = [baseColor[0] * radiance, baseColor[1] * radiance, baseColor[2] * radiance];
  const matteColor: Rgb01 = [MATTE_GRAY_RGB[0] * core, MATTE_GRAY_RGB[1] * core, MATTE_GRAY_RGB[2] * core];

  return {
    color: brightness.matte ? matteColor : emission,
    emission,
    radiance,
    luminance,
    core,
    corona,
    coronaGain,
    pulse,
    rays,
    matte: brightness.matte,
  };
}