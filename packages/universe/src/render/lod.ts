/**
 * LOD por distancia da camera (GU-807, L8) — src/render/lod.ts.
 *
 * Implementa as 5 faixas de LOD da SDD Secao 13:
 *   > 5000 UA  — pixel colorido (instanced point)
 *   1000–5000  — sprite com glow simples
 *    200–1000  — shader procedural com corona
 *     50–200   — shader completo + planetas
 *      < 50    — detalhe maximo, raios cromaticos
 *
 * Transicao entre niveis com cross-fade, sem pop visivel.
 * Monotonicidade: distancia crescente -> LOD level cresce.
 */

export enum LodLevel {
  MAX_DETAIL = 0,
  FULL_SHADER = 1,
  SHADER_CORONA = 2,
  SPRITE_GLOW = 3,
  POINT = 4,
}

export const LOD_LEVEL_COUNT = 5;

export const LOD_POINT_MAX = 5000;
export const LOD_SPRITE_GLOW_MIN = 1000;
export const LOD_SHADER_CORONA_MIN = 200;
export const LOD_FULL_SHADER_MIN = 50;
export const LOD_MAX_DETAIL_MAX = 50;

export const LOD_CROSSFADE_MARGIN = 100;

export function resolveLodLevel(distance: number): LodLevel {
  if (distance <= LOD_MAX_DETAIL_MAX) return LodLevel.MAX_DETAIL;
  if (distance <= LOD_SHADER_CORONA_MIN) return LodLevel.FULL_SHADER;
  if (distance <= LOD_SPRITE_GLOW_MIN) return LodLevel.SHADER_CORONA;
  if (distance <= LOD_POINT_MAX) return LodLevel.SPRITE_GLOW;
  return LodLevel.POINT;
}

export function resolveLodBlend(
  distance: number,
): { readonly level: LodLevel; readonly blend: number } {
  const m = LOD_CROSSFADE_MARGIN;

  if (distance > LOD_POINT_MAX + m) {
    return { level: LodLevel.POINT, blend: 0 };
  }

  if (distance >= LOD_POINT_MAX && distance <= LOD_POINT_MAX + m) {
    return { level: LodLevel.SPRITE_GLOW, blend: clamp01((distance - LOD_POINT_MAX) / m) };
  }

  if (distance >= LOD_SPRITE_GLOW_MIN && distance <= LOD_SPRITE_GLOW_MIN + m) {
    return { level: LodLevel.SHADER_CORONA, blend: clamp01((distance - LOD_SPRITE_GLOW_MIN) / m) };
  }

  if (distance >= LOD_SHADER_CORONA_MIN && distance <= LOD_SHADER_CORONA_MIN + m) {
    return { level: LodLevel.FULL_SHADER, blend: clamp01((distance - LOD_SHADER_CORONA_MIN) / m) };
  }

  if (distance >= LOD_MAX_DETAIL_MAX && distance <= LOD_MAX_DETAIL_MAX + m) {
    return { level: LodLevel.MAX_DETAIL, blend: clamp01((distance - LOD_MAX_DETAIL_MAX) / m) };
  }

  return { level: resolveLodLevel(distance), blend: 0 };
}

export interface LodUniforms {
  readonly uCameraDistance: number;
  readonly uLodDistances: readonly [number, number, number, number];
}

export function computeLodUniforms(cameraDistance: number): LodUniforms {
  return {
    uCameraDistance: cameraDistance,
    uLodDistances: [
      LOD_POINT_MAX,
      LOD_SPRITE_GLOW_MIN,
      LOD_SHADER_CORONA_MIN,
      LOD_MAX_DETAIL_MAX,
    ],
  };
}

function clamp01(value: number): number {
  return value < 0 ? 0 : value > 1 ? 1 : value;
}
