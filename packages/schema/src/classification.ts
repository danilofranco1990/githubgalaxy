/**
 * Funcoes puras de classificacao estelar (SDD Secoes 3 e 4).
 *
 * Estes sao os UNICOS limiares numericos de classificacao do projeto (CLAUDE.md, regra
 * inviolavel #2). Nunca reimplementar estes limiares em SQL (`packages/pipeline`), em
 * shader (`packages/universe`) ou em qualquer outro arquivo — duas fontes de verdade
 * divergem em silencio, e a que ninguem olha fica errada.
 *
 * `ColorClass`/`BrightnessClass` sao IMPORTADOS de `constants.ts`, nunca redeclarados aqui.
 * A ordem de `COLOR_CLASS`/`BRIGHTNESS_CLASS` em `constants.ts` e o encoding `u8` do tile
 * binario (ADR-20260728-tiles-binarios-octree) — este arquivo so decide o LIMIAR que
 * seleciona um elemento dessa tupla, nunca a tupla em si.
 */

import type { BrightnessClass, ColorClass } from './constants.js';

/**
 * Classe de cor de uma estrela, derivada exclusivamente do historico total de commits
 * (massa — SDD Secao 3). Uma estrela nunca muda de cor.
 *
 * Limiares (SDD Secao 3): `< 100` dwarf_blue, `100-499` dwarf_white, `500-1999`
 * giant_yellow, `2000-9999` giant_orange, `>= 10000` supergiant_red.
 *
 * Entradas fora do dominio do spec (o SDD nao define comportamento; nao validado por
 * design, ver GU-003): `commitsTotal` negativo cai em `dwarf_blue` (primeiro ramo `< 100`
 * e verdadeiro); `NaN` nao satisfaz nenhuma comparacao `<` e cai no `supergiant_red` final;
 * `Infinity` e tratado como o maior valor possivel -> `supergiant_red`; valores nao
 * inteiros nao sao arredondados.
 */
export function colorClass(commitsTotal: number): ColorClass {
  if (commitsTotal < 100) return 'dwarf_blue';
  if (commitsTotal < 500) return 'dwarf_white';
  if (commitsTotal < 2000) return 'giant_yellow';
  if (commitsTotal < 10000) return 'giant_orange';
  return 'supergiant_red';
}

/**
 * Classe de brilho de uma estrela, derivada exclusivamente dos commits publicos nos
 * ultimos 12 meses (atividade recente — SDD Secao 4). Independente de `colorClass`: uma
 * supergigante vermelha pode estar em classe V se parou de commitar.
 *
 * Limiares (SDD Secao 4): `>= 500` Ia, `200-499` Ib, `50-199` II, `10-49` III, `1-9` IV,
 * `0` V.
 *
 * Entradas fora do dominio do spec (mesma politica de `colorClass`): `commits12m`
 * negativo cai em `V` (nenhum ramo `>=` positivo e satisfeito); `NaN` cai em `V` pelo mesmo
 * motivo (toda comparacao com `NaN` e falsa); `Infinity` cai em `Ia` (maior valor possivel).
 */
export function brightnessClass(commits12m: number): BrightnessClass {
  if (commits12m >= 500) return 'Ia';
  if (commits12m >= 200) return 'Ib';
  if (commits12m >= 50) return 'II';
  if (commits12m >= 10) return 'III';
  if (commits12m >= 1) return 'IV';
  return 'V';
}

/**
 * Raio visual da estrela: raiz quadrada dos commits totais (SDD Secao 3, "o tamanho da
 * estrela e proporcional a raiz quadrada dos commits totais").
 *
 * Entrada fora do dominio do spec: `commitsTotal` negativo produz `NaN` (`Math.sqrt` de
 * numero negativo e `NaN` em JS); `NaN` produz `NaN`; `Infinity` produz `Infinity`.
 */
export function starRadius(commitsTotal: number): number {
  return Math.sqrt(commitsTotal);
}
