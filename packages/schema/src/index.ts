/**
 * @gu/schema — contrato compartilhado entre `@gu/pipeline`, `@gu/universe` e `apps/web`.
 *
 * Ponto de entrada unico: os tres pacotes consumidores importam daqui, nunca direto de
 * `entities.ts`/`constants.ts`, para que o contrato tenha um so lugar de leitura.
 */

export * from './entities.js';
export * from './constants.js';
export * from './classification.js';
export * from './tile-codec.js';
export * from './tile-index-codec.js';
export * from './search-codec.js';
export * from './manifest.js';
export * from './testing/synthetic.js';
