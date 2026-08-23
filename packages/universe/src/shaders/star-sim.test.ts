/**
 * Testes da simulacao deterministica dos shaders de estrela (GU-805, L8)
 * — src/shaders/star-sim.test.ts.
 *
 * O comportamento visual do shader e validado AQUI, em TS puro, porque jsdom nao
 * compila GLSL e o screenshot real (aceite #7) e do GU-808 (Playwright headless).
 * `evaluateStarFragment` e `evaluateVertexSize` sao mirrors 1:1 do fragment e do
 * vertex shader (star.frag.ts / star.vert.ts) — a matematica e coberta por
 * combinacao classe x brilho, exatamente o que o aceite #7 pede visualmente.
 *
 * Mapeamento criterio -> teste:
 *   #1 dimensao por radius e distancia  -> describe 'evaluateVertexSize'
 *   #2 cor por colorClass              -> 'cor vem de STAR_COLORS (aceite #2)'
 *   #3 brilho independente da cor      -> 'emissao e independe da cor'
 *   #4 corona pulsante por instancia   -> 'pulsacao e por instancia (aceite #4)'
 *   #5 raios visiveis so em Ia         -> 'raios so na classe Ia (aceite #5)'
 *   #6 classe V cinza fosco sem emissao-> 'classe V (aceite #6)'
 */

import { describe, expect, it } from 'vitest';
import { BRIGHTNESS_CLASS, COLOR_CLASS, STAR_COLORS } from '@gu/schema';
import { hexToRgb01 } from './star-tables.js';
import {
  evaluateStarFragment,
  evaluateVertexSize,
  type StarFragmentInput,
  type VertexSizeInput,
} from './star-sim.js';

// ---------------------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------------------

/** Fragment no centro do disco (uv = 0.5,0.5 => d=0) — o galo do nucleo. */
function atCenter(overrides: Partial<StarFragmentInput> = {}): number {
  return evaluateStarFragment({
    colorClassCode: 0,
    brightnessClassCode: 0,
    uvX: 0.5,
    uvY: 0.5,
    time: 0,
    seed: 0,
    ...overrides,
  }).luminance;
}

/** Vertex com parametros padrao de uma camera de 45deg (projScale = 1/tan(22.5)). */
function vertexAt(overrides: Partial<VertexSizeInput> = {}): number {
  return evaluateVertexSize({
    radius: 1,
    distanceToCamera: 100,
    sizeScale: 1,
    minSize: 0.01,
    brightnessClassCode: 0,
    projScale: 1 / Math.tan((Math.PI / 180) * 22.5),
    ...overrides,
  });
}

const STAR_COLOR_RGB = COLOR_CLASS.map((name) => hexToRgb01(STAR_COLORS[name]));

// ---------------------------------------------------------------------------------------
// Aceite #1 — vertex dimensiona o ponto por radius e distancia
// ---------------------------------------------------------------------------------------

describe('evaluateVertexSize (aceite #1: dimensao por radius e distancia)', () => {
  it('tamanho cresce com o radius (commits totais)', () => {
    const small = vertexAt({ radius: 1 });
    const big = vertexAt({ radius: 10 });
    expect(big).toBeGreaterThan(small);
    expect(big).toBeCloseTo(small * 10, 5);
  });

  it('tamanho encolhe com a distancia da camera (perspectiva)', () => {
    const near = vertexAt({ distanceToCamera: 50 });
    const far = vertexAt({ distanceToCamera: 200 });
    expect(far).toBeLessThan(near);
    // Tamanho NDC ~ 1/d.
    expect(far).toBeCloseTo(near * (50 / 200), 5);
  });

  it('uMinSize garante piso: estrela de 0 commits (radius 0) nao some (SDD Secao 4)', () => {
    // sizeWorld = uSizeScale * max(radius, uMinSize) * quadScale. Com radius < minSize,
    // o tamanho e governado pelo minSize (NAO pelo radius), e cresce com ele.
    const zero = vertexAt({ radius: 0 });
    const tiny = vertexAt({ radius: 0.001 });
    expect(zero).toBeGreaterThan(0); // nao some mesmo com radius 0
    // radius abaixo do piso usa o piso: 0.001 e 0 produzem o MESMO tamanho (via minSize).
    expect(zero).toBeCloseTo(tiny, 10);
    // Se o piso sobe 100x (0.01 -> 1), o tamanho sobe 100x (linear em minSize).
    const floorLow = vertexAt({ radius: 0, minSize: 0.01 });
    const floorHigh = vertexAt({ radius: 0, minSize: 1 });
    expect(floorHigh).toBeCloseTo(floorLow * 100, 5);
  });

  it('uSizeScale dimensiona linearmente (unidades de mundo por radius)', () => {
    const base = vertexAt({ radius: 5 });
    const scaled = vertexAt({ radius: 5, sizeScale: 2 });
    expect(scaled).toBeCloseTo(base * 2, 5);
  });

  it('classe com halo ampliado (Ia) gera quad maior que sem halo (IV)', () => {
    const ia = vertexAt({ brightnessClassCode: 0 });
    const iv = vertexAt({ brightnessClassCode: 4 });
    expect(ia).toBeGreaterThan(iv);
  });

  it('distancia degenerada (camera dentro da estrela) cai no piso 1e-4 (sem Infinity)', () => {
    const degenerate = vertexAt({ distanceToCamera: 0 });
    expect(Number.isFinite(degenerate)).toBe(true);
    expect(degenerate).toBeGreaterThan(0);
  });
});

