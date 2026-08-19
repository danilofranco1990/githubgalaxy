/**
 * Testes de `search-codec.ts` (GU-702).
 *
 * O layout testado aqui e o documentado no cabecalho do modulo: header de 16 bytes
 * (magic u32 + schemaVersion u16 + reserved u16 + entryCount u32 + payloadBytes u32) e
 * corpo AoS de 57 bytes por entrada (login 39 + devId u32 + position 3x f32 + galaxyId
 * u16).
 *
 * A tabela de offsets aparece neste arquivo como aritmetica literal (`16 + i * 57 + 39`,
 * ...), escrita a partir da spec e NAO importada do codec — reusar as constantes do
 * codigo tornaria o teste tautologico: um offset errado passaria a ser "esperado" pelos
 * dois lados ao mesmo tempo.
 *
 * `riskNote` da task (R-05): writer e reader divergirem produz lixo silencioso, nao
 * excecao. O round-trip sozinho NAO cobre isso — inverter `littleEndian` nos dois lados
 * passa verde (armadilha registrada no CLAUDE.md). Por isso os blocos de bytes literais
 * em disco vem primeiro e sao o guarda-corpo principal; o round-trip e complemento.
 */
import { describe, expect, it } from 'vitest';
import { SEARCH_INDEX_MAGIC, SEARCH_INDEX_SCHEMA_VERSION } from './constants.js';
import {
  SEARCH_INDEX_BYTES_PER_ENTRY,
  SEARCH_INDEX_HEADER_BYTES,
  SEARCH_INDEX_LOGIN_BYTES,
  SearchIndexDecodeError,
  SearchIndexEncodeError,
  decodeSearchShard,
  encodeSearchShard,
  searchShardByteLength,
  type SearchIndexEntry,
} from './search-codec.js';

// ---------------------------------------------------------------------------------------
// Bytes literais em disco — o guarda-corpo de endianness (armadilha do CLAUDE.md)
// ---------------------------------------------------------------------------------------

