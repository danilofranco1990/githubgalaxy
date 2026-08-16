/**
 * Codec binario do `tile_index.bin` (GU-601).
 *
 * O indice lista TODOS os tiles do universo com bbox, contagem e path — e o arquivo que o
 * motor 3D (GU-803) le antes de pedir o primeiro tile, para manter a arvore de bboxes em
 * memoria sem carregar os tiles. O formato e contrato entre o pipeline (escritor) e o
 * cliente (leitor), mesma natureza do `tile-codec.ts`: divergir offsets produz lixo
 * silencioso, nao excecao (risco R-05), por isso encode e decode moram neste MESMO arquivo
 * e leem as MESMAS constantes (regra inviolavel #4 do CLAUDE.md).
 *
 * ## Layout (autoritativo)
 *
 * Header — 40 bytes, mesmo tamanho do header de tile de proposito:
 *
 * | offset | campo         | tipo   |
 * |--------|---------------|--------|
 * | 0      | magic         | u32 (= `TILE_INDEX_MAGIC`) |
 * | 4      | schemaVersion | u16 (= `TILE_INDEX_SCHEMA_VERSION`) |
 * | 6      | maxDepth      | u16 |
 * | 8      | entryCount (E)| u32 |
 * | 12     | reserved      | u32 (zero) |
 * | 16     | boundsMin[3]  | f32 x3 |
 * | 28     | boundsMax[3]  | f32 x3 |
 *
 * Corpo — **Structure of Arrays** (mesma escolha do `tile-codec.ts`), 44 bytes por
 * entrada, nesta ordem exata:
 *
 * | array          | offset      | tipo     |
 * |----------------|-------------|----------|
 * | depth          | 40          | u32[E]   |
 * | x              | 40 + 4E     | u32[E]   |
 * | y              | 40 + 8E     | u32[E]   |
 * | z              | 40 + 12E    | u32[E]   |
 * | starCount      | 40 + 16E    | u32[E]   |
 * | bboxMin        | 40 + 20E    | f32[3E]  |
 * | bboxMax        | 40 + 32E    | f32[3E]  |
 *
 * `byteLength === 40 + E * 44`, sem byte de padding em lugar nenhum. Todo array cai num
 * offset naturalmente alinhado ao seu elemento para TODO E (u32/f32, multiplos de 4) — e
 * essa propriedade e o que permite `decodeTileIndex` devolver views zero-copia sobre o
 * `ArrayBuffer` original. A bbox da entrada `i` fica em `[3i, 3i+3)` dos arrays
 * `bboxMin`/`bboxMax`.
 *
 * `depth` e u32 embora nunca passe de `maxDepth` (9): no SoA isso nao muda o tamanho
 * (u8[E] + padding nao existiria; o custo real seria manter a bbox desalinhada) e mantem
 * todos os arrays com elemento de 4 bytes.
 *
 * Ordem das entradas e contrato: o escritor grava **ordenadas por (depth, x, y, z)
 * ascendente** — o cliente itera da raiz para os filhos sem ordenar nada, e a comparacao
 * entre dois indices produz o mesmo resultado (GU-601 testa isso; GU-803 depende disso).
 *
 * ## Endianness
 *
 * Todo acesso via `DataView` passa `littleEndian = true` EXPLICITAMENTE (armadilha
 * registrada no CLAUDE.md: omitir da big-endian, e encode/decode erram juntos passando no
 * round-trip).
 *
 * Consequencia assumida (identica ao tile): `decodeTileIndex` devolve `TypedArray`s, lidos
 * na ordem de bytes da plataforma. Todo alvo do projeto e little-endian.
 */

import {
  TILE_INDEX_MAGIC,
  TILE_INDEX_SCHEMA_VERSION,
} from './constants.js';
import type { Vec3 } from './entities.js';

/**
 * Passado em TODO acesso a `DataView`. Constante nomeada para que a omissao do argumento
 * (que daria big-endian) seja visivel numa revisao, e nao um espaco em branco.
 */