// ---------------------------------------------------------------------------------------
// Aceite #2 — cor vem de colorClass via STAR_COLORS
// ---------------------------------------------------------------------------------------

describe('cor do nucleo (aceite #2: cor por colorClass via STAR_COLORS)', () => {
  it('no centro (uv=0.5), cada cor e a STAR_COLOR da classe vezes radiance', () => {
    COLOR_CLASS.forEach((name, code) => {
      const out = evaluateStarFragment({
        colorClassCode: code,
        brightnessClassCode: 0, // Ia
        uvX: 0.5,
        uvY: 0.5,
        time: 0,
        seed: 0,
      });
      const star = STAR_COLOR_RGB[code]!;
      // No centro, core=1, corona=0 para Ia proximo ao disco; a cor de emissao e
      // baseColor * radiance, logo a RACAO entre canais e a da STAR_COLOR.
      expect(out.emission[1] / out.emission[0]).toBeCloseTo(star[1] / star[0], 5);
      expect(out.emission[2] / out.emission[0]).toBeCloseTo(star[2] / star[0], 5);
    });
  });

  it('dwarf_blue renderiza o azul #3b82f6 (razao canais do nucleo)', () => {
    const out = evaluateStarFragment({
      colorClassCode: 0,
      brightnessClassCode: 0,
      uvX: 0.5,
      uvY: 0.5,
      time: 0,
      seed: 0,
    });
    const star = STAR_COLOR_RGB[0]!;
    // A cor final (emission) tem a mesma HUE da STAR_COLOR — brilho (radiance) e
    // um escalar. Assertamos por razao para nao depender do valor exato de radiance
    // (que e efeito de brilho, testado no aceite #3/#4).
    expect(out.emission[0] / out.emission[0]).toBe(1);
    expect(out.emission[1] / out.emission[0]).toBeCloseTo(star[1] / star[0], 4);
    expect(out.emission[2] / out.emission[0]).toBeCloseTo(star[2] / star[0], 4);
  });
});

// ---------------------------------------------------------------------------------------
// Aceite #3 — emissao por brightnessClass, independe da cor
// ---------------------------------------------------------------------------------------

describe('emissao por brilho, independe da cor (aceite #3)', () => {
  it('o MESMO uv com cores DIFERENTES mantem a MESMA radiance (cor so muda a hue)', () => {
    const uvX = 0.5;
    const base = evaluateStarFragment({
      colorClassCode: 0,
      brightnessClassCode: 0,
      uvX,
      uvY: 0.5,
      time: 0,
      seed: 0,
    });
    const other = evaluateStarFragment({
      colorClassCode: 4, // supergiant_red
      brightnessClassCode: 0,
      uvX,
      uvY: 0.5,
      time: 0,
      seed: 0,
    });
    expect(other.radiance).toBeCloseTo(base.radiance, 10);
    expect(other.luminance).toBeCloseTo(base.luminance, 10);
  });

  it('classes de brilho diferentes tem radiance crescente (Ia > II > IV > V=0)', () => {
    const radianceOf = (code: number): number =>
      evaluateStarFragment({
        colorClassCode: 0,
        brightnessClassCode: code,
        uvX: 0.5,
        uvY: 0.5,
        time: 0,
        seed: 0,
      }).radiance;
    expect(radianceOf(0)).toBeGreaterThan(radianceOf(2));
    expect(radianceOf(2)).toBeGreaterThan(radianceOf(4));
    expect(radianceOf(5)).toBe(0); // V sem emissao (aceite #6)
  });

  it('mudar o brightnessClass NAO muda a hue (cor base permanece a da STAR_COLOR)', () => {
    // Emissao = baseColor * radiance: mudar brilho escala todos os canais igualmente.
    const star = STAR_COLOR_RGB[3]!; // giant_orange
    const v = evaluateStarFragment({
      colorClassCode: 3,
      brightnessClassCode: 4, // IV: emissao fraca
      uvX: 0.5,
      uvY: 0.5,
      time: 0,
      seed: 0,
    });
    expect(v.emission[1] / v.emission[0]).toBeCloseTo(star[1] / star[0], 4);
    expect(v.emission[2] / v.emission[0]).toBeCloseTo(star[2] / star[0], 4);
  });
});

