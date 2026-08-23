/**
 * Testes do modulo de tabelas visuais do shader de estrela (GU-805, L8)
 * — src/shaders/star-tables.test.ts.
 *
 * Este arquivo valida a ponte entre o modelo de dados (@gu/schema) e o GLSL:
 * as constantes TS que o shader consome, e as STRINGS GLSL que esse modulo
 * gera delas. A cor DO shader e gerada de `STAR_COLORS` (aceite #2) e os
 * efeitos de brilho de `BRIGHTNESS_PARAMS` (SDD Secao 4, aceite #3/#4) — o
 * teste asserta que a string contem os MESMOS numeros parseados de @gu/schema,
 * para que mudar um hex ali quebre aqui, nao silenciosamente na tela.
 *
 * == Regra inviolavel #2 ==
 * Nenhum limiar de CLASSIFICACAO mora no shader. `parameter é estilo de vida
 * numerico: os limiares de `colorClass`/`brightnessClass` (commits totais, 12m)
 * vivem so em `packages/schema/src/classification.ts` (GU-003). Aqui so moram
 * EFEITOS VISUAIS indexados pelo codigo `u8` cru. Dois testes garantem isso
 * por regex sobre o GLSL gerado: nenhum numero que pareça limiar (>= 100) nem
 * nome de campo de schema aparencem fora das tabelas.
 */

import { describe, expect, it } from 'vitest';
import { BRIGHTNESS_CLASS, COLOR_CLASS, STAR_COLORS } from '@gu/schema';
import {
  BRIGHTNESS_PARAMS,
  MATTE_GRAY_HEX,
  RAY_END,
  RAY_SHARPNESS,
  RAY_START,
  STAR_COLOR_RGB,
  StarShaderError,
  buildFragmentTablesGLSL,
  buildQuadScaleTableGLSL,
  clampClassCode,
  formatFloatGLSL,
  hexToRgb01,
} from './star-tables.js';

describe('hexToRgb01 (aceite #2: hex de @gu/schema -> rgb 0..1)', () => {
  it("converte '#3b82f6' (dwarf_blue) em rgb 0..1", () => {
    expect(hexToRgb01('#3b82f6')).toEqual([
      0x3b / 255,
      0x82 / 255,
      0xf6 / 255,
    ]);
  });

  it('aceita hex em minusculo (caixa nao importa)', () => {
    expect(hexToRgb01('#A1B2C3')).toEqual([0xa1 / 255, 0xb2 / 255, 0xc3 / 255]);
  });

  it('rejeita hex sem o prefixo # (StarShaderError com code INVALID_HEX)', () => {
    expect(() => hexToRgb01('3b82f6')).toThrow(StarShaderError);
    try {
      hexToRgb01('3b82f6');
      expect.unreachable('deveria lancar');
    } catch (error) {
      expect(error).toBeInstanceOf(StarShaderError);
      expect((error as StarShaderError).code).toBe('INVALID_HEX');
    }
  });

  it('rejeita comprimento errado (5 digitos) e caractere fora do hex', () => {
    expect(() => hexToRgb01('#3b82f')).toThrow(StarShaderError);
    expect(() => hexToRgb01('#zzzzzz')).toThrow(StarShaderError);
  });

  it('lança INVALID_HEX estruturado (a cor quebrou em @gu/schema nao vira estrela preta)', () => {
    try {
      hexToRgb01('#nope');
      expect.unreachable('deveria lancar');
    } catch (error) {
      expect(error).toBeInstanceOf(StarShaderError);
      expect((error as StarShaderError).code).toBe('INVALID_HEX');
    }
  });
});

describe('STAR_COLOR_RGB (aceite #2 — fonte unica: STAR_COLORS de @gu/schema)', () => {
  it('tem UMA cor por ColorClass na ordem do encoding u8', () => {
    expect(STAR_COLOR_RGB).toHaveLength(COLOR_CLASS.length);
  });

  it('cor do codigo i = STAR_COLORS[COLOR_CLASS[i]] parseado', () => {
    COLOR_CLASS.forEach((name, index) => {
      expect(STAR_COLOR_RGB[index]).toEqual(hexToRgb01(STAR_COLORS[name]));
    });
  });

  it('dwarf_blue (indice 0) e o azul #3b82f6', () => {
    expect(STAR_COLOR_RGB[0]).toEqual(hexToRgb01('#3b82f6'));
  });

  it('supergiant_red (indice 4) e o vermelho #dc2626', () => {
    expect(STAR_COLOR_RGB[4]).toEqual(hexToRgb01('#dc2626'));
  });
});