describe('bytes literais do shard (little-endian explícito — round-trip e cego)', () => {
  it('header de 1 entrada: magic, schemaVersion, reserved, count e payloadBytes', () => {
    const buffer = encodeSearchShard([
      {
        login: 'octocat',
        devId: 42,
        position: [1.5, -2.25, 0.5],
        galaxyId: 7,
      },
    ]);
    expect(buffer.byteLength).toBe(16 + 57);

    const bytes = new Uint8Array(buffer);
    // magic 0x53455243 em little-endian -> 43 52 45 53 ("CRES" em disco, padrao do
    // projeto — o mesmo "INUG" do TILE_MAGIC; ver constants.ts).
    expect([...bytes.subarray(0, 4)]).toEqual([0x43, 0x52, 0x45, 0x53]);
    // schemaVersion u16 LE = 1
    expect([...bytes.subarray(4, 6)]).toEqual([0x01, 0x00]);
    // reserved u16 = 0
    expect([...bytes.subarray(6, 8)]).toEqual([0x00, 0x00]);
    // entryCount u32 LE = 1
    expect([...bytes.subarray(8, 12)]).toEqual([0x01, 0x00, 0x00, 0x00]);
    // payloadBytes u32 LE = 57 (1 entrada x 57 B)
    expect([...bytes.subarray(12, 16)]).toEqual([0x39, 0x00, 0x00, 0x00]);
  });

  it('entrada unica: login zero-padded + devId + position f32 + galaxyId, offsets literais', () => {
    const buffer = encodeSearchShard([
      {
        login: 'octocat',
        devId: 42,
        position: [1.5, -2.25, 0.5],
        galaxyId: 7,
      },
    ]);
    const bytes = new Uint8Array(buffer);

    // login no offset 16, largura fixa 39, zero-padded apos 'octocat' (6 bytes).
    const loginBytes = bytes.subarray(16, 16 + 39);
    // 'octocat' em ASCII: o=0x6f c=0x63 t=0x74 o=0x6f c=0x63 a=0x61 (t=0x74 fica no
    // pad — o campo tem 6 bytes de 'octoca'... nao: o login completo tem 7 bytes; aqui
    // conferimos os 6 primeiros e o sétimo, e depois o zero-padding dos 32 restantes.
    expect([...loginBytes.subarray(0, 6)]).toEqual([0x6f, 0x63, 0x74, 0x6f, 0x63, 0x61]);
    expect(loginBytes[6]).toBe(0x74);
    expect([...loginBytes.subarray(7)]).toEqual(new Array(32).fill(0));

    // devId u32 LE = 42 no offset 16 + 39 = 55.
    expect([...bytes.subarray(55, 59)]).toEqual([0x2a, 0x00, 0x00, 0x00]);
    // position f32 LE no offset 59: 1.5 = 0x3FC00000, -2.25 = 0xC0100000, 0.5 = 0x3F000000.
    expect([...bytes.subarray(59, 63)]).toEqual([0x00, 0x00, 0xc0, 0x3f]);
    expect([...bytes.subarray(63, 67)]).toEqual([0x00, 0x00, 0x10, 0xc0]);
    expect([...bytes.subarray(67, 71)]).toEqual([0x00, 0x00, 0x00, 0x3f]);
    // galaxyId u16 LE = 7 no offset 71.
    expect([...bytes.subarray(71, 73)]).toEqual([0x07, 0x00]);
  });

  it('login de 39 caracteres ocupa o campo inteiro, sem byte de terminacao', () => {
    const login39 = 'a'.repeat(39);
    const buffer = encodeSearchShard([{ login: login39, devId: 1, position: [0, 0, 0], galaxyId: 0 }]);
    const bytes = new Uint8Array(buffer);
    const loginBytes = bytes.subarray(16, 16 + 39);
    expect([...loginBytes]).toEqual(new Array(39).fill(0x61));
    // O campo termina exatamente onde o devId comeca: nenhum zero de terminacao.
    expect(bytes[55]).toBe(0x01);
    const decoded = decodeSearchShard(buffer);
    expect(decoded.entries[0]?.login).toBe(login39);
  });

  it('magic errado nao decodifica (endianness invertida no header pega aqui)', () => {
    const buffer = encodeSearchShard([{ login: 'x', devId: 1, position: [0, 0, 0], galaxyId: 0 }]);
    // Big-endian do magic: 53 45 52 43 em vez de 43 52 45 53.
    const swapped = new Uint8Array(buffer);
    swapped[0] = 0x53;
    swapped[1] = 0x45;
    swapped[2] = 0x52;
    swapped[3] = 0x43;
    const error = caught(() => decodeSearchShard(swapped.buffer));
    expect(error).toBeInstanceOf(SearchIndexDecodeError);
    expect((error as SearchIndexDecodeError).code).toBe('BAD_MAGIC');
  });
});

// ---------------------------------------------------------------------------------------
// Tamanhos e constantes
// ---------------------------------------------------------------------------------------

describe('constantes do layout', () => {
  it('header 16, login 39, entrada 57 (39 + 4 + 12 + 2) — a soma fecha o contrato', () => {
    expect(SEARCH_INDEX_HEADER_BYTES).toBe(16);
    expect(SEARCH_INDEX_LOGIN_BYTES).toBe(39);
    expect(SEARCH_INDEX_BYTES_PER_ENTRY).toBe(39 + 4 + 12 + 2);
  });

  it.each([0, 1, 2, 7, 258, 23_000])('byteLength de um shard com E=%i entradas e 16 + 57E', (n) => {
    const buffer = encodeSearchShard(syntheticEntries(n, 0x702 + n));
    expect(buffer.byteLength).toBe(16 + n * 57);
    expect(buffer.byteLength).toBe(searchShardByteLength(n));
  });

  it('E=0 produz apenas o header, e o header sozinho e decodificavel', () => {
    const buffer = encodeSearchShard([]);
    expect(buffer.byteLength).toBe(16);
    const shard = decodeSearchShard(buffer);
    expect(shard.entryCount).toBe(0);
    expect(shard.entries).toEqual([]);
  });
});

// ---------------------------------------------------------------------------------------
// Round-trip e valores exatos
// ---------------------------------------------------------------------------------------

