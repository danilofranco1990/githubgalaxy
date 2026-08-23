/**
 * Tabelas visuais do shader de estrela (GU-805, L8) — fonte unica TS.
 *
 * Este modulo e a ponte entre o modelo de dados (@gu/schema) e o GLSL: as tabelas
 * numericas que o shader consome sao GERADAS daqui como strings GLSL (constant arrays),
 * nunca escritas a mao no shader — duas fontes de verdade divergem em silencio, e a
 * cor do universo e exatamente o tipo de coisa que ninguem percebe divergir.
 *
 * == Regra inviolavel #2 (limiares em @gu/schema) ==
 * Nenhum limiar de CLASSIFICACAO mora aqui. O shader recebe `colorClass`/
 * `brightnessClass` como codigo `u8` cru (0..255, GU-804) e este modulo mapeia codigo
 * -> EFEITO VISUAL. Os numeros abaixo sao parametros visuais definidos pela Secao 4 do
 * SDD ("Efeito Visual" da tabela de brilho) — nao sao limiares: um dev e classificado
 * como Ia/II/V em `packages/schema/src/classification.ts`, e so DEPOIS este modulo
 * decide o que Ia significa na tela.
 *
 * == Cor: `STAR_COLORS` de @gu/schema (aceite #2) ==
 * A cor de cada classe vem de `STAR_COLORS` (constants.ts) — hex string -> rgb 0..1
 * parseado aqui (`hexToRgb01`), na ordem exata de `COLOR_CLASS` (o encoding `u8` do
 * tile, contrato binario do ADR-tiles). `STAR_COLOR_RGB[i]` e a cor do codigo `i`.
 * O GLSL recebe a tabela via `buildFragmentTablesGLSL()`: os MESMOS numeros, formatados
 * como `vec3` — se alguem mudar um hex em @gu/schema, o shader muda junto.
 *
 * == Brilho: `BRIGHTNESS_PARAMS` (SDD Secao 4) ==
 * Indice = codigo `u8` de `brightnessClass` (ordem de `BRIGHTNESS_CLASS`: Ia..V). Cada
 * classe mapeia para:
 *   - `emission`        intensidade de emissao (o bloom do GU-806 consome isso);
 *   - `coronaExtent`    halo: quanto o quad cresce alem do disco (Ia/Ib "halo ampliado");
 *   - `coronaFalloff`   expoente do decaimento do halo (maior = mais concentrado);
 *   - `pulseAmplitude`  amplitude da pulsacao (0 = sem pulso; SDD Secao 4: so Ia pulsa);
 *   - `pulseFrequency`  frequencia da pulsacao (`sin(time * frequency + seed)`, Secao 14);
 *   - `rays`            raios visiveis (SDD Secao 14: somente classe Ia);
 *   - `matte`           cinza fosco sem emissao (SDD Secao 4: classe V).
 * `name` repete o elemento de `BRIGHTNESS_CLASS` para que o teste prove a ORDEM
 * (codigo u8 = indice), sem depender de comentario.
 *
 * == jsdom sem GPU ==
 * Nenhum byte de GLSL compila em jsdom (nao ha WebGL). A estrategia de teste (GU-805):
 * (1) as tabelas vivem aqui em TS puro e sao injetadas no GLSL por geracao de string —
 *    o teste asserta que a string contem os numeros parseados de @gu/schema;
 * (2) a matematica do fragment shader e espelhada em `star-sim.ts` (funcoes puras
 *    testaveis), que e quem valida o comportamento visual por combinacao classe x
 *    brilho. O screenshot real (aceite #7) e do GU-808 (Playwright headless).
 */

import { COLOR_CLASS, STAR_COLORS, type BrightnessClass } from '@gu/schema';

// ---------------------------------------------------------------------------------------
// Erros estruturados
// ---------------------------------------------------------------------------------------

/** Causas estruturadas de falha do submódulo de shaders de estrela. */
export type StarShaderErrorCode = 'INVALID_HEX' | 'INVALID_OPTION';

