/**
 * Testes textuais dos shaders GLSL de estrela (GU-805, L8)
 * — src/shaders/star-shader.test.ts.
 *
 * jsdom nao compila GLSL: a compilacao e o screenshot reais ficam para GU-808.
 * O que estes testes garantem e que as STRINGS dos shaders (star.vert.ts /
 * star.frag.ts) referenciam exatamente os contratos que a implementacao exige —
 * atributos instanciados do tile (GU-804), uniforms e tabelas geradas do TS —
 * e espelham os aceites #2/#3/#4/#5/#6 na forma das formulas. A COMPILACAO real
 * (three + WebGL) e a regressao visual por screenshot sao do GU-808.
 */

import { describe, expect, it } from 'vitest';
import { STAR_FRAGMENT_SHADER } from './star.frag.js';
import { STAR_VERTEX_SHADER, } from './star.vert.js';

describe('vertex shader (aceites #1) — estrutura e contrato GPU', () => {
  const vert = STAR_VERTEX_SHADER;

  it('declara os atributos instanciados do tile (contrato do GU-804)', () => {
    // `position` (posicao da estrela instanciada) e INJETADO pelo three (prefixo do
    // WebGLProgram) e NAO pode ser redeclarado — o shader so o usa (vec4(position,1)).
    // Os demais nomes literais dos campos do DecodedTile dEclarados aqui como `in`.
    for (const attr of ['radius', 'colorClass', 'brightnessClass']) {
      expect(vert).toMatch(new RegExp(`\\bin (vec3|float) ${attr}\\b`));
    }
    // As metricas sao uint (Uint32Array -> vertexAttribIPointer, obrigatorio GLSL3).
    for (const attr of ['metricMass', 'metricRecent', 'metricImpact']) {
      expect(vert).toMatch(new RegExp(`\\bin uint ${attr}\\b`));
    }
    // `position` e USADO mas nao declarado (injetado pelo three).
    expect(vert).toContain('vec4(position, 1.0)');
    expect(vert).not.toMatch(/\bin (vec3|float) position\b/);
  });

  it('declara `corner` (quad do GU-804) e usa `uv` sem redeclarar position/normal', () => {
    // A geometria do slot expoe `corner`+`uv`; `position`/`normal`/`uv` sao do prefixo
    // do three. O shader so declara `corner` como atributo proprio de geometria e usa
    // `uv` (injetado) sem redeclarar.
    expect(vert).toMatch(/in vec3 corner;/);
    // Redeclarar position/normal/uv seria erro: nao devem aparecer como `in`.
    expect(/(\bin vec\b)[^;]*\bposition\b/.test(vert)).toBe(false);
    // uv é usado (vUv = uv) mas não declarado como in/out proprio.
    expect(vert).toContain('vUv = uv');
  });

  it('uniforms uSizeScale e uMinSize estao presentes (aceite #1)', () => {
    expect(vert).toContain('uniform float uSizeScale;');
    expect(vert).toContain('uniform float uMinSize;');
  });

  it('usa modeloViewMatrix * position (billboard em view space) e expande corner', () => {
    expect(vert).toContain('modelViewMatrix * vec4(position, 1.0)');
    // Corner desloca em NDC (space do clip): aceite #1 dimensao por distancia.
    expect(vert).toContain('corner.xy * ndcSize');
  });

  it('usa projectionMatrix[1][1] como fator de escala NDC (1/tan(fov/2))', () => {
    expect(vert).toContain('projectionMatrix[1][1]');
  });

  it('usa QUAD_SCALE_TABLE indexada pela classe de brilho (aceite #1 halo)', () => {
    expect(vert).toContain('QUAD_SCALE_TABLE');
  });

  it('deriva a fase da pulsacao das metricas (espelho de coronaSeedFromMetrics, aceite #4)', () => {
    expect(vert).toContain('coronaSeedFromMetrics(metricMass, metricRecent, metricImpact)');
    expect(vert).toContain('hashU32');
  });
});

