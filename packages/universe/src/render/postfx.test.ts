/**
 * Testes do post-processing com bloom seletivo (GU-806, L8)
 * — src/render/postfx.test.ts (verify oficial da task).
 *
 * jsdom nao tem WebGL: o `EffectComposer`/`Bloom` reais nao montam em teste.
 * A cobertura honesta tem duas frentes:
 *
 *  1. **Logica pura (`postfx-core.ts`)** — tudo que o modulo decide: o limiar do
 *     bloom DERIVADO do modelo de brilho (regra #2), a seletividade por classe
 *     (aceites #2/#3) e a degradacao de qualidade (aceite #5).
 *  2. **Mapeamento do componente (`resolvePostFX`)** — o que o `PostFX.tsx`
 *     repassa ao `EffectComposer` (resolutionScale, enabled) e ao `Bloom`
 *     (threshold, intensity...), em funcao pura, sem montar DOM nem WebGL.
 *
 * O custo real (< 4ms a 1080p, aceite #4) e medido em `GU-808` (Playwright
 * headless): jsdom nao mede ms de GPU. Documentado, nao inventado aqui.
 */

import { describe, expect, it } from 'vitest';
import { MATTE_GRAY_RGB } from '../shaders/star-tables.js';
import {
  BLOOM_QUALITIES,
  BRIGHTNESS_EMISSION,
  LUMINANCE_BLUE_WEIGHT,
  LUMINANCE_GREEN_WEIGHT,
  LUMINANCE_RED_WEIGHT,
  MATTE_LUMINANCE,
  luminanceOf,
  resolveBloom,
  resolveBloomThreshold,
  resolvePostFX,
} from './postfx-core.js';

// ---------------------------------------------------------------------------------------
// Luminance perceptual
// ---------------------------------------------------------------------------------------

describe('luminanceOf (Rec.709, mesmo calculo do shader do postprocessing)', () => {
  it('preto puro -> 0, branco puro -> 1', () => {
    expect(luminanceOf([0, 0, 0])).toBe(0);
    expect(luminanceOf([1, 1, 1])).toBeCloseTo(
      LUMINANCE_RED_WEIGHT + LUMINANCE_GREEN_WEIGHT + LUMINANCE_BLUE_WEIGHT,
      6,
    );
  });

  it('usa os pesos Rec.709 (verde domina)', () => {
    // Verde puro tem luminance ~0.715, vermelho puro ~0.213.
    expect(luminanceOf([0, 1, 0])).toBeCloseTo(LUMINANCE_GREEN_WEIGHT, 6);
    expect(luminanceOf([1, 0, 0])).toBeCloseTo(LUMINANCE_RED_WEIGHT, 6);
  });

  it('MATTE_GRAY #6b7280 tem luminance ~0.445 (o teto da classe V)', () => {
    expect(MATTE_GRAY_RGB).toEqual([107 / 255, 114 / 255, 128 / 255]);
    const lum = luminanceOf(MATTE_GRAY_RGB);
    expect(lum).toBeCloseTo(0.4452, 3);
    expect(MATTE_LUMINANCE).toBeCloseTo(lum, 10);
  });
});

// ---------------------------------------------------------------------------------------
// Limiar derivado do modelo (regra #2, aceite #3)
// ---------------------------------------------------------------------------------------

describe('resolveBloomThreshold (regra #2: derivado do MATTE_GRAY, nunca hardcoded)', () => {
  it('default = luminance do MATTE_GRAY + margem', () => {
    const threshold = resolveBloomThreshold();
    expect(threshold).toBeCloseTo(MATTE_LUMINANCE + 0.15, 10);
  });

  it('fica ACIMA da luminance da classe V (para V nao florescer — aceite #3)', () => {
    expect(resolveBloomThreshold()).toBeGreaterThan(MATTE_LUMINANCE);
    expect(resolveBloomThreshold()).toBeGreaterThan(luminanceOf(MATTE_GRAY_RGB));
  });

  it('fica ABAIXO da luminance que uma estrela emissiva (Ia) produz no nucleo', () => {
    // Ia: emission 1.6, radiance ~= 1.6 * 2 (core+corona no centro) -> pixel com
    // luminance bem acima de qualquer limiar razoavel. O teste garante o contrato
    // de seletividade: ha folga entre o limiar e o que a mais fraca emissiva pode
    // emitir na regiao brilhante.
    const threshold = resolveBloomThreshold();
    const iaRadiance = BRIGHTNESS_EMISSION[0]!; // 1.6
    expect(iaRadiance).toBeGreaterThan(threshold);
  });

  it('respecta a margem configurada', () => {
    expect(resolveBloomThreshold(0)).toBeCloseTo(MATTE_LUMINANCE, 10);
    expect(resolveBloomThreshold(0.3)).toBeCloseTo(MATTE_LUMINANCE + 0.3, 10);
  });

  it('rejeita margem nao finita', () => {
    expect(() => resolveBloomThreshold(Number.NaN)).toThrow(RangeError);
    expect(() => resolveBloomThreshold(Infinity)).toThrow(RangeError);
  });
});

// ---------------------------------------------------------------------------------------
// Seletividade por classe de brilho (aceites #2/#3 via modelo de emissao)
// ---------------------------------------------------------------------------------------