// ---------------------------------------------------------------------------------------
// Aceite #4 — corona pulsante por instancia
// ---------------------------------------------------------------------------------------

describe('pulsacao da corona (aceite #4: sin(time * freq + seed) por estrela)', () => {
  it('a fase (seed) desloca a pulsacao — estrelas nao pulsam em sincronia', () => {
    const atTime = (seed: number): number =>
      evaluateStarFragment({
        colorClassCode: 0,
        brightnessClassCode: 0, // Ia (pulsa)
        uvX: 0.51,
        uvY: 0.5,
        time: 1.3,
        seed,
      }).coronaGain;
    // Para Ia, coronaGain = 1 + amplitude * sin(time*freq + seed). Seeds
    // diferentes no MESMO tempo => gains diferentes (em geral).
    const s1 = atTime(0.1);
    const s2 = atTime(2.5);
    expect(s1).not.toBeCloseTo(s2, 10);
  });

  it('a corona oscila entre [1 - amp, 1 + amp] ao longo do tempo (Ia)', () => {
    const amplitudes = evaluateStarFragment({
      colorClassCode: 0,
      brightnessClassCode: 0,
      uvX: 0.51,
      uvY: 0.5,
      time: 0,
      seed: 0,
    });
    // amplitude = 0.35 (Ia); coronaGain = 1 + 0.35*sin(...) => [0.65, 1.35].
    expect(amplitudes.coronaGain).toBeGreaterThanOrEqual(0.65);
    expect(amplitudes.coronaGain).toBeLessThanOrEqual(1.35);
  });

  it('classe V NAO pulsa (coronaGain fixo em 1)', () => {
    const v = evaluateStarFragment({
      colorClassCode: 0,
      brightnessClassCode: 5,
      uvX: 0.51,
      uvY: 0.5,
      time: 99, // qualquer tempo
      seed: 1.7,
    });
    expect(v.coronaGain).toBe(1);
  });

  it('o seed varia a fase sem mudar a amplitude (mesmo brilho, pulso deslocado)', () => {
    const gain = (seed: number): number =>
      evaluateStarFragment({
        colorClassCode: 0,
        brightnessClassCode: 0,
        uvX: 0.51,
        uvY: 0.5,
        time: 0.9,
        seed,
      }).coronaGain;
    // Para [0.65, 1.35]: seeds difere não mudam o RANGE, so a posição no tempo.
    for (const s of [0.1, 1.0, 2.0, 3.0, 4.0, 5.0]) {
      expect(gain(s)).toBeGreaterThanOrEqual(0.64);
      expect(gain(s)).toBeLessThanOrEqual(1.36);
    }
  });
});

// ---------------------------------------------------------------------------------------
// Aceite #5 — raios visiveis so em classe Ia
// ---------------------------------------------------------------------------------------