describe('fragment shader (aceites #2/#3/#4/#5/#6) — estrutura do GLSL', () => {
  const frag = STAR_FRAGMENT_SHADER;

  it('declara a saida fragColor (GLSL3) e os in do vertex', () => {
    expect(frag).toContain('out vec4 fragColor;');
    expect(frag).toMatch(/in vec2 vUv;/);
    expect(frag).toMatch(/in float vColorCode;/);
    expect(frag).toMatch(/in float vBrightnessCode;/);
    expect(frag).toMatch(/in float vSeed;/);
  });

  it('uniform uTime presente (aceite #4: pulsacao no tempo)', () => {
    expect(frag).toContain('uniform float uTime;');
  });

  it('usa STAR_COLOR_TABLE indexada pela cor — cor vem de colorClass (aceite #2)', () => {
    // O lookup usa vColorCode (a classe de COR), independente do brilho.
    expect(frag).toContain('STAR_COLOR_TABLE[k]');
    expect(frag).toMatch(/int k = int\(clamp\(vColorCode/);
  });

  it('usa EMISSION_TABLE indexada pelo brilho — emissao por brightnessClass (aceite #3)', () => {
    expect(frag).toContain('EMISSION_TABLE[c]');
    expect(frag).toMatch(/int c = int\(clamp\(vBrightnessCode/);
  });

  it('cor e brilho usam indices DISTINTOS (k da cor, c do brilho) — aceite #3', () => {
    // A prova estrutural de que cor e brilho sao desacoplados: dois clamp de codigo
    // diferentes, e nenhum termo mistura `k` com a emissao.
    expect(frag).toMatch(/int c = int\(clamp\(vBrightnessCode/);
    expect(frag).toMatch(/int k = int\(clamp\(vColorCode/);
    expect(frag).toContain('EMISSION_TABLE[c]');
  });

  it('a formula da corona usa PULSE_TABLE e vSeed (aceite #4)', () => {
    expect(frag).toContain('PULSE_FREQUENCY_TABLE[c]');
    expect(frag).toContain('PULSE_AMPLITUDE_TABLE[c]');
    expect(frag).toMatch(/sin\(uTime \* PULSE_FREQUENCY_TABLE\[c\] \+ vSeed\)/);
  });

  it('usa RAY_TABLE no pico radial com ang (aceite #5)', () => {
    expect(frag).toContain('RAY_TABLE[c]');
    expect(frag).toContain('atan(dir.y, dir.x)');
    expect(frag).toMatch(/abs\(cos\(2\.0 \* \(ang \+ vSeed\)\)\)/);
  });

  it('usa MATTE_TABLE e MATTE_GRAY para a classe V (aceite #6)', () => {
    expect(frag).toContain('MATTE_TABLE[c]');
    expect(frag).toContain('MATTE_GRAY');
    expect(frag).toContain('mix(starColor, matteColor, MATTE_TABLE[c])');
  });
});

describe('regra #2 — shader nao hardcoda limiar de classificaçao', () => {
  it('os dois shaders nao contem os limiares do SDD (100, 500, 1000...) como literais soltos', () => {
    const combined = `${STAR_VERTEX_SHADER}\n${STAR_FRAGMENT_SHADER}`;
    // Limiares de classificação do schema: 100/500/1000/5000/10000 commits. Nenhum
    // deve aparecer como literal numerico solto no GLSL (as tabelas vem do TS).
    for (const limiar of ['100.0', '500.0', '1000.0', '5000.0', '10000.0', ' 100 ', ' 500 ']) {
      expect(combined, `limiar ${limiar} nao deve aparecer no shader`).not.toContain(limiar);
    }
  });

  it('o shader nao declara nem usa o campo dev_id (contrato nao muda fora do escopo)', () => {
    // GU-805 opera sobre as 7 metricas instanciadas; adicionar dev_id seria mudanca
    // de contrato do GU-804, fora desta task (ver star-seed.ts header).
    expect(STAR_VERTEX_SHADER).not.toMatch(/devId|dev_id/);
  });
});