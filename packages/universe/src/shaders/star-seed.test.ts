/**
 * Testes dos seeds da pulsacao da corona (GU-805, SDD Secao 14)
 * — src/shaders/star-seed.test.ts.
 *
 * A corona pulsa com `sin(time * frequency + seed)` POR INSTANCIA. Sem seed
 * per-instancia, todas as estrelas do universo piscariam em sincronia (o
 * "pisca-pisca" que o CLAUDE.md proibe). Estes testes garantem:
 *
 *   aceite #4  -> `coronaSeed` deriva a fase do `devId` de forma deterministica;
 *   decorrelacao -> devIds proximos produzem fases espalhadas (nao sincronia);
 *   faixa      -> a fase vive em [0, 2π), que e o que `sin(...)` consome;
 *   paridade   -> o caminho GPU (`coronaSeedFromMetrics`) mixa as metricas com a
 *               MESMA distribuicao e determinismo (espelho do vertex shader).
 */

import { describe, expect, it } from 'vitest';
import { coronaSeed, coronaSeedFromMetrics, hashU32 } from './star-seed.js';

describe('hashU32 (mix Wang — representacao do uint32 do GLSL em TS)', () => {
  it('retorna uint32 determinístico para uma entrada', () => {
    expect(hashU32(42)).toBe(hashU32(42));
  });

  it('permanece em [0, 2^32) (wrap correto)', () => {
    expect(hashU32(42)).toBeGreaterThanOrEqual(0);
    expect(hashU32(42)).toBeLessThan(2 ** 32);
    expect(Number.isInteger(hashU32(42))).toBe(true);
  });

  it('avalancha: entradas proximas geram saidas decorrelacionadas', () => {
    const a = hashU32(1000000);
    const b = hashU32(1000001);
    // Para um hash de 32 bits, duas entradas adjacentes devem diferir em ~16 bits.
    const xored = (a ^ b) >>> 0;
    const bits = xored.toString(2).split('1').length - 1;
    expect(bits).toBeGreaterThanOrEqual(12);
  });
});

describe('coronaSeed(devId) (aceite #4: fase deriva do devId)', () => {
  it('mesmo devId -> mesma fase (deterministico entre builds)', () => {
    expect(coronaSeed(12345)).toBe(coronaSeed(12345));
  });

  it('devIds diferentes -> fases diferentes (em geral)', () => {
    const phases = new Set<number>();
    for (let i = 0; i < 200; i++) phases.add(coronaSeed(100000 + i));
    // Com 200 amostras de um circulo de ~16M fases possiveis, esperamos todas
    // distintas (colisoes seriam praticamente impossiveis).
    expect(phases.size).toBeGreaterThan(150);
  });

  it('a fase fica em [0, 2π) — o dominio consumido por sin()', () => {
    for (let i = 0; i < 1000; i++) {
      const seed = coronaSeed(i * 7919);
      expect(seed).toBeGreaterThanOrEqual(0);
      expect(seed).toBeLessThan(Math.PI * 2);
    }
  });

  it('nao colapsa os devIds renomeados (a chave do modelo e o id, nunca o login)', () => {
    // Sanidade de escala: a fase não repete quando devIds crescem em degraus de 1.
    const seen = new Set<number>();
    for (let i = 0; i < 500; i++) seen.add(coronaSeed(i));
    expect(seen.size).toBeGreaterThan(400);
  });
});

describe('coronaSeedFromMetrics (espelho do caminho GPU — aceite #4)', () => {
  it('mesmas metricas -> mesma fase (determinismo do shader)', () => {
    expect(coronaSeedFromMetrics(10, 20, 30)).toBe(coronaSeedFromMetrics(10, 20, 30));
  });

  it('a fase fica em [0, 2π)', () => {
    for (let i = 0; i < 100; i++) {
      const seed = coronaSeedFromMetrics(i, i * 2, i * 3);
      expect(seed).toBeGreaterThanOrEqual(0);
      expect(seed).toBeLessThan(Math.PI * 2);
    }
  });

  it('metricas diferentes produzem fases decorrelacionadas (nao sincronia global)', () => {
    const seen = new Set<number>();
    for (let m = 0; m < 300; m++) seen.add(coronaSeedFromMetrics(m, m + 1, m + 2));
    expect(seen.size).toBeGreaterThan(200);
  });

  it('a tupla inteira muda a fase (uma metrica diferente altera o seed)', () => {
    const base = coronaSeedFromMetrics(100, 200, 300);
    expect(coronaSeedFromMetrics(101, 200, 300)).not.toBe(base);
    expect(coronaSeedFromMetrics(100, 201, 300)).not.toBe(base);
    expect(coronaSeedFromMetrics(100, 200, 301)).not.toBe(base);
  });
});