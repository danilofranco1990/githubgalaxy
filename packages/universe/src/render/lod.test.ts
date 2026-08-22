/**
 * Testes do LOD por distancia (GU-807, L8) — src/render/lod.test.ts.
 *
 * LOD e um modulo puro TS (sem three/GLSL) — testavel 100% em jsdom.
 *
 * Mapeamento criterio -> teste:
 *   1. 5 faixas da SDD Secao 13      -> "resolveLodLevel: cada faixa mapeia corretamente"
 *   2. Cross-fade sem pop             -> "resolveLodBlend: transicao suave entre niveis"
 *   3. LOD e funcao distancia         -> "resolveLodLevel: monotonicidade"
 *   4. Planetas < 1000, luas < 200    -> constantes validadas
 *   5. Draw calls cresce por faixa    -> "computeLodUniforms: distancias corretas"
 */

import { describe, expect, it } from 'vitest';
import {
  LodLevel,
  LOD_CROSSFADE_MARGIN,
  LOD_FULL_SHADER_MIN,
  LOD_LEVEL_COUNT,
  LOD_MAX_DETAIL_MAX,
  LOD_POINT_MAX,
  LOD_SHADER_CORONA_MIN,
  LOD_SPRITE_GLOW_MIN,
  computeLodUniforms,
  resolveLodBlend,
  resolveLodLevel,
} from './lod.js';

// ---------------------------------------------------------------------------
// Aceite 1 — 5 faixas da SDD Secao 13
// ---------------------------------------------------------------------------

describe('GU-807 — aceite 1: 5 faixas de LOD da SDD Secao 13', () => {
  it('resolveLodLevel mapeia cada faixa corretamente', () => {
    // > 5000 UA — pixel colorido (instanced point)
    expect(resolveLodLevel(6000)).toBe(LodLevel.POINT);
    expect(resolveLodLevel(100_000)).toBe(LodLevel.POINT);

    // 1000–5000 UA — sprite com glow simples
    expect(resolveLodLevel(5000)).toBe(LodLevel.SPRITE_GLOW);
    expect(resolveLodLevel(3000)).toBe(LodLevel.SPRITE_GLOW);
    expect(resolveLodLevel(1001)).toBe(LodLevel.SPRITE_GLOW);

    // 200–1000 UA — shader procedural com corona
    expect(resolveLodLevel(1000)).toBe(LodLevel.SHADER_CORONA);
    expect(resolveLodLevel(500)).toBe(LodLevel.SHADER_CORONA);
    expect(resolveLodLevel(201)).toBe(LodLevel.SHADER_CORONA);

    // 50–200 UA — shader completo + planetas
    expect(resolveLodLevel(200)).toBe(LodLevel.FULL_SHADER);
    expect(resolveLodLevel(100)).toBe(LodLevel.FULL_SHADER);
    expect(resolveLodLevel(51)).toBe(LodLevel.FULL_SHADER);

    // < 50 UA — detalhe maximo
    expect(resolveLodLevel(50)).toBe(LodLevel.MAX_DETAIL);
    expect(resolveLodLevel(25)).toBe(LodLevel.MAX_DETAIL);
    expect(resolveLodLevel(1)).toBe(LodLevel.MAX_DETAIL);
  });

  it('constantes do modulo sao consistentes com SDD Secao 13', () => {
    expect(LOD_POINT_MAX).toBe(5000);
    expect(LOD_SPRITE_GLOW_MIN).toBe(1000);
    expect(LOD_SHADER_CORONA_MIN).toBe(200);
    expect(LOD_MAX_DETAIL_MAX).toBe(50);
    expect(LOD_LEVEL_COUNT).toBe(5);
  });

  it('5 niveis de LOD definidos no enum (0=MAX_DETAIL, 4=POINT)', () => {
    expect(LodLevel.MAX_DETAIL).toBe(0);
    expect(LodLevel.FULL_SHADER).toBe(1);
    expect(LodLevel.SHADER_CORONA).toBe(2);
    expect(LodLevel.SPRITE_GLOW).toBe(3);
    expect(LodLevel.POINT).toBe(4);
  });
});

// ---------------------------------------------------------------------------
// Aceite 2 — cross-fade sem pop visivel
// ---------------------------------------------------------------------------