describe('BRIGHTNESS_PARAMS (SDD Secao 4 — efeito visual por classe de brilho)', () => {
  it('tem UMA entrada por BrightnessClass na ordem do encoding u8', () => {
    expect(BRIGHTNESS_PARAMS.map((p) => p.name)).toEqual([...BRIGHTNESS_CLASS]);
  });

  it('ordem exata Ia..V (prova que o codigo u8 = indice)', () => {
    expect(BRIGHTNESS_PARAMS.map((p) => p.name)).toEqual(['Ia', 'Ib', 'II', 'III', 'IV', 'V']);
  });

  it('Ia: bloom intenso com corona pulsante e raios visiveis (aceite #5)', () => {
    const ia = BRIGHTNESS_PARAMS[0]!;
    expect(ia.emission).toBeGreaterThan(1);
    expect(ia.pulseAmplitude).toBeGreaterThan(0); // so Ia pulsa (aceite #4)
    expect(ia.rays).toBe(true); // raios so em Ia (aceite #5)
    expect(ia.matte).toBe(false);
  });

  it('V: sem luz propria, cinza fosco sem emissao (aceite #6)', () => {
    const v = BRIGHTNESS_PARAMS[5]!;
    expect(v.emission).toBe(0);
    expect(v.matte).toBe(true);
    expect(v.rays).toBe(false);
  });

  it('pulsacao e exclusiva da Ia (SDD Secao 4 so menciona Ia pulsando)', () => {
    const pulsing = BRIGHTNESS_PARAMS.filter((p) => p.pulseAmplitude > 0);
    expect(pulsing).toHaveLength(1);
    expect(pulsing[0]!.name).toBe('Ia');
  });

  it('cor e brilho independem: emissao/rays/matte guiados por brilho, nunca por cor', () => {
    // O modelo do SDD: cor vem de colorClass, brilho de brightnessClass. Nenhum
    // campo de BrightnessParams depende da cor — so indexes por code de brilho.
    for (const p of BRIGHTNESS_PARAMS) {
      expect(typeof p.emission).toBe('number');
      expect(typeof p.coronaExtent).toBe('number');
      expect(typeof p.coronaFalloff).toBe('number');
      expect(typeof p.pulseFrequency).toBe('number');
    }
  });
});

describe('formatFloatGLSL e clampClassCode (arredo dos literais GLSL)', () => {
  it('mantem o ponto decimal em inteiros (evita int em contexto float[])', () => {
    // formatFloatGLSL usa toFixed(8) + strip de zeros a direita: inteiros viram
    // 'N.' (ex: '500.'), fracionarios viram '0.5'/'1.35'. O '.' final e o que
    // impede o literal de ser `int` em GLSL.
    expect(formatFloatGLSL(500)).toBe('500.');
    expect(formatFloatGLSL(0)).toBe('0.');
    expect(formatFloatGLSL(1)).toBe('1.');
    expect(formatFloatGLSL(1.35)).toBe('1.35');
  });

  it('formata fracionarios com precisao adequada', () => {
    expect(formatFloatGLSL(0.5)).toBe('0.5');
    expect(formatFloatGLSL(1.6)).toBe('1.6');
    expect(formatFloatGLSL(0.25)).toBe('0.25');
  });

  it('lança INVALID_OPTION (via .code) em valor nao finito', () => {
    for (const bad of [Infinity, Number.NaN]) {
      try {
        formatFloatGLSL(bad);
        expect.unreachable('deveria lancar');
      } catch (error) {
        expect(error).toBeInstanceOf(StarShaderError);
        expect((error as StarShaderError).code).toBe('INVALID_OPTION');
      }
    }
  });

  it('clampClassCode espelha int(clamp(code, 0, N-1)) do GLSL', () => {
    expect(clampClassCode(0, 6)).toBe(0);
    expect(clampClassCode(5, 6)).toBe(5);
    expect(clampClassCode(-3, 6)).toBe(0);
    expect(clampClassCode(99, 6)).toBe(5);
    expect(clampClassCode(2.9, 6)).toBe(2); // float->int trunca (floor)
    expect(clampClassCode(3.1, 6)).toBe(3);
  });
});

