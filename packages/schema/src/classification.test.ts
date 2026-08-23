/**
 * Testes de `classification.ts` (GU-003). Valores derivados literalmente das tabelas do
 * SDD: Secao 3 (classificacao estelar / cor) e Secao 4 (sistema de brilho).
 *
 * `riskNote` da task: erro de fronteira aqui reclassifica milhoes de estrelas de uma vez —
 * por isso as fronteiras sao testadas explicitamente, nao so via `it.each` de amostragem.
 */
import { describe, expect, it } from 'vitest';
import { brightnessClass, colorClass, starRadius } from './classification.js';

describe('colorClass — SDD Secao 3', () => {
  // <100 dwarf_blue, 100-499 dwarf_white, 500-1999 giant_yellow, 2000-9999 giant_orange,
  // >=10000 supergiant_red
  it.each([
    [0, 'dwarf_blue'],
    [1, 'dwarf_blue'],
    [99, 'dwarf_blue'],
    [100, 'dwarf_white'],
    [250, 'dwarf_white'],
    [499, 'dwarf_white'],
    [500, 'giant_yellow'],
    [1000, 'giant_yellow'],
    [1999, 'giant_yellow'],
    [2000, 'giant_orange'],
    [5000, 'giant_orange'],
    [9999, 'giant_orange'],
    [10000, 'supergiant_red'],
    [1_000_000, 'supergiant_red'],
  ] as const)('colorClass(%i) === %s', (commitsTotal, expected) => {
    expect(colorClass(commitsTotal)).toBe(expected);
  });

  // Criterio 5 da task: TODOS os pares de fronteira, explicitos (nao so cobertos pelo
  // it.each acima — este bloco existe para que a intencao da fronteira nao dependa de
  // alguem ler a tabela inteira).
  it('fronteira 99/100: dwarf_blue -> dwarf_white', () => {
    expect(colorClass(99)).toBe('dwarf_blue');
    expect(colorClass(100)).toBe('dwarf_white');
  });

  it('fronteira 499/500: dwarf_white -> giant_yellow', () => {
    expect(colorClass(499)).toBe('dwarf_white');
    expect(colorClass(500)).toBe('giant_yellow');
  });

  it('fronteira 1999/2000: giant_yellow -> giant_orange', () => {
    expect(colorClass(1999)).toBe('giant_yellow');
    expect(colorClass(2000)).toBe('giant_orange');
  });

  it('fronteira 9999/10000: giant_orange -> supergiant_red', () => {
    expect(colorClass(9999)).toBe('giant_orange');
    expect(colorClass(10000)).toBe('supergiant_red');
  });
});

describe('brightnessClass — SDD Secao 4', () => {
  // >=500 Ia, 200-499 Ib, 50-199 II, 10-49 III, 1-9 IV, 0 V
  it.each([
    [0, 'V'],
    [1, 'IV'],
    [5, 'IV'],
    [9, 'IV'],
    [10, 'III'],
    [30, 'III'],
    [49, 'III'],
    [50, 'II'],
    [100, 'II'],
    [199, 'II'],
    [200, 'Ib'],
    [300, 'Ib'],
    [499, 'Ib'],
    [500, 'Ia'],
    [50_000, 'Ia'],
  ] as const)('brightnessClass(%i) === %s', (commits12m, expected) => {
    expect(brightnessClass(commits12m)).toBe(expected);
  });

  // Criterio 5 da task: TODOS os pares de fronteira, explicitos.
  it('fronteira 0/1: V -> IV', () => {
    expect(brightnessClass(0)).toBe('V');
    expect(brightnessClass(1)).toBe('IV');
  });

  it('fronteira 9/10: IV -> III', () => {
    expect(brightnessClass(9)).toBe('IV');
    expect(brightnessClass(10)).toBe('III');
  });

  it('fronteira 49/50: III -> II', () => {
    expect(brightnessClass(49)).toBe('III');
    expect(brightnessClass(50)).toBe('II');
  });

  it('fronteira 199/200: II -> Ib', () => {
    expect(brightnessClass(199)).toBe('II');
    expect(brightnessClass(200)).toBe('Ib');
  });

  it('fronteira 499/500: Ib -> Ia', () => {
    expect(brightnessClass(499)).toBe('Ib');
    expect(brightnessClass(500)).toBe('Ia');
  });
});

describe('independencia entre cor e brilho (SDD Secao 4, exemplo literal)', () => {
  it('supergigante vermelha (10k+ commits totais) pode estar apagada: colorClass supergiant_red com brightnessClass V no mesmo dev', () => {
    expect(colorClass(10000)).toBe('supergiant_red');
    expect(brightnessClass(0)).toBe('V');
  });

  it('ana azul (commits totais baixos) pode estar em supernova: colorClass dwarf_blue com brightnessClass Ia no mesmo dev', () => {
    expect(colorClass(50)).toBe('dwarf_blue');
    expect(brightnessClass(500)).toBe('Ia');
  });
});

describe('starRadius', () => {
  it('e Math.sqrt(commitsTotal)', () => {
    expect(starRadius(0)).toBe(0);
    expect(starRadius(1)).toBe(1);
    expect(starRadius(4)).toBe(2);
    expect(starRadius(100)).toBe(10);
    expect(starRadius(10000)).toBe(100);
  });
});

describe('pureza: determinismo (mesma entrada, sempre a mesma saida)', () => {
  it('chamadas repetidas com o mesmo argumento produzem o mesmo resultado', () => {
    expect(colorClass(1234)).toBe(colorClass(1234));
    expect(brightnessClass(42)).toBe(brightnessClass(42));
    expect(starRadius(81)).toBe(starRadius(81));
  });
});

describe('entradas fora do dominio do spec — comportamento MEDIDO, nao contrato', () => {
  // O SDD nao diz o que fazer com negativo/NaN/Infinity/nao-inteiro. As funcoes nao
  // validam essas entradas (o criterio de aceite nao pede validacao); este bloco documenta
  // o que o codigo faz de fato, para que a decisao implicita fique visivel e testada.
  it('commitsTotal negativo cai no primeiro ramo (< 100) de colorClass', () => {
    expect(colorClass(-5)).toBe('dwarf_blue');
  });

  it('commits12m negativo cai no ultimo ramo (0) de brightnessClass', () => {
    expect(brightnessClass(-5)).toBe('V');
  });

  it('NaN: toda comparacao </>= com NaN e falsa, entao o resultado e o ultimo ramo da cadeia', () => {
    expect(colorClass(NaN)).toBe('supergiant_red');
    expect(brightnessClass(NaN)).toBe('V');
    expect(starRadius(NaN)).toBeNaN();
  });

  it('Infinity e tratado como o maior valor possivel em ambas as classificacoes', () => {
    expect(colorClass(Infinity)).toBe('supergiant_red');
    expect(brightnessClass(Infinity)).toBe('Ia');
    expect(starRadius(Infinity)).toBe(Infinity);
  });

  it('starRadius de commitsTotal negativo e NaN (Math.sqrt de numero negativo)', () => {
    expect(starRadius(-1)).toBeNaN();
  });

  it('valor nao-inteiro nao e arredondado antes de classificar', () => {
    expect(colorClass(99.9)).toBe('dwarf_blue');
    expect(colorClass(100.1)).toBe('dwarf_white');
    expect(starRadius(2)).toBeCloseTo(Math.SQRT2);
  });
});