describe('round-trip encode/decode', () => {
  it('entradas preservam login original, devId u32, position f32 e galaxyId u16 exatos', () => {
    const entries: SearchIndexEntry[] = [
      { login: 'octocat', devId: 42, position: [1.5, -2.25, 0.5], galaxyId: 7 },
      // Bordas dos campos de largura fixa.
      { login: 'a', devId: 1, position: [0, 0, 0], galaxyId: 0 },
      { login: 'x'.repeat(39), devId: 4_294_967_295, position: [-4096, 4096, -512], galaxyId: 65_535 },
      // Quartos exatos de unidade sao representaveis em f32 — valores arbitrarios nao.
      { login: 'MiXeD-CaSe', devId: 123_456_789, position: [0.25, -0.75, 2.5], galaxyId: 1 },
    ];
    const decoded = decodeSearchShard(encodeSearchShard(entries));
    expect(decoded.schemaVersion).toBe(SEARCH_INDEX_SCHEMA_VERSION);
    expect(decoded.entryCount).toBe(4);
    expect(decoded.payloadBytes).toBe(4 * 57);
    expect(decoded.entries).toHaveLength(4);
    expect(decoded.entries[0]).toEqual(entries[0]);
    expect(decoded.entries[1]).toEqual(entries[1]);
    expect(decoded.entries[2]).toEqual(entries[2]);
    expect(decoded.entries[3]).toEqual(entries[3]);
  });

  it('ordem das entradas e preservada (o codec nao reordena — contrato do pipeline)', () => {
    const entries: SearchIndexEntry[] = [
      { login: 'zeta', devId: 3, position: [0, 0, 0], galaxyId: 0 },
      { login: 'alpha', devId: 1, position: [0, 0, 0], galaxyId: 0 },
      { login: 'beta', devId: 2, position: [0, 0, 0], galaxyId: 0 },
    ];
    const decoded = decodeSearchShard(encodeSearchShard(entries));
    expect(decoded.entries.map((entry) => entry.login)).toEqual(['zeta', 'alpha', 'beta']);
  });

  it('login com byte zero interno e impossivel por construcao (ASCII); espacos sao literais', () => {
    // Espacos nao existem em login GitHub, mas se entrarem, sao parte do login — o
    // padding so acontece apos o fim da string, nunca dentro dela.
    const entries: SearchIndexEntry[] = [
      { login: 'ab cd', devId: 1, position: [0, 0, 0], galaxyId: 0 },
    ];
    const decoded = decodeSearchShard(encodeSearchShard(entries));
    expect(decoded.entries[0]?.login).toBe('ab cd');
  });
});

// ---------------------------------------------------------------------------------------
// Erros nomeados do decode (fronteira da rede)
// ---------------------------------------------------------------------------------------

describe('decodeSearchShard — erros nomeados com code', () => {
  const one = () =>
    encodeSearchShard([{ login: 'octocat', devId: 42, position: [1.5, -2.25, 0.5], galaxyId: 7 }]);

  it('buffer menor que o header -> BUFFER_TOO_SHORT', () => {
    const error = caught(() => decodeSearchShard(new ArrayBuffer(15)));
    expect(error).toBeInstanceOf(SearchIndexDecodeError);
    expect((error as SearchIndexDecodeError).code).toBe('BUFFER_TOO_SHORT');
  });

  it('magic errado -> BAD_MAGIC (nomeado, nao RangeError cru)', () => {
    const bytes = new Uint8Array(one());
    bytes[0] = 0x00;
    const error = caught(() => decodeSearchShard(bytes.buffer));
    expect(error).toBeInstanceOf(SearchIndexDecodeError);
    expect((error as SearchIndexDecodeError).code).toBe('BAD_MAGIC');
    expect(String(error)).toContain(SEARCH_INDEX_MAGIC.toString(16));
  });

  it('schemaVersion diferente -> SCHEMA_VERSION_MISMATCH', () => {
    const bytes = new Uint8Array(one());
    bytes[4] = 0x02; // schemaVersion LE u16 = 2
    const error = caught(() => decodeSearchShard(bytes.buffer));
    expect(error).toBeInstanceOf(SearchIndexDecodeError);
    expect((error as SearchIndexDecodeError).code).toBe('SCHEMA_VERSION_MISMATCH');
  });

  it('payloadBytes inconsistente com entryCount -> BUFFER_LENGTH_MISMATCH', () => {
    const bytes = new Uint8Array(one());
    bytes[12] = 0x40; // payloadBytes 0x40 = 64 != 57
    const error = caught(() => decodeSearchShard(bytes.buffer));
    expect(error).toBeInstanceOf(SearchIndexDecodeError);
    expect((error as SearchIndexDecodeError).code).toBe('BUFFER_LENGTH_MISMATCH');
  });

  it('buffer truncado no meio do corpo -> BUFFER_LENGTH_MISMATCH (nunca decode parcial)', () => {
    const full = one();
    const error = caught(() => decodeSearchShard(full.slice(0, full.byteLength - 7)));
    expect(error).toBeInstanceOf(SearchIndexDecodeError);
    expect((error as SearchIndexDecodeError).code).toBe('BUFFER_LENGTH_MISMATCH');
  });

  it('buffer maior que o declarado (append) -> BUFFER_LENGTH_MISMATCH', () => {
    const full = one();
    const padded = new Uint8Array(full.byteLength + 3);
    padded.set(new Uint8Array(full));
    const error = caught(() => decodeSearchShard(padded.buffer));
    expect(error).toBeInstanceOf(SearchIndexDecodeError);
    expect((error as SearchIndexDecodeError).code).toBe('BUFFER_LENGTH_MISMATCH');
  });
});