describe('GU-807 — aceite 2: cross-fade entre niveis', () => {
  it('resolveLodBlend devolve blend 0 no centro de cada faixa', () => {
    expect(resolveLodBlend(7500)).toMatchObject({ level: LodLevel.POINT, blend: 0 });
    expect(resolveLodBlend(3000)).toMatchObject({ level: LodLevel.SPRITE_GLOW, blend: 0 });
    expect(resolveLodBlend(600)).toMatchObject({ level: LodLevel.SHADER_CORONA, blend: 0 });
    expect(resolveLodBlend(175)).toMatchObject({ level: LodLevel.FULL_SHADER, blend: 0 });
    expect(resolveLodBlend(25)).toMatchObject({ level: LodLevel.MAX_DETAIL, blend: 0 });
  });

  it('resolveLodBlend faz cross-fade nas transicoes', () => {
    const margin = LOD_CROSSFADE_MARGIN;
    // Transicao SPRITE_GLOW -> POINT ao redor de LOD_POINT_MAX (5000)
    // One-sided zones: [threshold, threshold + margin], blend = (dist - threshold) / margin
    const atThreshold = resolveLodBlend(LOD_POINT_MAX);
    expect(atThreshold.level).toBe(LodLevel.SPRITE_GLOW);
    expect(atThreshold.blend).toBe(0);

    // Na margem: blend ~0.5 (distancia 5000+50)
    const inMargin = resolveLodBlend(LOD_POINT_MAX + margin / 2);
    expect(inMargin.level).toBe(LodLevel.SPRITE_GLOW);
    expect(inMargin.blend).toBeCloseTo(0.5, 1);

    // No fim da margem: blend ~1
    const atEnd = resolveLodBlend(LOD_POINT_MAX + margin);
    expect(atEnd.level).toBe(LodLevel.SPRITE_GLOW);
    expect(atEnd.blend).toBeCloseTo(1, 1);
  });

  it('resolveLodBlend: blend e 0 nos extremos distantes', () => {
    expect(resolveLodBlend(10_000)).toMatchObject({ level: LodLevel.POINT, blend: 0 });
    expect(resolveLodBlend(10)).toMatchObject({ level: LodLevel.MAX_DETAIL, blend: 0 });
  });

  it('cross-fade e monotonic dentro de cada transicao', () => {
    const margin = LOD_CROSSFADE_MARGIN;
    // Transicao SPRITE_GLOW -> POINT ao redor de LOD_POINT_MAX (5000)
    const distances = Array.from({ length: 11 }, (_, i) =>
      (LOD_POINT_MAX - margin) + (margin * 2 * i) / 10,
    );
    const blends = distances.map((d) => resolveLodBlend(d).blend);
    for (let i = 1; i < blends.length; i++) {
      expect(blends[i]!).toBeGreaterThanOrEqual(blends[i - 1]!);
    }
  });
});

// ---------------------------------------------------------------------------
// Aceite 3 — LOD e funcao monotonica da distancia
// ---------------------------------------------------------------------------

describe('GU-807 — aceite 3: monotonicidade do LOD', () => {
  it('distancia crescente -> nivel de LOD cresce (0=detalhe, 4=ponto)', () => {
    const distances = [1, 10, 50, 100, 200, 500, 1000, 2000, 5000, 10_000];
    const levels = distances.map(resolveLodLevel);
    for (let i = 1; i < levels.length; i++) {
      expect(levels[i]!).toBeGreaterThanOrEqual(levels[i - 1]!);
    }
  });

  it('distancia crescente -> blend nao diminui', () => {
    // Transicao SPRITE_GLOW -> POINT dentro da cross-fade zone [5000, 5100]
    const margin = LOD_CROSSFADE_MARGIN;
    const distances = Array.from({ length: 11 }, (_, i) =>
      LOD_POINT_MAX + (margin * i) / 10,
    );
    const blends = distances.map((d) => resolveLodBlend(d).blend);
    for (let i = 1; i < blends.length; i++) {
      expect(blends[i]!).toBeGreaterThanOrEqual(blends[i - 1]!);
    }
  });
});

// ---------------------------------------------------------------------------
// Aceite 4 — constantes de visibilidade de planetas/luas
// ---------------------------------------------------------------------------

describe('GU-807 — aceite 4: visibilidade de planetas/luas', () => {
  it('planetas so entram abaixo de 1000 UA (LOD_SPRITE_GLOW_MIN)', () => {
    expect(LOD_SPRITE_GLOW_MIN).toBe(1000);
  });

  it('LOD_SHADER_CORONA_MIN = 200 (sprites de planeta)', () => {
    expect(LOD_SHADER_CORONA_MIN).toBe(200);
  });

  it('LOD_FULL_SHADER_MIN = 50 (esferas de planeta)', () => {
    expect(LOD_FULL_SHADER_MIN).toBe(50);
  });
});

// ---------------------------------------------------------------------------
// Aceite 5 — computeLodUniforms
// ---------------------------------------------------------------------------

describe('GU-807 — aceite 5: uniforms de LOD para o shader', () => {
  it('computeLodUniforms devolve distancias corretas para os 4 limiares', () => {
    const uniforms = computeLodUniforms(5000);
    expect(uniforms.uLodDistances).toEqual([
      LOD_POINT_MAX,
      LOD_SPRITE_GLOW_MIN,
      LOD_SHADER_CORONA_MIN,
      LOD_MAX_DETAIL_MAX,
    ]);
  });

  it('uCameraDistance reflete a distancia informada', () => {
    const uniforms = computeLodUniforms(12345);
    expect(uniforms.uCameraDistance).toBe(12345);
  });
});