/** Erro do submódulo de shaders — sempre com `code` para o consumidor decidir. */
export class StarShaderError extends Error {
  override readonly name = 'StarShaderError';

  constructor(
    readonly code: StarShaderErrorCode,
    message: string,
  ) {
    super(message);
  }
}

// ---------------------------------------------------------------------------------------
// Hex -> rgb 0..1
// ---------------------------------------------------------------------------------------

/** Cor como tupla rgb 0..1 (mesma forma que o GLSL `vec3`). */
export type Rgb01 = readonly [number, number, number];

/**
 * Converte `'#rrggbb'` (formato de `STAR_COLORS`/`GALAXY_COLORS` de @gu/schema) em
 * rgb 0..1. Rejeita qualquer formato fora do padrao com `StarShaderError` — um hex
 * malformado em @gu/schema viraria uma estrela preta silenciosa, e o erro estruturado
 * existe para que a quebra apareca no build/teste, nao na tela.
 */
export function hexToRgb01(hex: string): Rgb01 {
  const match = /^#([0-9a-fA-F]{6})$/.exec(hex);
  if (match === null) {
    throw new StarShaderError(
      'INVALID_HEX',
      `cor esperada no formato '#rrggbb', recebido: ${JSON.stringify(hex)}`,
    );
  }
  const value = Number.parseInt(match[1]!, 16);
  // Indices literais: `Rgb01` e tupla, e indexar tupla com variavel sob
  // `noUncheckedIndexedAccess` devolveria `number | undefined`.
  return [
    ((value >> 16) & 0xff) / 255,
    ((value >> 8) & 0xff) / 255,
    (value & 0xff) / 255,
  ];
}

// ---------------------------------------------------------------------------------------
// Cor por classe de cor (aceite #2 — fonte unica: STAR_COLORS de @gu/schema)
// ---------------------------------------------------------------------------------------

/**
 * Cor de cada `ColorClass`, na ordem do encoding `u8` do tile (`COLOR_CLASS`).
 * `STAR_COLOR_RGB[colorClassCode]` e a cor que o shader faz lookup — gerada dos hex de
 * `STAR_COLORS`, nunca redeclarada.
 */
export const STAR_COLOR_RGB: readonly Rgb01[] = COLOR_CLASS.map((name) =>
  hexToRgb01(STAR_COLORS[name]),
);

/**
 * Cinza fosco da classe V ("sem luz propria, cinza fosco" — SDD Secao 4). O SDD nao da
 * hex; o valor e um parametro VISUAL do motor (neutro, visivel sobre o fundo escuro),
 * nao um limiar de classificacao — por isso mora aqui e nao em @gu/schema.
 */
export const MATTE_GRAY_HEX = '#6b7280';
export const MATTE_GRAY_RGB: Rgb01 = hexToRgb01(MATTE_GRAY_HEX);

// ---------------------------------------------------------------------------------------
// Efeito visual por classe de brilho (SDD Secao 4)
// ---------------------------------------------------------------------------------------

/** Efeito visual de uma `BrightnessClass` — ver o cabecalho do modulo para cada campo. */
export interface BrightnessParams {
  /** Elemento de `BRIGHTNESS_CLASS` — prova de ordem (codigo u8 = indice). */
  readonly name: BrightnessClass;
  readonly emission: number;
  readonly coronaExtent: number;
  readonly coronaFalloff: number;
  readonly pulseAmplitude: number;
  readonly pulseFrequency: number;
  readonly rays: boolean;
  readonly matte: boolean;
}

/**
 * Efeitos da tabela do SDD Secao 4, na ordem exata de `BRIGHTNESS_CLASS` (Ia..V):
 * Ia "bloom intenso, corona pulsante, raios visiveis"; Ib "bloom forte, halo ampliado";
 * II "glow moderado, halo visivel"; III "brilho suave, halo tenue"; IV "quase sem glow,
 * cor solida"; V "sem luz propria, cinza fosco". A pulsacao (`pulseAmplitude > 0`) e
 * exclusiva da Ia — o SDD so a menciona para a supernova.
 */