// ---------------------------------------------------------------------------------------
// Erros nomeados do encode (fronteira do build)
// ---------------------------------------------------------------------------------------

describe('encodeSearchShard — erros nomeados com code (nunca lixo em silencio)', () => {
  const base = (): SearchIndexEntry => ({ login: 'ok', devId: 1, position: [0, 0, 0], galaxyId: 0 });

  it('login vazio -> EMPTY_LOGIN', () => {
    const error = caught(() => encodeSearchShard([{ ...base(), login: '' }]));
    expect(error).toBeInstanceOf(SearchIndexEncodeError);
    expect((error as SearchIndexEncodeError).code).toBe('EMPTY_LOGIN');
  });

  it('login acima de 39 bytes -> LOGIN_TOO_LONG (nunca truncar: dev sumiria da busca)', () => {
    const error = caught(() => encodeSearchShard([{ ...base(), login: 'a'.repeat(40) }]));
    expect(error).toBeInstanceOf(SearchIndexEncodeError);
    expect((error as SearchIndexEncodeError).code).toBe('LOGIN_TOO_LONG');
    expect(String(error)).toContain('40');
  });

  it('posicao NaN ou Infinity -> NOT_FINITE (gate duplo do tile-codec)', () => {
    const nanError = caught(() => encodeSearchShard([{ ...base(), position: [Number.NaN, 0, 0] }]));
    expect(nanError).toBeInstanceOf(SearchIndexEncodeError);
    expect((nanError as SearchIndexEncodeError).code).toBe('NOT_FINITE');
    const infError = caught(() =>
      encodeSearchShard([{ ...base(), position: [0, Number.POSITIVE_INFINITY, 0] }]),
    );
    expect(infError).toBeInstanceOf(SearchIndexEncodeError);
    expect((infError as SearchIndexEncodeError).code).toBe('NOT_FINITE');
  });
});

// ---------------------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------------------

/** mulberry32 — PRNG deterministico por seed, sem dependencia externa. */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function syntheticEntries(count: number, seed: number): SearchIndexEntry[] {
  const rand = mulberry32(seed);
  const entries: SearchIndexEntry[] = [];
  for (let i = 0; i < count; i++) {
    const length = 1 + Math.floor(rand() * 39);
    let login = '';
    for (let c = 0; c < length; c++) {
      const alphabet = 'abcdefghijklmnopqrstuvwxyz0123456789-';
      login += alphabet[Math.floor(rand() * alphabet.length)] ?? 'a';
    }
    entries.push({
      login,
      devId: Math.floor(rand() * 4_294_967_295),
      position: [
        Math.round((rand() * 8192 - 4096) * 4) / 4,
        Math.round((rand() * 8192 - 4096) * 4) / 4,
        Math.round((rand() * 1024 - 512) * 4) / 4,
      ],
      galaxyId: Math.floor(rand() * 65_536),
    });
  }
  return entries;
}

/** Captura a excecao para permitir assercao sobre `name`/`code`, nao so sobre "lancou". */
function caught(fn: () => unknown): unknown {
  try {
    fn();
  } catch (error) {
    return error;
  }
  throw new Error('esperava excecao, mas a chamada retornou normalmente');
}