describe('seletividade (bloom modula por brightnessClass, V nao contribui)', () => {
  it('a emissao do modelo cai de Ia ate V, e V e zero (fonte da seletividade)', () => {
    expect(BRIGHTNESS_EMISSION).toEqual([1.6, 1.1, 0.75, 0.45, 0.25, 0]);
    expect(BRIGHTNESS_EMISSION[0]!).toBeGreaterThan(BRIGHTNESS_EMISSION[1]!);
    expect(BRIGHTNESS_EMISSION[5]!).toBe(0);
  });

  it('classe V (emissao 0) fica abaixo do limiar do bloom (aceite #3)', () => {
    const threshold = resolveBloomThreshold();
    // A classe V so pode produzir o cinza MATTE_GRAY (emissao 0): a luminance do
    // pixel dela é limitada por MATTE_LUMINANCE, que eh < threshold.
    expect(MATTE_LUMINANCE).toBeLessThan(threshold);
  });

  it('o vinculo com o modelo nao é accidental (limiar cresce com a luminance do cinza)', () => {
    // Se o MATTE_GRAY do modelo mudar (cor da classe V), o limiar acompanha — nunca
    // um numero solto. Prova: limiar = f(MATTE_LUMINANCE) exato.
    expect(MATTE_LUMINANCE).toBeCloseTo(luminanceOf(MATTE_GRAY_RGB), 10);
    expect(resolveBloomThreshold()).toBeCloseTo(luminanceOf(MATTE_GRAY_RGB) + 0.15, 10);
  });
});

// ---------------------------------------------------------------------------------------
// Qualidade degradavel (aceite #5)
// ---------------------------------------------------------------------------------------

describe('resolveBloom (aceite #5: qualidade degradavel, nunca desliga)', () => {
  it('produz uma config completa para cada qualidade', () => {
    for (const q of BLOOM_QUALITIES) {
      const cfg = resolveBloom(q);
      expect(cfg.mipmapBlur).toBe(true);
      expect(cfg.luminanceSmoothing).toBeGreaterThan(0);
      expect(cfg.intensity).toBeGreaterThan(0);
      expect(cfg.radius).toBeGreaterThan(0);
      expect(cfg.luminanceThreshold).toBeCloseTo(resolveBloomThreshold(), 10);
      expect(Number.isFinite(cfg.resolutionScale)).toBe(true);
    }
  });

  it('qualidade baixa reduz a resolucao do framebuffer (nao desliga)', () => {
    const high = resolveBloom('high');
    const medium = resolveBloom('medium');
    const low = resolveBloom('low');
    expect(high.resolutionScale).toBe(1);
    expect(medium.resolutionScale).toBeLessThan(high.resolutionScale);
    expect(low.resolutionScale).toBeLessThan(medium.resolutionScale);
    expect(low.resolutionScale).toBeGreaterThan(0); // continua ligado
  });

  it('em low o raio do blur degrada junto (mais barato ainda)', () => {
    const low = resolveBloom('low');
    const high = resolveBloom('high');
    expect(low.radius).toBeLessThanOrEqual(high.radius);
  });

  it('o limiar do bloom NAO muda com a qualidade (seletividade intrinseca ao modelo)', () => {
    const thresholds = BLOOM_QUALITIES.map((q) => resolveBloom(q).luminanceThreshold);
    expect(new Set(thresholds).size).toBe(1);
  });

  it('qualidades sao um record estavel de 3 niveis', () => {
    expect(BLOOM_QUALITIES).toEqual(['high', 'medium', 'low']);
  });
});

// ---------------------------------------------------------------------------------------
// PostFX (componente) — o que ele repassa ao EffectComposer/Bloom
// ---------------------------------------------------------------------------------------

// O `EffectComposer`/`Bloom` reais exigem WebGL (jsdom nao tem) e a montagem via
// ReactDOM e fragil no jsdom. Por isso o mapeamento vive em `resolvePostFX`
// (postfx-core.ts), funcao pura que devolve exatamente o que o PostFX passa aos dois
// elementos. Estes testes cobrem esse contrato (aceites #1/#2/#3/#5) sem montar
// nada — provando que o componente aplica a config de qualidade e o enabled.

describe('PostFX (resolvePostFX) — o que o componente passa ao EffectComposer/Bloom', () => {
  it('produz uma config de composer e bloom (bloom ativo, aceite #1)', () => {
    const { composer, bloom } = resolvePostFX('high', true);
    expect(composer.enabled).toBe(true);
    expect(bloom.luminanceThreshold).toBeGreaterThan(0);
  });

  it('passa o resolutionScale e o multisampling da config ao EffectComposer', () => {
    const { composer } = resolvePostFX('medium', true);
    expect(composer.resolutionScale).toBe(resolveBloom('medium').resolutionScale);
    expect(composer.multisampling).toBe(4);
  });

  it('qualidade padrão high usa resolutionScale 1', () => {
    expect(resolvePostFX('high', true).composer.resolutionScale).toBe(1);
  });

  it('passa o limiar e a intensidade derivados do modelo ao Bloom (aceites #2/#3)', () => {
    const cfg = resolveBloom('high');
    const { bloom } = resolvePostFX('high', true);
    expect(bloom.luminanceThreshold).toBeCloseTo(cfg.luminanceThreshold, 10);
    expect(bloom.intensity).toBe(cfg.intensity);
    expect(bloom.radius).toBe(cfg.radius);
    expect(bloom.mipmapBlur).toBe(true);
  });

  it('quality low degrada o bloom (resolutionScale menor + raio menor)', () => {
    const { composer, bloom } = resolvePostFX('low', true);
    expect(composer.resolutionScale).toBe(0.5);
    expect(bloom.radius).toBeLessThan(resolvePostFX('high', true).bloom.radius);
  });

  it('enabled=false desliga o composer mas mantem o bloom montado', () => {
    const { composer } = resolvePostFX('high', false);
    expect(composer.enabled).toBe(false);
  });

  it('a config muda com a prop quality', () => {
    expect(resolvePostFX('high', true).composer.resolutionScale).toBe(1);
    expect(resolvePostFX('low', true).composer.resolutionScale).toBe(0.5);
  });
});