export const BRIGHTNESS_PARAMS: readonly BrightnessParams[] = [
  { name: 'Ia', emission: 1.6, coronaExtent: 0.35, coronaFalloff: 2.5, pulseAmplitude: 0.35, pulseFrequency: 2.0, rays: true, matte: false },
  { name: 'Ib', emission: 1.1, coronaExtent: 0.25, coronaFalloff: 3.0, pulseAmplitude: 0.0, pulseFrequency: 1.0, rays: false, matte: false },
  { name: 'II', emission: 0.75, coronaExtent: 0.15, coronaFalloff: 3.5, pulseAmplitude: 0.0, pulseFrequency: 1.0, rays: false, matte: false },
  { name: 'III', emission: 0.45, coronaExtent: 0.05, coronaFalloff: 4.5, pulseAmplitude: 0.0, pulseFrequency: 1.0, rays: false, matte: false },
  { name: 'IV', emission: 0.25, coronaExtent: 0.0, coronaFalloff: 5.5, pulseAmplitude: 0.0, pulseFrequency: 1.0, rays: false, matte: false },
  { name: 'V', emission: 0.0, coronaExtent: 0.0, coronaFalloff: 6.0, pulseAmplitude: 0.0, pulseFrequency: 1.0, rays: false, matte: true },
];

// ---------------------------------------------------------------------------------------
// Constantes de forma do shader (parametros visuais, nao limiares)
// ---------------------------------------------------------------------------------------

/** Expoente dos raios da classe Ia (`abs(cos(...))^RAY_SHARPNESS`) — aguça os picos. */
export const RAY_SHARPNESS = 6.0;
/** Raio normalizado (fracao do quad) onde os raios comecam a sumir. */
export const RAY_START = 0.35;
/** Raio normalizado onde os raios somem por completo. */
export const RAY_END = 0.9;
/** Borda suave do disco central: o disco vai de `coreFrac * CORE_SOFTNESS` a `coreFrac`. */
export const CORE_SOFTNESS = 0.8;

// ---------------------------------------------------------------------------------------
// Formatador de numeros para GLSL
// ---------------------------------------------------------------------------------------

/**
 * Formata um numero como literal float GLSL. `toFixed(8)` nunca emite notacao
 * cientifica; os zeros a direita sao podados e o ponto decimal e MANTIDO para inteiros
 * (`'1.'` em vez de `'1'`) — inteiros nus seriam `int` em GLSL em contextos de `float[]`,
 * e o `.` explicito tambem mantem os limiares de classificacao do SDD (100, 500, ...)
 * fora das strings geradas, o que o teste da regra #2 verifica por regex.
 */
export function formatFloatGLSL(value: number): string {
  if (!Number.isFinite(value)) {
    throw new StarShaderError(
      'INVALID_OPTION',
      `valor nao finito nao pode virar literal GLSL: ${String(value)}`,
    );
  }
  return value.toFixed(8).replace(/0+$/, '');
}

/**
 * Indexa uma tabela de classes por codigo cru com clamp. O GLSL faz
 * `int(clamp(code, 0.0, N))` antes de indexar o constant array — esta funcao espelha
 * exatamente essa aritmetica (`floor` + clamp, mesma semantica de `int(float)` do GLSL
 * para valores positivos). Codigos validos (0..N-1, produzidos por `encodeTile`) sao
 * identidade; o clamp existe como guarda de GPU-safety contra tile corrompido — o
 * decode nao valida classes (so o `colorClassFromCode` pontual da UI), e indexar fora
 * do array em GLSL e comportamento indefinido.
 */
export function clampClassCode(code: number, length: number): number {
  return Math.min(length - 1, Math.max(0, Math.floor(code)));
}

// ---------------------------------------------------------------------------------------
// Geracao das tabelas GLSL (fonte unica: as constantes TS acima)
// ---------------------------------------------------------------------------------------

