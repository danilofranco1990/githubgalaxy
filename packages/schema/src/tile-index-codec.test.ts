/**
 * Testes de `tile-index-codec.ts` (GU-601). O layout testado aqui e o que o octree de
 * GU-601 grava em `tile_index.bin` e o motor 3D de GU-803 le para o frustum culling:
 * header 40 bytes + 44 bytes por entrada.
 *
 * Mesma disciplina do `tile-codec.test.ts` (GU-004): os offsets aparecem como aritmetica
 * literal a partir do layout, NAO importados do codec — reusar `tileIndexByteLength` para
 * calcular o valor esperado tornaria o teste tautologico. O bloco de bytes literais vem
 * primeiro e e o guarda-corpo principal; o round-trip e complemento. Inverter
 * `littleEndian` nos dois lados passa no round-trip (armadilha registrada no CLAUDE.md) —
 * so a assercao de bytes literais pega.
 */
import { describe, expect, it } from 'vitest';
import { TILE_INDEX_MAGIC, TILE_INDEX_SCHEMA_VERSION } from './constants.js';
import {
  decodeTileIndex,
  encodeTileIndex,
  TILE_INDEX_BYTES_PER_ENTRY,
  TILE_INDEX_HEADER_BYTES,
  TileIndexDecodeError,
  tileIndexByteLength,
  type TileIndexEntry,
} from './tile-index-codec.js';

function entry(overrides: Partial<TileIndexEntry> = {}): TileIndexEntry {
  return {
    depth: 0,
    x: 0,
    y: 0,
    z: 0,
    starCount: 0,
    bboxMin: [0, 0, 0],
    bboxMax: [0, 0, 0],
    ...overrides,
  };
}