const LITTLE_ENDIAN = true;

/** Tamanho do header do indice em bytes. */
export const TILE_INDEX_HEADER_BYTES = 40;

/** Custo de uma entrada no corpo do indice em bytes. */
export const TILE_INDEX_BYTES_PER_ENTRY = 44;

/**
 * Offsets dos campos do header. Unica declaracao — `encodeTileIndex` e `decodeTileIndex`
 * leem daqui, nunca de literais soltos.
 */
const HEADER_OFFSET = {
  magic: 0,
  schemaVersion: 4,
  maxDepth: 6,
  entryCount: 8,
  reserved: 12,
  boundsMin: 16,
  boundsMax: 28,
} as const;

/** Tamanho total do indice, em bytes, para `entryCount` entradas: `40 + 44E`. */
export function tileIndexByteLength(entryCount: number): number {
  return TILE_INDEX_HEADER_BYTES + entryCount * TILE_INDEX_BYTES_PER_ENTRY;
}

/** Uma entrada do indice, em termos do layout binario (nao do tile). */
export interface TileIndexEntry {
  /** Profundidade do tile (`0` para a raiz). */
  readonly depth: number;
  /** Coordenada da celula na grade da profundidade `depth`. */
  readonly x: number;
  readonly y: number;
  readonly z: number;
  /** Quantas estrelas o tile carrega (folha: todas da regiao; interno: amostra). */
  readonly starCount: number;
  /** Bbox da REGIAO coberta pela celula (toda estrela da celula esta dentro dela). */
  readonly bboxMin: Vec3;
  readonly bboxMax: Vec3;
}

/** Indice decodificado — views zero-copia sobre o buffer original. */
export interface DecodedTileIndex {
  /** `maxDepth` do header: a profundidade maxima que o builder usou. */
  readonly maxDepth: number;
  /** Bbox da raiz do octree (bounds do universo). */
  readonly boundsMin: Float32Array;
  readonly boundsMax: Float32Array;
  /** Quantas entradas o indice tem. */
  readonly entryCount: number;
  /** Profundidade da entrada `i`, como `Uint32Array[E]`. */
  readonly depth: Uint32Array;
  /** Coordenada x/y/z da entrada `i`, como `Uint32Array[E]`. */
  readonly x: Uint32Array;
  readonly y: Uint32Array;
  readonly z: Uint32Array;
  /** Contagem de estrelas da entrada `i`, como `Uint32Array[E]`. */
  readonly starCount: Uint32Array;
  /** Bbox min da entrada `i` em `[3i, 3i+3)`, como `Float32Array[3E]`. */
  readonly bboxMin: Float32Array;
  /** Bbox max da entrada `i` em `[3i, 3i+3)`, como `Float32Array[3E]`. */
  readonly bboxMax: Float32Array;
}

/** Motivo de rejeicao de um buffer pelo `decodeTileIndex`. */
export type TileIndexDecodeErrorReason =
  | 'BUFFER_TOO_SHORT'
  | 'BAD_MAGIC'
  | 'SCHEMA_VERSION_MISMATCH'
  | 'BUFFER_LENGTH_MISMATCH';

/**
 * Erro de decodificacao do `tile_index.bin`. Sempre lançado, nunca tolerado: um indice
 * corrompido decodificado "na tolerancia" produziria frustum culling contra bboxes erradas
 * sem nenhum aviso (regra inviolavel #6 do CLAUDE.md — corte silencioso e proibido).
 */
export class TileIndexDecodeError extends Error {
  readonly reason: TileIndexDecodeErrorReason;

  constructor(reason: TileIndexDecodeErrorReason, message: string) {
    super(message);
    this.name = 'TileIndexDecodeError';
    this.reason = reason;
  }
}

/**
 * Escreve o `tile_index.bin` completo. As entradas sao gravadas NA ORDEM EM QUE VIERAM —
 * quem emite deve entregar ordenadas por (depth, x, y, z) ascendente (o contrato de ordem
 * do layout); o codec nao reordena nada.
 */