/** Formata uma linha `vec3(r, g, b)` com os componentes 0..1. */
function formatVec3(color: Rgb01): string {
  return `vec3(${formatFloatGLSL(color[0])}, ${formatFloatGLSL(color[1])}, ${formatFloatGLSL(color[2])})`;
}

/**
 * Bloco de declaracoes `const` do fragment shader: tabela de cores (de `STAR_COLORS`),
 * tabelas de brilho (de `BRIGHTNESS_PARAMS`) e o cinza fosco. Tudo gerado — o GLSL nao
 * tem um numero que nao exista em TS.
 */
export function buildFragmentTablesGLSL(): string {
  const colorTable = STAR_COLOR_RGB.map(formatVec3).join(',\n  ');
  const emissionTable = BRIGHTNESS_PARAMS.map((p) => formatFloatGLSL(p.emission)).join(', ');
  const extentTable = BRIGHTNESS_PARAMS.map((p) => formatFloatGLSL(p.coronaExtent)).join(', ');
  const falloffTable = BRIGHTNESS_PARAMS.map((p) => formatFloatGLSL(p.coronaFalloff)).join(', ');
  const amplitudeTable = BRIGHTNESS_PARAMS.map((p) => formatFloatGLSL(p.pulseAmplitude)).join(', ');
  const frequencyTable = BRIGHTNESS_PARAMS.map((p) => formatFloatGLSL(p.pulseFrequency)).join(', ');
  const rayTable = BRIGHTNESS_PARAMS.map((p) => formatFloatGLSL(p.rays ? 1 : 0)).join(', ');
  const matteTable = BRIGHTNESS_PARAMS.map((p) => formatFloatGLSL(p.matte ? 1 : 0)).join(', ');

  return [
    `const vec3 STAR_COLOR_TABLE[${STAR_COLOR_RGB.length}] = vec3[${STAR_COLOR_RGB.length}](`,
    `  ${colorTable}`,
    ');',
    `const float EMISSION_TABLE[${BRIGHTNESS_PARAMS.length}] = float[${BRIGHTNESS_PARAMS.length}](${emissionTable});`,
    `const float CORONA_EXTENT_TABLE[${BRIGHTNESS_PARAMS.length}] = float[${BRIGHTNESS_PARAMS.length}](${extentTable});`,
    `const float CORONA_FALLOFF_TABLE[${BRIGHTNESS_PARAMS.length}] = float[${BRIGHTNESS_PARAMS.length}](${falloffTable});`,
    `const float PULSE_AMPLITUDE_TABLE[${BRIGHTNESS_PARAMS.length}] = float[${BRIGHTNESS_PARAMS.length}](${amplitudeTable});`,
    `const float PULSE_FREQUENCY_TABLE[${BRIGHTNESS_PARAMS.length}] = float[${BRIGHTNESS_PARAMS.length}](${frequencyTable});`,
    `const float RAY_TABLE[${BRIGHTNESS_PARAMS.length}] = float[${BRIGHTNESS_PARAMS.length}](${rayTable});`,
    `const float MATTE_TABLE[${BRIGHTNESS_PARAMS.length}] = float[${BRIGHTNESS_PARAMS.length}](${matteTable});`,
    `const vec3 MATTE_GRAY = ${formatVec3(MATTE_GRAY_RGB)};`,
  ].join('\n');
}

/**
 * Tabela de escala do quad no VERTEX shader: quanto o quad cresce alem do disco por
 * classe de brilho (`1 + coronaExtent`). Gerada UMA vez daqui — o vertex nao poderia
 * recomputar `1 + CORONA_EXTENT_TABLE[c]` sem duplicar a aritmetica entre os dois
 * shaders (divergencia em potencial), entao a soma vive so na TS.
 */
export function buildQuadScaleTableGLSL(): string {
  const quadScale = BRIGHTNESS_PARAMS.map((p) => formatFloatGLSL(1 + p.coronaExtent)).join(', ');
  return `const float QUAD_SCALE_TABLE[${BRIGHTNESS_PARAMS.length}] = float[${BRIGHTNESS_PARAMS.length}](${quadScale});`;
}