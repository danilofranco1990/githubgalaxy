import { describe, expect, it } from 'vitest';
import {
  DEEP_SPACE_MAX_HEX,
  DEEP_SPACE_MIN_HEX,
  deepSpaceGradient,
  generateBackgroundStars,
  generateMilkyWay,
  hexToLinearRGB,
} from './skybox-data';

describe('deepSpaceGradient (criterio 3: #0a0a0f -> #050510 no eixo Z)', () => {
  const c0 = deepSpaceGradient(0);
  const c1 = deepSpaceGradient(1);

  it('t=0 e o extremo escuro #050510 em espaco linear', () => {
    expect(c0.r).toBeCloseTo(0.001518, 5);
    expect(c0.g).toBeCloseTo(0.001518, 5);
    expect(c0.b).toBeCloseTo(0.005182, 5);
  });

  it('t=1 e o extremo claro #0a0a0f em espaco linear', () => {
    expect(c1.r).toBeCloseTo(0.003035, 5);
    expect(c1.g).toBeCloseTo(0.003035, 5);
    expect(c1.b).toBeCloseTo(0.004777, 5);
  });

  it('interpola linearmente entre os extremos', () => {
    const c05 = deepSpaceGradient(0.5);
    expect(c05.r).toBeCloseTo((c0.r + c1.r) / 2, 10);
    expect(c05.g).toBeCloseTo((c0.g + c1.g) / 2, 10);
    expect(c05.b).toBeCloseTo((c0.b + c1.b) / 2, 10);
  });

  it('clampa fora do intervalo [0,1]', () => {
    expect(deepSpaceGradient(-1)).toEqual(c0);
    expect(deepSpaceGradient(2)).toEqual(c1);
  });

  it('hexToLinearRGB esta em espaco linear (5/255 < 0.04045 usa o ramo /12.92)', () => {
    const c = hexToLinearRGB(0x050510);
    expect(c.r).toBeCloseTo(0.001518, 5);
    expect(c.b).toBeCloseTo(0.005182, 5);
  });
});

describe('generateBackgroundStars (criterio 2: estrelas de fundo procedurais)', () => {
  const count = 512;
  const rMin = 10;
  const rMax = 20;

  it('mesma seed produz exatamente os mesmos arrays (determinismo)', () => {
    const a = generateBackgroundStars(count, 42, rMin, rMax);
    const b = generateBackgroundStars(count, 42, rMin, rMax);
    expect(a.positions).toEqual(b.positions);
    expect(a.sizes).toEqual(b.sizes);
  });

  it('seed diferente produz arrays diferentes', () => {
    const a = generateBackgroundStars(count, 42, rMin, rMax);
    const b = generateBackgroundStars(count, 43, rMin, rMax);
    expect(a.positions).not.toEqual(b.positions);
  });

  it('tamanhos corretos: count*3 posicoes e count tamanhos', () => {
    const a = generateBackgroundStars(count, 42, rMin, rMax);
    expect(a.positions.length).toBe(count * 3);
    expect(a.sizes.length).toBe(count);
  });

  it('todas as estrelas ficam na casca esferica [rMin, rMax]', () => {
    const a = generateBackgroundStars(count, 42, rMin, rMax);
    for (let i = 0; i < count; i++) {
      const x = a.positions[i * 3]!;
      const y = a.positions[i * 3 + 1]!;
      const z = a.positions[i * 3 + 2]!;
      const norm = Math.hypot(x, y, z);
      expect(norm).toBeGreaterThanOrEqual(rMin - 1e-4);
      expect(norm).toBeLessThanOrEqual(rMax + 1e-4);
    }
  });

  it('tamanhos variam dentro do intervalo esperado (1-4 px)', () => {
    const a = generateBackgroundStars(count, 42, rMin, rMax);
    for (let i = 0; i < count; i++) {
      expect(a.sizes[i]!).toBeGreaterThanOrEqual(1);
      expect(a.sizes[i]!).toBeLessThanOrEqual(4);
    }
  });
});

describe('generateMilkyWay (criterio 4: banda com distribuicao gaussiana no Y sobre o plano XZ)', () => {
  const count = 4096;
  const radius = 100;
  const sigma = 5;

  it('mesma seed produz exatamente os mesmos arrays (determinismo)', () => {
    const a = generateMilkyWay(count, 7, radius, sigma);
    const b = generateMilkyWay(count, 7, radius, sigma);
    expect(a.positions).toEqual(b.positions);
    expect(a.colors).toEqual(b.colors);
  });

  it('seed diferente produz arrays diferentes', () => {
    const a = generateMilkyWay(count, 7, radius, sigma);
    const b = generateMilkyWay(count, 8, radius, sigma);
    expect(a.positions).not.toEqual(b.positions);
  });

  it('tamanhos corretos: count*3 posicoes/cores e count tamanhos', () => {
    const a = generateMilkyWay(count, 7, radius, sigma);
    expect(a.positions.length).toBe(count * 3);
    expect(a.colors.length).toBe(count * 3);
    expect(a.sizes.length).toBe(count);
  });

  it('y segue gaussiana centrada em 0 com desvio ~ sigma (plano XZ => gaussiana no Y)', () => {
    const a = generateMilkyWay(count, 7, radius, sigma);
    let sumY = 0;
    let sumY2 = 0;
    for (let i = 0; i < count; i++) {
      const y = a.positions[i * 3 + 1]!;
      sumY += y;
      sumY2 += y * y;
    }
    const mean = sumY / count;
    const variance = sumY2 / count - mean * mean;
    expect(mean).toBeCloseTo(0, 0); // |mean| < 0.5 (SE ~ 0.08 em 4096 amostras)
    expect(Math.sqrt(variance)).toBeCloseTo(sigma, 0); // desvio ~ 5 dentro de 0.5
  });

  it('x/z ficam dentro do disco de raio dado', () => {
    const a = generateMilkyWay(count, 7, radius, sigma);
    for (let i = 0; i < count; i++) {
      const x = a.positions[i * 3]!;
      const z = a.positions[i * 3 + 2]!;
      expect(Math.hypot(x, z)).toBeLessThanOrEqual(radius + 1e-4);
    }
  });

  it('cores estao em espaco linear (nunca acima de 1)', () => {
    const a = generateMilkyWay(count, 7, radius, sigma);
    for (let i = 0; i < a.colors.length; i++) {
      expect(a.colors[i]!).toBeGreaterThanOrEqual(0);
      expect(a.colors[i]!).toBeLessThanOrEqual(1);
    }
  });
});

describe('extremos do gradiente batem com os hex da SDD (Regra 2: fonte unica)', () => {
  it('DEEP_SPACE_MIN_HEX e #050510 e DEEP_SPACE_MAX_HEX e #0a0a0f', () => {
    expect(DEEP_SPACE_MIN_HEX).toBe(0x050510);
    expect(DEEP_SPACE_MAX_HEX).toBe(0x0a0a0f);
  });
});