export function encodeTileIndex(input: {
  maxDepth: number;
  boundsMin: Vec3;
  boundsMax: Vec3;
  entries: readonly TileIndexEntry[];
}): ArrayBuffer {
  const { maxDepth, boundsMin, boundsMax, entries } = input;
  const entryCount = entries.length;
  const buffer = new ArrayBuffer(tileIndexByteLength(entryCount));
  const view = new DataView(buffer);

  view.setUint32(HEADER_OFFSET.magic, TILE_INDEX_MAGIC, LITTLE_ENDIAN);
  view.setUint16(HEADER_OFFSET.schemaVersion, TILE_INDEX_SCHEMA_VERSION, LITTLE_ENDIAN);
  view.setUint16(HEADER_OFFSET.maxDepth, maxDepth, LITTLE_ENDIAN);
  view.setUint32(HEADER_OFFSET.entryCount, entryCount, LITTLE_ENDIAN);
  view.setUint32(HEADER_OFFSET.reserved, 0, LITTLE_ENDIAN);

  // Indices literais (0/1/2) e nao um laco: `Vec3` e uma tupla de 3, e indexar tupla com
  // variavel sob `noUncheckedIndexedAccess` devolveria `number | undefined`.
  view.setFloat32(HEADER_OFFSET.boundsMin + 0, boundsMin[0], LITTLE_ENDIAN);
  view.setFloat32(HEADER_OFFSET.boundsMin + 4, boundsMin[1], LITTLE_ENDIAN);
  view.setFloat32(HEADER_OFFSET.boundsMin + 8, boundsMin[2], LITTLE_ENDIAN);
  view.setFloat32(HEADER_OFFSET.boundsMax + 0, boundsMax[0], LITTLE_ENDIAN);
  view.setFloat32(HEADER_OFFSET.boundsMax + 4, boundsMax[1], LITTLE_ENDIAN);
  view.setFloat32(HEADER_OFFSET.boundsMax + 8, boundsMax[2], LITTLE_ENDIAN);

  // Cada array do corpo comeca apos o anterior — os offsets sao a tabela do layout expressa
  // uma unica vez (mesma disciplina do `tileArrayOffsets` do tile-codec).
  const at = {
    depth: TILE_INDEX_HEADER_BYTES,
    x: TILE_INDEX_HEADER_BYTES + 4 * entryCount,
    y: TILE_INDEX_HEADER_BYTES + 8 * entryCount,
    z: TILE_INDEX_HEADER_BYTES + 12 * entryCount,
    starCount: TILE_INDEX_HEADER_BYTES + 16 * entryCount,
    bboxMin: TILE_INDEX_HEADER_BYTES + 20 * entryCount,
    bboxMax: TILE_INDEX_HEADER_BYTES + 32 * entryCount,
  } as const;

  for (const [i, entry] of entries.entries()) {
    view.setUint32(at.depth + i * 4, entry.depth, LITTLE_ENDIAN);
    view.setUint32(at.x + i * 4, entry.x, LITTLE_ENDIAN);
    view.setUint32(at.y + i * 4, entry.y, LITTLE_ENDIAN);
    view.setUint32(at.z + i * 4, entry.z, LITTLE_ENDIAN);
    view.setUint32(at.starCount + i * 4, entry.starCount, LITTLE_ENDIAN);
    view.setFloat32(at.bboxMin + i * 12 + 0, entry.bboxMin[0], LITTLE_ENDIAN);
    view.setFloat32(at.bboxMin + i * 12 + 4, entry.bboxMin[1], LITTLE_ENDIAN);
    view.setFloat32(at.bboxMin + i * 12 + 8, entry.bboxMin[2], LITTLE_ENDIAN);
    view.setFloat32(at.bboxMax + i * 12 + 0, entry.bboxMax[0], LITTLE_ENDIAN);
    view.setFloat32(at.bboxMax + i * 12 + 4, entry.bboxMax[1], LITTLE_ENDIAN);
    view.setFloat32(at.bboxMax + i * 12 + 8, entry.bboxMax[2], LITTLE_ENDIAN);
  }

  return buffer;
}