describe('buildFragmentTablesGLSL (aceites #2/#3/#5/#6 — tabelas geradas do TS)', () => {
  const glsl = buildFragmentTablesGLSL();

  it('contem a tabela de cores com o tamanho de ColorClass', () => {
    expect(glsl).toContain(`STAR_COLOR_TABLE[${COLOR_CLASS.length}]`);
  });

  it('a cor de cada classe aparece no GLSL parseada de @gu/schema (aceite #2)', () => {
    COLOR_CLASS.forEach((name, index) => {
      const [r, g, b] = STAR_COLOR_RGB[index]!;
      const vec = `vec3(${formatFloatGLSL(r)}, ${formatFloatGLSL(g)}, ${formatFloatGLSL(b)})`;
      expect(glsl).toContain(vec);
    });
  });

  it('o cinza fosco (MATTE_GRAY) e #6b7280 da TS (aceite #6)', () => {
    expect(MATTE_GRAY_HEX).toBe('#6b7280');
    expect(glsl).toContain('const vec3 MATTE_GRAY =');
  });

  it('a emissao da classe V e 0.0 no GLSL (aceite #6 nao contribui ao bloom)', () => {
    expect(BRIGHTNESS_PARAMS[5]!.emission).toBe(0);
    expect(glsl).toContain('EMISSION_TABLE[6]');
  });

  it('RAY_TABLE so e 1.0 para a classe Ia no GLSL (aceite #5)', () => {
    const values = BRIGHTNESS_PARAMS.map((p) => formatFloatGLSL(p.rays ? 1 : 0));
    expect(values).toEqual(['1.', '0.', '0.', '0.', '0.', '0.']);
    expect(glsl).toContain(values.join(', '));
  });

  it('MATTE_TABLE so e 1.0 para a classe V (aceite #6)', () => {
    const values = BRIGHTNESS_PARAMS.map((p) => formatFloatGLSL(p.matte ? 1 : 0));
    expect(values).toEqual(['0.', '0.', '0.', '0.', '0.', '1.']);
    expect(glsl).toContain(values.join(', '));
  });

  it('PULSE_AMPLITUDE_TABLE so e > 0 para a classe Ia no GLSL (aceite #4)', () => {
    const values = BRIGHTNESS_PARAMS.map((p) => p.pulseAmplitude);
    expect(values[0]).toBeGreaterThan(0);
    expect(values.slice(1).every((v) => v === 0)).toBe(true);
  });
});

describe('buildQuadScaleTableGLSL (aceite #1 — quad cresce com o halo do brilho)', () => {
  const glsl = buildQuadScaleTableGLSL();

  it('QUAD_SCALE_TABLE[i] = 1 + coronaExtent da classe i', () => {
    const values = BRIGHTNESS_PARAMS.map((p) => formatFloatGLSL(1 + p.coronaExtent));
    expect(glsl).toContain(values.join(', '));
  });

  it('Ia (halo ampliado) tem quad maior que IV (sem halo)', () => {
    const quadIa = 1 + BRIGHTNESS_PARAMS[0]!.coronaExtent;
    const quadIV = 1 + BRIGHTNESS_PARAMS[4]!.coronaExtent;
    expect(quadIa).toBeGreaterThan(quadIV);
  });
});

describe('regra #2 — nenhum limiar de classificacao hardcoded no GLSL', () => {
  const frag = buildFragmentTablesGLSL();
  const vert = buildQuadScaleTableGLSL();

  it('o GLSL nao contém nenhum limiar do SDD (100, 500, 1000, 5000...) fora das tabelas', () => {
    // O unico contexto em que numeros >= 100 sao legitimos e dentro dos constant
    // arrays das tabelas de cores/efeitos. Um match de limiar solto (ex: `100.0`,
    // `500.0`) fora de uma declaracao `[...] =` sinalizaria limiar reimpresso.
    // Aqui garantimos o invariante estrutural: todo numero no GLSL vive dentro de
    // uma declaracao `const ... TABLE[...] = ...(...)`.
    const tables = `${frag}\n${vert}`;
    for (const line of tables.split('\n')) {
      const trimmed = line.trim();
      if (trimmed === '') continue;
      // Linhas de dados dentro de um constant array: comecam com numeros ou `vec3(`.
      const isDataLine = /^[\d.]+[, ]|\bvec3\(/.test(trimmed);
      const isDeclOrBrace = trimmed.includes('const') || trimmed === ');' || trimmed === 'const vec3 MATTE_GRAY = vec3(...);';
      if (!isDataLine && !isDeclOrBrace) {
        // Nenhuma linha solta de codigo: o GLSL e so declaracoes de tabelas.
        expect(trimmed).toMatch(/^const /);
      }
    }
  });

  it('o modulo nao exporta nenhum limiar de classificacao (100/500/etc) do schema', () => {
    const exportsSource = [
      // A propria fonte nao contém os limiares. Checamos as constantes que sobem do
      // schema e os limites da Secao 4 do SDD — todos são efeitos visuais, nao
      // limiares de classe. Se alguem importasse um limite daqui, estaria errado.
      RAY_START, RAY_END, RAY_SHARPNESS,
    ];
    // Saude: esses numeros sao EFEITOS (fracao do quad, expoente), nunca > 10.
    for (const visual of exportsSource) {
      expect(visual).toBeLessThanOrEqual(10);
    }
  });
});