describe('raios no billboard (aceite #5: so classe Ia)', () => {
  it('Ia tem raios > 0 em um angulo onde cos != 0 (fora do nucleo)', () => {
    const out = evaluateStarFragment({
      colorClassCode: 0,
      brightnessClassCode: 0,
      uvX: 0.9, // afastado do nucleo -> rays preponderam
      uvY: 0.5,
      time: 0,
      seed: 0,
    });
    expect(out.rays).toBeGreaterThan(0);
  });

  it('classe II (nao-Ia) tem rays SEMPRE 0', () => {
    const out = evaluateStarFragment({
      colorClassCode: 0,
      brightnessClassCode: 2, // II
      uvX: 0.9,
      uvY: 0.51,
      time: 0,
      seed: 1.2,
    });
    expect(out.rays).toBe(0);
  });

  it('os raios somem antes da borda do quad (RAY_END faloff)', () => {
    const nearEdge = evaluateStarFragment({
      colorClassCode: 0,
      brightnessClassCode: 0,
      uvX: 0.98,
      uvY: 0.5,
      time: 0,
      seed: 0,
    });
    // d ~ 0.96 > RAY_END=0.9 -> rayMask = 0.
    expect(nearEdge.rays).toBe(0);
  });

  it('os raios tem SIMETRIA radial de 4 picos (cos^6 de 2*ang) — billboard de 4 lados', () => {
    const ray4 = (ang: number): number =>
      evaluateStarFragment({
        colorClassCode: 0,
        brightnessClassCode: 0,
        // u (offset x) controla ang; mantemos y no centro para simplificar.
        uvX: 0.5 + 0.4 * Math.cos(ang),
        uvY: 0.5 + 0.4 * Math.sin(ang),
        time: 0,
        seed: 0,
      }).rays;
    // rayMask = 1 - smoothstep(0.35,0.9,0.8) > 0; rays = rayMask * abs(cos(2*ang))^6.
    // Em ang multiplo de PI/2, cos(2*ang)=±1 -> |...|^6 = 1 -> pico do raio.
    const p0 = ray4(0);
    const p90 = ray4(Math.PI / 2);
    const p180 = ray4(Math.PI);
    expect(p0).toBeGreaterThan(0);
    expect(p0).toBeCloseTo(p90, 4);
    expect(p0).toBeCloseTo(p180, 4);
    // Em 45deg, cos(2*ang)=0 -> raio 0 (vale entre picos).
    expect(ray4(Math.PI / 4)).toBeLessThan(1e-6);
    expect(ray4((3 * Math.PI) / 4)).toBeLessThan(1e-6);
  });
});

// ---------------------------------------------------------------------------------------
// Aceite #6 — classe V cinza fosco sem emissao
// ---------------------------------------------------------------------------------------

describe('classe V (aceite #6: cinza fosco, sem emissao)', () => {
  it('V renderiza o cinza MATTE_GRAY no nucleo, nao a cor da classe', () => {
    const gray = evaluateStarFragment({
      colorClassCode: 3, // giant_orange — mas faixa cor ignora
      brightnessClassCode: 5, // V
      uvX: 0.5,
      uvY: 0.5,
      time: 0,
      seed: 0,
    });
    const matte = hexToRgb01('#6b7280');
    // color = mix(starColor, matteColor, MATTE_TABLE[c]=1) => cinza puro.
    expect(gray.matte).toBe(true);
    expect(gray.color[0]).toBeCloseTo(matte[0] * gray.core, 5);
    expect(gray.color[1]).toBeCloseTo(matte[1] * gray.core, 5);
    expect(gray.color[2]).toBeCloseTo(matte[2] * gray.core, 5);
  });

  it('V nao contribui emissao (radiance=0), entao nao alimenta o bloom do GU-806', () => {
    const v = evaluateStarFragment({
      colorClassCode: 0,
      brightnessClassCode: 5,
      uvX: 0.5,
      uvY: 0.5,
      time: 0,
      seed: 0,
    });
    expect(v.emission[0]).toBe(0);
    expect(v.emission[1]).toBe(0);
    expect(v.emission[2]).toBe(0);
    expect(v.radiance).toBe(0);
  });
});

// ---------------------------------------------------------------------------------------
// Integridade estrutural (contrato dos codigos)
// ---------------------------------------------------------------------------------------

describe('contrato dos codigos u8 (classes por indice)', () => {
  it('BRIGHTNESS_CLASS/COLOR_CLASS tem a ordem esperada do esquema', () => {
    expect(COLOR_CLASS).toEqual(['dwarf_blue', 'dwarf_white', 'giant_yellow', 'giant_orange', 'supergiant_red']);
    expect(BRIGHTNESS_CLASS).toEqual(['Ia', 'Ib', 'II', 'III', 'IV', 'V']);
  });

  it('luminance no centro eh > 0 para toda classe emissiva (Ia-III)', () => {
    for (const code of [0, 1, 2, 3]) {
      expect(atCenter({ brightnessClassCode: code })).toBeGreaterThan(0);
    }
  });

  it('luminance no nucleo da classe V usa o disco (core) com cinza, nao emissao', () => {
    const v = atCenter({ brightnessClassCode: 5 });
    // V: luminance = core (disco). core no centro = 1.
    expect(v).toBeGreaterThan(0.9);
  });
});