/**
 * FOLLOWUP prazo=GU-003 sev=ALTO (verify.md de GU-002, secao 8): teste versionado
 * comparando `constants.ts` com os literais do SDD/ADR, e assertando a ORDEM de
 * `COLOR_CLASS`/`BRIGHTNESS_CLASS` elemento a elemento.
 *
 * Motivo medido no verify de GU-002: hoje, sem este arquivo, reordenar `COLOR_CLASS`,
 * trocar um hex de `GALAXY_COLORS`, remover a chave `unknown` inteira ou zerar `TILE_MAGIC`
 * passam `pnpm -r typecheck` com exit 0 — nenhuma dessas mutacoes e um erro de tipo. A
 * ordem das tuplas e o encoding `u8` do tile binario
 * (ADR-20260728-tiles-binarios-octree): `color_class` 0=dwarf_blue..4=supergiant_red,
 * `brightness_class` 0=Ia..5=V. Reordenar invalida todo tile ja publicado sem lancar erro.
 */
import { describe, expect, it } from 'vitest';
import {
  BRIGHTNESS_CLASS,
  COLOR_CLASS,
  GALAXY_COLORS,
  STAR_COLORS,
  TILE_MAGIC,
  TILE_SCHEMA_VERSION,
} from './constants.js';

describe('COLOR_CLASS — ordem exata (encoding u8 de color_class no tile)', () => {
  it('e [dwarf_blue, dwarf_white, giant_yellow, giant_orange, supergiant_red], nesta ordem', () => {
    // toEqual com array literal completo: qualquer reordenacao, insercao ou remocao
    // derruba este teste, diferente de um `toContain` ou de checagem de tipo.
    expect(COLOR_CLASS).toEqual([
      'dwarf_blue',
      'dwarf_white',
      'giant_yellow',
      'giant_orange',
      'supergiant_red',
    ]);
  });
});

describe('BRIGHTNESS_CLASS — ordem exata (encoding u8 de brightness_class no tile)', () => {
  it('e [Ia, Ib, II, III, IV, V], nesta ordem', () => {
    expect(BRIGHTNESS_CLASS).toEqual(['Ia', 'Ib', 'II', 'III', 'IV', 'V']);
  });
});

describe('GALAXY_COLORS — SDD Secao 2 (10 linguagens + Outras) + ADR-atribuicao (unknown)', () => {
  it('tem exatamente as 12 entradas, com os hex literais do SDD/ADR', () => {
    expect(GALAXY_COLORS).toEqual({
      JavaScript: '#f7df1e',
      TypeScript: '#3178c6',
      Python: '#3776ab',
      Rust: '#dea584',
      Go: '#00add8',
      Java: '#b07219',
      'C++': '#f34b7d',
      Ruby: '#701516',
      PHP: '#4F5D95',
      Swift: '#ffac45',
      other: '#a1a1aa',
      unknown: '#52525b',
    });
  });

  it('other (linguagem CONHECIDA sem galaxia dedicada) e distinto de unknown (linguagem NAO RESOLVIDA)', () => {
    // ADR-atribuicao-de-linguagem: "uma estrela na galaxia errada e pior do que uma
    // estrela numa galaxia 'nao sei'" — as duas sentinelas nao podem colapsar numa so.
    expect(GALAXY_COLORS.other).toBe('#a1a1aa');
    expect(GALAXY_COLORS.unknown).toBe('#52525b');
    expect(GALAXY_COLORS.other).not.toBe(GALAXY_COLORS.unknown);
  });
});

describe('STAR_COLORS — SDD Secao 3', () => {
  it('tem exatamente as 5 ColorClass, com os hex literais do SDD', () => {
    expect(STAR_COLORS).toEqual({
      dwarf_blue: '#3b82f6',
      dwarf_white: '#e2e8f0',
      giant_yellow: '#facc15',
      giant_orange: '#f97316',
      supergiant_red: '#dc2626',
    });
  });
});

describe('cabecalho do tile binario — ADR-20260728-tiles-binarios-octree', () => {
  it('TILE_MAGIC === 0x47554e49', () => {
    expect(TILE_MAGIC).toBe(0x47554e49);
  });

  it('TILE_SCHEMA_VERSION === 2', () => {
    expect(TILE_SCHEMA_VERSION).toBe(2);
  });
});
