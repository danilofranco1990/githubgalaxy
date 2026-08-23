/**
 * Dados do skybox procedural (SDD Secao 14): estrelas de fundo geradas (nao
 * imagem estatica), banda da Via Lactea com distribuicao gaussiana no Y sobre o
 * plano XZ do universo, e gradiente de deep space #0a0a0f -> #050510 no eixo Z.
 *
 * Tudo e pre-computado com PRNG seedado: os mesmos seeds produzem exatamente os
 * mesmos arrays (determinismo testado). O custo por frame e zero alocacao —
 * os Float32Array sao criados uma vez e reutilizados como atributos de GPU.
 */

/** PRNG deterministica (mulberry32): seed u32 -> sequencia [0,1). */
export function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** sRGB [0,1] -> linear (transfer function exata da IEC 61966-2-1). */
export function srgbToLinear(c: number): number {
  return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
}

/** Hex (0xRRGGBB) -> componentes RGB em espaco linear. */
export function hexToLinearRGB(hex: number): { r: number; g: number; b: number } {
  return {
    r: srgbToLinear(((hex >> 16) & 0xff) / 255),
    g: srgbToLinear(((hex >> 8) & 0xff) / 255),
    b: srgbToLinear((hex & 0xff) / 255),
  };
}

/** Extremos do gradiente (SDD Secao 14: #0a0a0f -> #050510 ao longo do eixo Z). */
export const DEEP_SPACE_MIN_HEX = 0x050510; // z negativo (mais escuro)
export const DEEP_SPACE_MAX_HEX = 0x0a0a0f; // z positivo (mais claro)

/**
 * Gradiente de deep space: t=0 -> #050510, t=1 -> #0a0a0f, interpolado em espaco
 * LINEAR (o renderer converte para sRGB na saida). Clampado em [0,1].
 */
export function deepSpaceGradient(t: number): { r: number; g: number; b: number } {
  const min = hexToLinearRGB(DEEP_SPACE_MIN_HEX);
  const max = hexToLinearRGB(DEEP_SPACE_MAX_HEX);
  const tt = t < 0 ? 0 : t > 1 ? 1 : t;
  return {
    r: min.r + (max.r - min.r) * tt,
    g: min.g + (max.g - min.g) * tt,
    b: min.b + (max.b - min.b) * tt,
  };
}

export interface StarFieldData {
  /** count * 3 (xyz). */
  positions: Float32Array;
  /** count (tamanho em pixels, sizeAttenuation=false). */
  sizes: Float32Array;
}

export interface MilkyWayData {
  /** count * 3 (xyz). */
  positions: Float32Array;
  /** count * 3 (rgb em espaco linear, vertexColors). */
  colors: Float32Array;
  sizes: Float32Array;
}

/** Raio da esfera do skybox (dentro do camera.far 200000 da GU-801). */
export const SKYBOX_RADIUS = 100_000;

export const BACKGROUND_STAR_COUNT = 2048;
export const BACKGROUND_STARS_SEED = 0x47554e49; // "GUNI"
export const BACKGROUND_STAR_MIN_RADIUS = 60_000;
export const BACKGROUND_STAR_MAX_RADIUS = 95_000;

export const MILKY_WAY_COUNT = 4096;
export const MILKY_WAY_SEED = 0x47414c41; // "GALA"
/** Raio do disco da banda (plano XZ do universo, SDD Secao 14). */
export const MILKY_WAY_RADIUS = 90_000;
/** Sigma da gaussiana no Y (espessura da banda fora do plano XZ). */
export const MILKY_WAY_SIGMA = 14_000;

/**
 * Estrelas de fundo distribuídas uniformemente numa casca esferica entre
 * rMin e rMax — direcao aleatoria na esfera, raio uniforme no intervalo.
 */
export function generateBackgroundStars(
  count: number,
  seed: number,
  rMin: number,
  rMax: number,
): StarFieldData {
  const rng = mulberry32(seed);
  const positions = new Float32Array(count * 3);
  const sizes = new Float32Array(count);

  for (let i = 0; i < count; i++) {
    // Direcao uniforme na esfera unitaria.
    const z = rng() * 2 - 1;
    const theta = rng() * Math.PI * 2;
    const r = Math.sqrt(1 - z * z);
    const radius = rMin + (rMax - rMin) * rng();

    const o = i * 3;
    positions[o] = r * Math.cos(theta) * radius;
    positions[o + 1] = r * Math.sin(theta) * radius;
    positions[o + 2] = z * radius;
    sizes[i] = 1 + rng() * 3; // 1-4 px, variacao sutil de brilho aparente
  }

  return { positions, sizes };
}

/**
 * Banda da Via Lactea: disco no plano XZ (x/z uniformes na area do disco, raio
 * fixo) com y ~ N(0, sigma) via Box-Muller. Cores azuladas tenues com variacao.
 */
export function generateMilkyWay(
  count: number,
  seed: number,
  radius: number,
  sigma: number,
): MilkyWayData {
  const rng = mulberry32(seed);
  const positions = new Float32Array(count * 3);
  const colors = new Float32Array(count * 3);
  const sizes = new Float32Array(count);

  // Tons azulados tenues da banda (hex) — convertidos para linear.
  const palette = [0x8b93c9, 0xa8b3e0, 0x6f7bb5, 0x9aa3c7].map(hexToLinearRGB);

  for (let i = 0; i < count; i++) {
    const angle = rng() * Math.PI * 2;
    const r = radius * Math.sqrt(rng()); // sqrt -> uniforme na area do disco
    const x = r * Math.cos(angle);
    const z = r * Math.sin(angle);

    // Box-Muller: y ~ N(0, sigma).
    const u1 = Math.max(rng(), Number.EPSILON);
    const u2 = rng();
    const y = Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2) * sigma;

    const o = i * 3;
    positions[o] = x;
    positions[o + 1] = y;
    positions[o + 2] = z;

    const c = palette[Math.floor(rng() * palette.length)]!;
    const brightness = 0.4 + rng() * 0.6;
    colors[o] = c.r * brightness;
    colors[o + 1] = c.g * brightness;
    colors[o + 2] = c.b * brightness;
    sizes[i] = 1 + rng() * 1.5;
  }

  return { positions, colors, sizes };
}