/**
 * Le o `tile_index.bin` como views zero-copia sobre o buffer original (mesmo padrao do
 * `decodeTile`). Valida magic, versao e o comprimento exato do buffer antes de criar as
 * views — e rejeita com `TileIndexDecodeError`, nunca decodifica parcial.
 */
export function decodeTileIndex(buffer: ArrayBuffer): DecodedTileIndex {
  if (buffer.byteLength < TILE_INDEX_HEADER_BYTES) {
    throw new TileIndexDecodeError(
      'BUFFER_TOO_SHORT',
      `tile_index.bin tem ${buffer.byteLength} bytes, menos que o header de ` +
        `${TILE_INDEX_HEADER_BYTES}`,
    );
  }

  const view = new DataView(buffer);
  const magic = view.getUint32(HEADER_OFFSET.magic, LITTLE_ENDIAN);
  if (magic !== TILE_INDEX_MAGIC) {
    throw new TileIndexDecodeError(
      'BAD_MAGIC',
      `magic 0x${magic.toString(16)} nao e TILE_INDEX_MAGIC 0x${TILE_INDEX_MAGIC.toString(16)}`,
    );
  }
  const schemaVersion = view.getUint16(HEADER_OFFSET.schemaVersion, LITTLE_ENDIAN);
  if (schemaVersion !== TILE_INDEX_SCHEMA_VERSION) {
    throw new TileIndexDecodeError(
      'SCHEMA_VERSION_MISMATCH',
      `schemaVersion ${schemaVersion} nao e TILE_INDEX_SCHEMA_VERSION ${TILE_INDEX_SCHEMA_VERSION}`,
    );
  }

  const maxDepth = view.getUint16(HEADER_OFFSET.maxDepth, LITTLE_ENDIAN);
  const entryCount = view.getUint32(HEADER_OFFSET.entryCount, LITTLE_ENDIAN);
  const expectedLength = tileIndexByteLength(entryCount);
  if (buffer.byteLength < expectedLength) {
    throw new TileIndexDecodeError(
      'BUFFER_LENGTH_MISMATCH',
      `header declara ${entryCount} entradas (${expectedLength} bytes) mas o buffer tem ` +
        `${buffer.byteLength}`,
    );
  }
  if (buffer.byteLength > expectedLength) {
    throw new TileIndexDecodeError(
      'BUFFER_LENGTH_MISMATCH',
      `buffer tem ${buffer.byteLength} bytes, mais que os ${expectedLength} do header ` +
        `(${entryCount} entradas) — arquivo truncado por APPEND ou header inconsistente`,
    );
  }

  const boundsMin = new Float32Array(buffer, HEADER_OFFSET.boundsMin, 3);
  const boundsMax = new Float32Array(buffer, HEADER_OFFSET.boundsMax, 3);

  const depth = new Uint32Array(buffer, TILE_INDEX_HEADER_BYTES, entryCount);
  const x = new Uint32Array(buffer, TILE_INDEX_HEADER_BYTES + 4 * entryCount, entryCount);
  const y = new Uint32Array(buffer, TILE_INDEX_HEADER_BYTES + 8 * entryCount, entryCount);
  const z = new Uint32Array(buffer, TILE_INDEX_HEADER_BYTES + 12 * entryCount, entryCount);
  const starCount = new Uint32Array(buffer, TILE_INDEX_HEADER_BYTES + 16 * entryCount, entryCount);
  const bboxMin = new Float32Array(buffer, TILE_INDEX_HEADER_BYTES + 20 * entryCount, entryCount * 3);
  const bboxMax = new Float32Array(buffer, TILE_INDEX_HEADER_BYTES + 32 * entryCount, entryCount * 3);

  return {
    maxDepth,
    boundsMin,
    boundsMax,
    entryCount,
    depth,
    x,
    y,
    z,
    starCount,
    bboxMin,
    bboxMax,
  };
}