describe('encodeTileIndex / decodeTileIndex', () => {
  it('grava o header com os bytes literais esperados', () => {
    const buffer = encodeTileIndex({
      maxDepth: 4,
      boundsMin: [-1.5, 2.25, -0.5],
      boundsMax: [8, 8, 8],
      entries: [],
    });

    expect(buffer.byteLength).toBe(TILE_INDEX_HEADER_BYTES);
    const bytes = new Uint8Array(buffer);

    // Magic 0x54494E44 little-endian em disco: 44 4E 49 54 ("DNIT").
    expect(Array.from(bytes.subarray(0, 4))).toEqual([0x44, 0x4e, 0x49, 0x54]);
    // schemaVersion 1 (u16) e maxDepth 4 (u16).
    expect(Array.from(bytes.subarray(4, 8))).toEqual([0x01, 0x00, 0x04, 0x00]);
    // entryCount 0 (u32).
    expect(Array.from(bytes.subarray(8, 12))).toEqual([0, 0, 0, 0]);
    // reserved 0 (u32).
    expect(Array.from(bytes.subarray(12, 16))).toEqual([0, 0, 0, 0]);
    // boundsMin = [-1.5, 2.25, -0.5] em f32 little-endian.
    const expectedF32 = new DataView(new ArrayBuffer(4));
    expectedF32.setFloat32(0, -1.5, true);
    expect(Array.from(bytes.subarray(16, 20))).toEqual(Array.from(new Uint8Array(expectedF32.buffer)));
    expectedF32.setFloat32(0, 2.25, true);
    expect(Array.from(bytes.subarray(20, 24))).toEqual(Array.from(new Uint8Array(expectedF32.buffer)));
    expectedF32.setFloat32(0, -0.5, true);
    expect(Array.from(bytes.subarray(24, 28))).toEqual(Array.from(new Uint8Array(expectedF32.buffer)));
    // boundsMax = [8, 8, 8].
    expectedF32.setFloat32(0, 8, true);
    expect(Array.from(bytes.subarray(28, 40))).toEqual(
      Array.from(new Uint8Array(expectedF32.buffer)).concat(
        Array.from(new Uint8Array(expectedF32.buffer)),
        Array.from(new Uint8Array(expectedF32.buffer)),
      ),
    );
  });

  it('grava o corpo em structure-of-arrays, 44 bytes por entrada', () => {
    const buffer = encodeTileIndex({
      maxDepth: 1,
      boundsMin: [-1, -1, -1],
      boundsMax: [1, 1, 1],
      entries: [
        entry({ depth: 0, x: 0, y: 0, z: 0, starCount: 5, bboxMin: [-1, -1, -1], bboxMax: [0, 0, 0] }),
        entry({ depth: 1, x: 1, y: 0, z: 1, starCount: 3, bboxMin: [0, 0, 0], bboxMax: [1, 1, 1] }),
      ],
    });

    expect(buffer.byteLength).toBe(TILE_INDEX_HEADER_BYTES + 2 * TILE_INDEX_BYTES_PER_ENTRY);
    const bytes = new Uint8Array(buffer);

    // depth[2] em 40: [0, 1] (u32 x2).
    expect(Array.from(bytes.subarray(40, 48))).toEqual([0, 0, 0, 0, 1, 0, 0, 0]);
    // x[2] em 48: [0, 1].
    expect(Array.from(bytes.subarray(48, 56))).toEqual([0, 0, 0, 0, 1, 0, 0, 0]);
    // y[2] em 56: [0, 0].
    expect(Array.from(bytes.subarray(56, 64))).toEqual([0, 0, 0, 0, 0, 0, 0, 0]);
    // z[2] em 64: [0, 1].
    expect(Array.from(bytes.subarray(64, 72))).toEqual([0, 0, 0, 0, 1, 0, 0, 0]);
    // starCount[2] em 72: [5, 3].
    expect(Array.from(bytes.subarray(72, 80))).toEqual([5, 0, 0, 0, 3, 0, 0, 0]);
    // bboxMin[6] em 80: entrada 0 = [-1,-1,-1], entrada 1 = [0,0,0] (f32).
    const f32 = new Float32Array([-1, -1, -1, 0, 0, 0]);
    expect(Array.from(bytes.subarray(80, 104))).toEqual(Array.from(new Uint8Array(f32.buffer)));
    // bboxMax[6] em 104: entrada 0 = [0,0,0], entrada 1 = [1,1,1].
    const f32Max = new Float32Array([0, 0, 0, 1, 1, 1]);
    expect(Array.from(bytes.subarray(104, 128))).toEqual(Array.from(new Uint8Array(f32Max.buffer)));
  });

  it('round-trip preserva maxDepth, bounds, ordem e bboxes das entradas', () => {
    const entries = [
      entry({ depth: 0, x: 0, y: 0, z: 0, starCount: 7, bboxMin: [-2, -3, -1], bboxMax: [0.5, 0.25, 0.125] }),
      entry({ depth: 1, x: 1, y: 1, z: 1, starCount: 2, bboxMin: [0.5, 0.5, 0.5], bboxMax: [1, 1, 1] }),
      entry({ depth: 2, x: 3, y: 2, z: 1, starCount: 0, bboxMin: [0.75, 0.75, 0.75], bboxMax: [0.875, 0.875, 0.875] }),
    ];
    const buffer = encodeTileIndex({
      maxDepth: 2,
      boundsMin: [-2, -3, -1],
      boundsMax: [1, 1, 1],
      entries,
    });

    const decoded = decodeTileIndex(buffer);
    expect(decoded.maxDepth).toBe(2);
    expect(decoded.entryCount).toBe(3);
    expect(Array.from(decoded.boundsMin)).toEqual([-2, -3, -1]);
    expect(Array.from(decoded.boundsMax)).toEqual([1, 1, 1]);
    expect(Array.from(decoded.depth)).toEqual([0, 1, 2]);
    expect(Array.from(decoded.x)).toEqual([0, 1, 3]);
    expect(Array.from(decoded.y)).toEqual([0, 1, 2]);
    expect(Array.from(decoded.z)).toEqual([0, 1, 1]);
    expect(Array.from(decoded.starCount)).toEqual([7, 2, 0]);
    expect(Array.from(decoded.bboxMin)).toEqual([-2, -3, -1, 0.5, 0.5, 0.5, 0.75, 0.75, 0.75]);
    expect(Array.from(decoded.bboxMax)).toEqual([0.5, 0.25, 0.125, 1, 1, 1, 0.875, 0.875, 0.875]);
  });

  it('devolve views zero-copia sobre o buffer original', () => {
    const buffer = encodeTileIndex({
      maxDepth: 0,
      boundsMin: [0, 0, 0],
      boundsMax: [1, 1, 1],
      entries: [entry({ depth: 0, starCount: 1, bboxMin: [0, 0, 0], bboxMax: [1, 1, 1] })],
    });
    const decoded = decodeTileIndex(buffer);
    expect(decoded.depth.buffer).toBe(buffer);
    expect(decoded.starCount.buffer).toBe(buffer);
    expect(decoded.bboxMin.buffer).toBe(buffer);
  });

  it('rejeita buffer curto demais para o header', () => {
    const buffer = new ArrayBuffer(TILE_INDEX_HEADER_BYTES - 1);
    expect(() => decodeTileIndex(buffer)).toThrow(TileIndexDecodeError);
    expect(() => decodeTileIndex(buffer)).toThrow(/menos que o header/);
  });

  it('rejeita magic desconhecido', () => {
    const buffer = encodeTileIndex({ maxDepth: 0, boundsMin: [0, 0, 0], boundsMax: [0, 0, 0], entries: [] });
    new DataView(buffer).setUint32(0, 0xdeadbeef, true);
    expect(() => decodeTileIndex(buffer)).toThrow(/magic/);
  });

  it('rejeita schemaVersion diferente', () => {
    const buffer = encodeTileIndex({ maxDepth: 0, boundsMin: [0, 0, 0], boundsMax: [0, 0, 0], entries: [] });
    new DataView(buffer).setUint16(4, TILE_INDEX_SCHEMA_VERSION + 1, true);
    expect(() => decodeTileIndex(buffer)).toThrow(/schemaVersion/);
  });

  it('rejeita buffer mais curto do que o header declara', () => {
    const buffer = encodeTileIndex({
      maxDepth: 0,
      boundsMin: [0, 0, 0],
      boundsMax: [0, 0, 0],
      entries: [entry(), entry()],
    });
    const truncated = buffer.slice(0, buffer.byteLength - TILE_INDEX_BYTES_PER_ENTRY);
    expect(() => decodeTileIndex(truncated)).toThrow(/mas o buffer tem/);
  });

  it('rejeita buffer maior do que o header declara (append)', () => {
    const buffer = encodeTileIndex({ maxDepth: 0, boundsMin: [0, 0, 0], boundsMax: [0, 0, 0], entries: [] });
    const padded = new ArrayBuffer(buffer.byteLength + 4);
    new Uint8Array(padded).set(new Uint8Array(buffer));
    expect(() => decodeTileIndex(padded)).toThrow(/APPEND|mais que/);
  });

  it('tileIndexByteLength segue a aritmetica literal do layout', () => {
    expect(TILE_INDEX_HEADER_BYTES).toBe(40);
    expect(TILE_INDEX_BYTES_PER_ENTRY).toBe(44);
    expect(tileIndexByteLength(0)).toBe(40);
    expect(tileIndexByteLength(1)).toBe(84);
    expect(tileIndexByteLength(10)).toBe(480);
  });

  it('TILE_INDEX_MAGIC e o bytes "TIND" (0x54494E44)', () => {
    expect(TILE_INDEX_MAGIC).toBe(0x54494e44);
  });
});