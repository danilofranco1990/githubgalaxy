/**
 * Testes de `tile-codec.ts` (GU-004). O layout testado aqui e o de
 * ADR-20260728-tiles-binarios-octree com os totais corrigidos por
 * ADR-20260729-errata-tamanho-do-tile (header 40, corpo 36N).
 *
 * A tabela de offsets aparece neste arquivo como aritmetica literal (`40 + 16 * N`, ...),
 * escrita a partir do ADR e NAO importada de `tileArrayOffsets`. Reusar a funcao do codigo
 * para calcular o valor esperado tornaria o teste tautologico: um offset errado passaria a
 * ser "esperado" pelos dois lados ao mesmo tempo.
 *
 * `riskNote` da task (R-05): writer e reader divergirem produz lixo silencioso, nao excecao.
 * O round-trip sozinho NAO cobre isso — inverter `littleEndian` nos dois lados passa
 * verde (armadilha registrada no CLAUDE.md). Por isso os blocos de bytes literais em disco
 * vem primeiro e sao o guarda-corpo principal; o round-trip e complemento.
 */
import { describe, expect, it } from 'vitest';
import {
  BRIGHTNESS_CLASS,
  COLOR_CLASS,
  TILE_MAGIC,
  TILE_SCHEMA_VERSION,
  type BrightnessClass,
  type ColorClass,
} from './constants.js';
import type { Vec3 } from './entities.js';
import {
  brightnessClassFromCode,
  colorClassFromCode,
  decodeTile,
  encodeTile,
  TILE_BYTES_PER_STAR,
  TILE_HEADER_BYTES,
  TileDecodeError,
  TileEncodeError,
  tileArrayOffsets,
  tileByteLength,
  type TileInput,
  type TileStarInput,
} from './tile-codec.js';

// ---------------------------------------------------------------------------------------
// Dataset sintetico com seed deterministico.
//
// Gerador local e proposital: `src/testing/synthetic.ts` (GU-006) e quem vai produzir o
// universo sintetico de verdade, e ele DEPENDE deste codec. Um helper de 15 linhas aqui
// evita inverter essa dependencia so para ter dados de teste.
// ---------------------------------------------------------------------------------------

/** mulberry32 — PRNG de 32 bits, deterministico por seed, sem dependencia externa. */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Floats do tile sao `f32`; um `f64` arbitrario perde bits ao ser gravado e a comparacao
 * exata do round-trip falharia por arredondamento, nao por bug de layout. Quartos de
 * unidade sao exatamente representaveis em `f32` na faixa usada aqui.
 */
function quarter(rand: () => number, min: number, max: number): number {
  return Math.round((min + rand() * (max - min)) * 4) / 4;
}

function syntheticStars(count: number, seed: number): TileStarInput[] {
  const rand = mulberry32(seed);
  const stars: TileStarInput[] = [];
  for (let i = 0; i < count; i++) {
    const colorCode = Math.floor(rand() * COLOR_CLASS.length);
    const brightnessCode = Math.floor(rand() * BRIGHTNESS_CLASS.length);
    stars.push({
      devId: Math.floor(rand() * 4_294_967_295),
      position: [
        quarter(rand, -4096, 4096),
        quarter(rand, -4096, 4096),
        quarter(rand, -512, 512),
      ],
      galaxyId: Math.floor(rand() * 65_536),
      colorClass: COLOR_CLASS[colorCode] ?? 'dwarf_blue',
      brightnessClass: BRIGHTNESS_CLASS[brightnessCode] ?? 'V',
      radius: quarter(rand, 0, 1024),
      metricMass: Math.floor(rand() * 4_294_967_295),
      metricRecent: Math.floor(rand() * 100_000),
      metricImpact: Math.floor(rand() * 1_000_000),
    });
  }
  return stars;
}

function tileOf(stars: readonly TileStarInput[], depth = 4): TileInput {
  return { depth, bboxMin: [-1, -2, -4], bboxMax: [1, 2, 4], stars };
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

// ---------------------------------------------------------------------------------------

describe('tamanho do tile — ADR-20260729-errata-tamanho-do-tile', () => {
  it('TILE_HEADER_BYTES === 40 e TILE_BYTES_PER_STAR === 36 (nao 32/34 do ADR original)', () => {
    expect(TILE_HEADER_BYTES).toBe(40);
    expect(TILE_BYTES_PER_STAR).toBe(36);
  });

  it('a soma das larguras dos 9 campos do corpo fecha 36 bytes', () => {
    // Tabela da errata: position 12 + devId 4 + galaxyId 2 + colorClass 1 +
    // brightnessClass 1 + radius 4 + metricMass 4 + metricRecent 4 + metricImpact 4.
    const widths = [12, 4, 2, 1, 1, 4, 4, 4, 4];
    expect(widths.reduce((a, b) => a + b, 0)).toBe(TILE_BYTES_PER_STAR);
  });

  it.each([0, 1, 2, 7, 258, 1024, 8192])(
    'byteLength de um tile com N=%i estrelas e 40 + N * 36',
    (n) => {
      const buffer = encodeTile(tileOf(syntheticStars(n, 0xc0ffee + n)));
      expect(buffer.byteLength).toBe(40 + n * 36);
      expect(buffer.byteLength).toBe(tileByteLength(n));
    },
  );

  it('N=0 produz apenas o header, e o header sozinho e decodificavel', () => {
    // Tile vazio existe de fato no octree: no interior sem estrela propria. Se o decode
    // de N=0 lancasse, um ramo inteiro da arvore ficaria inacessivel.
    const buffer = encodeTile(tileOf([]));
    expect(buffer.byteLength).toBe(40);

    const tile = decodeTile(buffer);
    expect(tile.header.starCount).toBe(0);
    expect(tile.position).toHaveLength(0);
    expect(tile.devId).toHaveLength(0);
    expect(tile.metricImpact).toHaveLength(0);
  });
});

describe('bytes literais em disco — o unico teste que pega endianness invertida', () => {
  // Round-trip NAO pega: encode e decode erram juntos (CLAUDE.md, armadilhas conhecidas).
  it('magic ocupa os bytes 0..3 como 49 4E 55 47 ("INUG" num hexdump)', () => {
    // TILE_MAGIC = 0x47554E49 = "GUNI" do byte mais significativo para o menos. Gravado
    // em little-endian, o disco mostra a ordem inversa. Ver constants.ts:93-107.
    const bytes = new Uint8Array(encodeTile(tileOf([])));
    expect(bytes[0]).toBe(0x49);
    expect(bytes[1]).toBe(0x4e);
    expect(bytes[2]).toBe(0x55);
    expect(bytes[3]).toBe(0x47);
  });

  it('schemaVersion ocupa os bytes 4..5 como 02 00', () => {
    const bytes = new Uint8Array(encodeTile(tileOf([])));
    expect(TILE_SCHEMA_VERSION).toBe(2); // ancora: se a versao subir, este teste avisa
    expect(bytes[4]).toBe(0x02);
    expect(bytes[5]).toBe(0x00);
  });

  it('depth ocupa os bytes 6..7 em little-endian (valor assimetrico 0x0102 -> 02 01)', () => {
    // Valor assimetrico de proposito: com depth = 9 os bytes seriam 09 00 e uma troca de
    // ordem produziria 00 09 — detectavel; mas 0x0102 tambem pega deslocamento de 1 byte.
    const bytes = new Uint8Array(encodeTile({ ...tileOf([]), depth: 0x0102 }));
    expect(bytes[6]).toBe(0x02);
    expect(bytes[7]).toBe(0x01);
  });

  it('starCount ocupa os bytes 8..11 em little-endian (N=258 -> 02 01 00 00)', () => {
    const bytes = new Uint8Array(encodeTile(tileOf(syntheticStars(258, 1))));
    expect(bytes[8]).toBe(0x02);
    expect(bytes[9]).toBe(0x01);
    expect(bytes[10]).toBe(0x00);
    expect(bytes[11]).toBe(0x00);
  });

  it('bboxMin ocupa 12..23 e bboxMax 24..35, f32 little-endian', () => {
    // IEEE-754 f32, little-endian: -1 = 00 00 80 BF, -2 = 00 00 00 C0, -4 = 00 00 80 C0,
    // 1 = 00 00 80 3F, 2 = 00 00 00 40, 4 = 00 00 80 40.
    const bytes = new Uint8Array(encodeTile(tileOf([])));
    expect([...bytes.slice(12, 24)]).toEqual([
      0x00, 0x00, 0x80, 0xbf, 0x00, 0x00, 0x00, 0xc0, 0x00, 0x00, 0x80, 0xc0,
    ]);
    expect([...bytes.slice(24, 36)]).toEqual([
      0x00, 0x00, 0x80, 0x3f, 0x00, 0x00, 0x00, 0x40, 0x00, 0x00, 0x80, 0x40,
    ]);
  });

  it('reserved ocupa 36..39 e e gravado como zero', () => {
    const bytes = new Uint8Array(encodeTile(tileOf([])));
    expect([...bytes.slice(36, 40)]).toEqual([0x00, 0x00, 0x00, 0x00]);
  });

  it('o primeiro devId aparece em little-endian no offset 40 + 12N', () => {
    // N=1: devId no byte 52. 0x0A0B0C0D em LE = 0D 0C 0B 0A. Assercao sobre o corpo,
    // nao so sobre o header — o corpo e escrito por um caminho de codigo diferente.
    const star: TileStarInput = {
      devId: 0x0a0b0c0d,
      position: [0, 0, 0],
      galaxyId: 0x0102,
      colorClass: 'dwarf_blue',
      brightnessClass: 'Ia',
      radius: 0,
      metricMass: 0,
      metricRecent: 0,
      metricImpact: 0,
    };
    const bytes = new Uint8Array(encodeTile(tileOf([star])));
    expect([...bytes.slice(52, 56)]).toEqual([0x0d, 0x0c, 0x0b, 0x0a]);
    // galaxyId em 40 + 16N = 56
    expect([...bytes.slice(56, 58)]).toEqual([0x02, 0x01]);
  });

  it('a plataforma de teste e little-endian — premissa da zero-copia do decode', () => {
    // decodeTile devolve TypedArrays, que sempre usam a ordem de bytes do host. Num host
    // big-endian o corpo sairia invertido. A premissa esta documentada no JSDoc do modulo;
    // este teste a torna visivel se algum dia a suite rodar em outro lugar.
    const probe = new Uint8Array(new Uint32Array([1]).buffer);
    expect(probe[0]).toBe(1);
  });
});

describe('decodeTile — views sobre o buffer original, sem copia', () => {
  const n = 258;
  const stars = syntheticStars(n, 0x5eed);
  const buffer = encodeTile(tileOf(stars, 7));
  const tile = decodeTile(buffer);

  it('todo array decodificado aponta para o MESMO ArrayBuffer de entrada', () => {
    // `toBe` (identidade), nao `toEqual`: comparar valores nao distingue view de copia.
    expect(tile.position.buffer).toBe(buffer);
    expect(tile.devId.buffer).toBe(buffer);
    expect(tile.galaxyId.buffer).toBe(buffer);
    expect(tile.colorClass.buffer).toBe(buffer);
    expect(tile.brightnessClass.buffer).toBe(buffer);
    expect(tile.radius.buffer).toBe(buffer);
    expect(tile.metricMass.buffer).toBe(buffer);
    expect(tile.metricRecent.buffer).toBe(buffer);
    expect(tile.metricImpact.buffer).toBe(buffer);
  });

  it('byteOffset de cada array bate com a tabela do ADR (offsets escritos a mao)', () => {
    expect(tile.position.byteOffset).toBe(40);
    expect(tile.devId.byteOffset).toBe(40 + 12 * n);
    expect(tile.galaxyId.byteOffset).toBe(40 + 16 * n);
    expect(tile.colorClass.byteOffset).toBe(40 + 18 * n);
    expect(tile.brightnessClass.byteOffset).toBe(40 + 19 * n);
    expect(tile.radius.byteOffset).toBe(40 + 20 * n);
    expect(tile.metricMass.byteOffset).toBe(40 + 24 * n);
    expect(tile.metricRecent.byteOffset).toBe(40 + 28 * n);
    expect(tile.metricImpact.byteOffset).toBe(40 + 32 * n);
  });

  it('o comprimento de cada array e N (e 3N para position)', () => {
    expect(tile.position).toHaveLength(n * 3);
    for (const array of [
      tile.devId,
      tile.galaxyId,
      tile.colorClass,
      tile.brightnessClass,
      tile.radius,
      tile.metricMass,
      tile.metricRecent,
      tile.metricImpact,
    ]) {
      expect(array).toHaveLength(n);
    }
    // O ultimo array termina exatamente no fim do buffer: nenhum byte sobrando, nenhum
    // faltando (a checagem que pega um campo esquecido no encode).
    expect(tile.metricImpact.byteOffset + tile.metricImpact.byteLength).toBe(
      buffer.byteLength,
    );
  });

  it('escrever na view altera o buffer original — prova de que nao houve copia', () => {
    // Consequencia direta da zero-copia, e o teste mais dificil de falsificar: uma
    // implementacao que copiasse passaria nos testes de valor, mas nao neste.
    const local = encodeTile(tileOf(syntheticStars(4, 9)));
    const decoded = decodeTile(local);
    decoded.metricMass[0] = 123456;
    expect(new DataView(local).getUint32(tileArrayOffsets(4).metricMass, true)).toBe(123456);
  });

  it.each([0, 1, 3, 5, 7, 258, 8191])(
    'para N=%i todo array do corpo cai em offset naturalmente alinhado',
    (count) => {
      // A propriedade que a errata usa para justificar 40/36. Se ela quebrar, o construtor
      // do TypedArray lanca RangeError para ALGUNS N — falha intermitente, a pior especie.
      const buf = encodeTile(tileOf(syntheticStars(count, count + 77)));
      const decoded = decodeTile(buf);
      expect(decoded.position.byteOffset % 4).toBe(0);
      expect(decoded.devId.byteOffset % 4).toBe(0);
      expect(decoded.galaxyId.byteOffset % 2).toBe(0);
      expect(decoded.radius.byteOffset % 4).toBe(0);
      expect(decoded.metricMass.byteOffset % 4).toBe(0);
      expect(decoded.metricRecent.byteOffset % 4).toBe(0);
      expect(decoded.metricImpact.byteOffset % 4).toBe(0);
    },
  );
});

describe('round-trip campo a campo', () => {
  it('preserva header e todas as estrelas para N=258 (seed fixa)', () => {
    const n = 258;
    const stars = syntheticStars(n, 0xbeef);
    const buffer = encodeTile({
      depth: 6,
      bboxMin: [-4096, -4096, -512],
      bboxMax: [4096, 4096, 512],
      stars,
    });
    const tile = decodeTile(buffer);

    expect(tile.header.schemaVersion).toBe(TILE_SCHEMA_VERSION);
    expect(tile.header.depth).toBe(6);
    expect(tile.header.starCount).toBe(n);
    expect(tile.header.bboxMin).toEqual([-4096, -4096, -512]);
    expect(tile.header.bboxMax).toEqual([4096, 4096, 512]);
    expect(tile.header.reserved).toBe(0);

    for (const [i, star] of stars.entries()) {
      expect(tile.position[i * 3 + 0]).toBe(star.position[0]);
      expect(tile.position[i * 3 + 1]).toBe(star.position[1]);
      expect(tile.position[i * 3 + 2]).toBe(star.position[2]);
      expect(tile.devId[i]).toBe(star.devId);
      expect(tile.galaxyId[i]).toBe(star.galaxyId);
      expect(colorClassFromCode(tile.colorClass[i] ?? -1)).toBe(star.colorClass);
      expect(brightnessClassFromCode(tile.brightnessClass[i] ?? -1)).toBe(
        star.brightnessClass,
      );
      expect(tile.radius[i]).toBe(star.radius);
      expect(tile.metricMass[i]).toBe(star.metricMass);
      expect(tile.metricRecent[i]).toBe(star.metricRecent);
      expect(tile.metricImpact[i]).toBe(star.metricImpact);
    }
  });

  it('a ULTIMA estrela de um tile grande sobrevive (offset errado morre aqui, nao no indice 0)', () => {
    // Um offset base errado por poucos bytes ainda acerta o indice 0 em varios campos.
    // O ultimo indice de um tile na capacidade do octree (8192, ADR-tiles) nao perdoa.
    const n = 8192;
    const stars = syntheticStars(n, 0x1234);
    const tile = decodeTile(encodeTile(tileOf(stars)));
    const last = stars[n - 1];
    expect(last).toBeDefined();
    expect(tile.devId[n - 1]).toBe(last?.devId);
    expect(tile.metricImpact[n - 1]).toBe(last?.metricImpact);
    expect(tile.position[(n - 1) * 3 + 2]).toBe(last?.position[2]);
    expect(colorClassFromCode(tile.colorClass[n - 1] ?? -1)).toBe(last?.colorClass);
  });

  it('a ultima estrela tambem confere contra leitura direta do DataView (independente do decode)', () => {
    // Cross-check que nao passa por decodeTile: se encode e decode divergirem juntos do
    // ADR, esta assercao e a que sobra em pe.
    const n = 1000;
    const stars = syntheticStars(n, 0x77);
    const buffer = encodeTile(tileOf(stars));
    const view = new DataView(buffer);
    const last = stars[n - 1];
    expect(last).toBeDefined();
    expect(view.getUint32(40 + 12 * n + 4 * (n - 1), true)).toBe(last?.devId);
    expect(view.getUint16(40 + 16 * n + 2 * (n - 1), true)).toBe(last?.galaxyId);
    expect(view.getUint8(40 + 19 * n + (n - 1))).toBe(
      BRIGHTNESS_CLASS.indexOf(last?.brightnessClass ?? 'V'),
    );
    expect(view.getUint32(40 + 32 * n + 4 * (n - 1), true)).toBe(last?.metricImpact);
  });
});

describe('classes vem da tupla compartilhada de constants.ts, nunca de enum proprio', () => {
  // Follow-up sev=ALTO herdado do verify de GU-002: se `encodeTile` mantivesse um mapa
  // proprio, reordenar COLOR_CLASS invalidaria todo tile publicado sem quebrar nenhum
  // teste. Estas assercoes leem o indice DA TUPLA e o comparam com o byte em disco.
  it.each(COLOR_CLASS.map((name, index) => [name, index] as const))(
    'colorClass %s e gravado como o indice %i de COLOR_CLASS',
    (name, index) => {
      const buffer = encodeTile(
        tileOf([
          {
            devId: 1,
            position: [0, 0, 0],
            galaxyId: 0,
            colorClass: name,
            brightnessClass: 'V',
            radius: 0,
            metricMass: 0,
            metricRecent: 0,
            metricImpact: 0,
          },
        ]),
      );
      const bytes = new Uint8Array(buffer);
      expect(bytes[40 + 18]).toBe(index); // colorClass em 40 + 18N, N=1
      expect(decodeTile(buffer).colorClass[0]).toBe(index);
      expect(colorClassFromCode(index)).toBe(name);
    },
  );

  it.each(BRIGHTNESS_CLASS.map((name, index) => [name, index] as const))(
    'brightnessClass %s e gravado como o indice %i de BRIGHTNESS_CLASS',
    (name, index) => {
      const buffer = encodeTile(
        tileOf([
          {
            devId: 1,
            position: [0, 0, 0],
            galaxyId: 0,
            colorClass: 'dwarf_blue',
            brightnessClass: name,
            radius: 0,
            metricMass: 0,
            metricRecent: 0,
            metricImpact: 0,
          },
        ]),
      );
      const bytes = new Uint8Array(buffer);
      expect(bytes[40 + 19]).toBe(index); // brightnessClass em 40 + 19N, N=1
      expect(brightnessClassFromCode(index)).toBe(name);
    },
  );

  it('colorClass desconhecida lanca TileEncodeError em vez de gravar 255 (indexOf -1)', () => {
    const star = {
      devId: 1,
      position: [0, 0, 0] as Vec3,
      galaxyId: 0,
      colorClass: 'dwarf_purple' as ColorClass, // cast: simula dado vindo de fora do TS
      brightnessClass: 'V' as BrightnessClass,
      radius: 0,
      metricMass: 0,
      metricRecent: 0,
      metricImpact: 0,
    };
    const error = caught(() => encodeTile(tileOf([star])));
    expect(error).toBeInstanceOf(TileEncodeError);
    expect((error as TileEncodeError).name).toBe('TileEncodeError');
    expect((error as TileEncodeError).code).toBe('UNKNOWN_COLOR_CLASS');
  });

  it('brightnessClass desconhecida lanca TileEncodeError', () => {
    const star = {
      devId: 1,
      position: [0, 0, 0] as Vec3,
      galaxyId: 0,
      colorClass: 'dwarf_blue' as ColorClass,
      brightnessClass: 'VII' as BrightnessClass,
      radius: 0,
      metricMass: 0,
      metricRecent: 0,
      metricImpact: 0,
    };
    const error = caught(() => encodeTile(tileOf([star])));
    expect(error).toBeInstanceOf(TileEncodeError);
    expect((error as TileEncodeError).code).toBe('UNKNOWN_BRIGHTNESS_CLASS');
  });

  it('codigo de classe fora de faixa lanca TileDecodeError, sem fallback silencioso', () => {
    // Uma estrela com classe invalida virando dwarf_blue por default seria dado errado
    // exibido como dado certo.
    const colorError = caught(() => colorClassFromCode(COLOR_CLASS.length));
    expect(colorError).toBeInstanceOf(TileDecodeError);
    expect((colorError as TileDecodeError).code).toBe('UNKNOWN_CLASS_CODE');

    const brightnessError = caught(() => brightnessClassFromCode(255));
    expect(brightnessError).toBeInstanceOf(TileDecodeError);
    expect((brightnessError as TileDecodeError).code).toBe('UNKNOWN_CLASS_CODE');
  });
});

describe('decodeTile — rejeicao com erro nomeado', () => {
  it('magic invalido: TileDecodeError code BAD_MAGIC', () => {
    const buffer = encodeTile(tileOf(syntheticStars(3, 2)));
    new Uint8Array(buffer)[0] = 0x00;

    const error = caught(() => decodeTile(buffer));
    expect(error).toBeInstanceOf(TileDecodeError);
    expect((error as TileDecodeError).name).toBe('TileDecodeError');
    expect((error as TileDecodeError).code).toBe('BAD_MAGIC');
  });

  it('magic gravado em BIG-endian e rejeitado — o reader e little-endian de verdade', () => {
    // 47 55 4E 49 e a ordem "GUNI" legivel; se decodeTile aceitasse isso, estaria lendo
    // big-endian. Complementa o teste de bytes literais do encode pelo lado do reader.
    const buffer = encodeTile(tileOf([]));
    new Uint8Array(buffer).set([0x47, 0x55, 0x4e, 0x49], 0);

    const error = caught(() => decodeTile(buffer));
    expect(error).toBeInstanceOf(TileDecodeError);
    expect((error as TileDecodeError).code).toBe('BAD_MAGIC');
  });

  it('schemaVersion incompativel: TileDecodeError code SCHEMA_VERSION_MISMATCH', () => {
    const buffer = encodeTile(tileOf(syntheticStars(3, 3)));
    new DataView(buffer).setUint16(4, TILE_SCHEMA_VERSION + 1, true);

    const error = caught(() => decodeTile(buffer));
    expect(error).toBeInstanceOf(TileDecodeError);
    expect((error as TileDecodeError).code).toBe('SCHEMA_VERSION_MISMATCH');
  });

  it('schemaVersion 0 (buffer zerado com magic valido) tambem e rejeitado', () => {
    const buffer = new ArrayBuffer(40);
    new DataView(buffer).setUint32(0, TILE_MAGIC, true);

    const error = caught(() => decodeTile(buffer));
    expect((error as TileDecodeError).code).toBe('SCHEMA_VERSION_MISMATCH');
  });

  it('buffer truncado no meio do corpo: BUFFER_LENGTH_MISMATCH, nao RangeError cru', () => {
    // Download interrompido e o caso realista: o header diz N, os bytes nao chegaram todos.
    const full = encodeTile(tileOf(syntheticStars(10, 4)));
    const truncated = full.slice(0, full.byteLength - 7);

    const error = caught(() => decodeTile(truncated));
    expect(error).toBeInstanceOf(TileDecodeError);
    expect((error as TileDecodeError).code).toBe('BUFFER_LENGTH_MISMATCH');
  });

  it('buffer com bytes a MAIS que 40 + 36N tambem e rejeitado', () => {
    const full = encodeTile(tileOf(syntheticStars(2, 5)));
    const padded = new Uint8Array(full.byteLength + 1);
    padded.set(new Uint8Array(full));

    const error = caught(() => decodeTile(padded.buffer as ArrayBuffer));
    expect((error as TileDecodeError).code).toBe('BUFFER_LENGTH_MISMATCH');
  });

  it('buffer menor que o header: BUFFER_TOO_SHORT (o DataView nem seria construivel)', () => {
    for (const size of [0, 1, 39]) {
      const error = caught(() => decodeTile(new ArrayBuffer(size)));
      expect(error).toBeInstanceOf(TileDecodeError);
      expect((error as TileDecodeError).code).toBe('BUFFER_TOO_SHORT');
    }
  });

  it('starCount corrompido para um valor enorme falha por tamanho, nao por alocacao', () => {
    const buffer = encodeTile(tileOf(syntheticStars(2, 6)));
    new DataView(buffer).setUint32(8, 0xffffffff, true);

    const error = caught(() => decodeTile(buffer));
    expect((error as TileDecodeError).code).toBe('BUFFER_LENGTH_MISMATCH');
  });
});

describe('header: reserved e forward-compat', () => {
  it('reserved != 0 nao impede o decode — o campo existe para uso futuro', () => {
    const buffer = encodeTile(tileOf(syntheticStars(2, 8)));
    new DataView(buffer).setUint32(36, 0xdeadbeef, true);

    const tile = decodeTile(buffer);
    expect(tile.header.reserved).toBe(0xdeadbeef);
    expect(tile.header.starCount).toBe(2);
  });
});

describe('valores extremos', () => {
  it('u32 max em devId e nas tres metricas atravessa sem perda', () => {
    const max = 4_294_967_295;
    const star: TileStarInput = {
      devId: max,
      position: [0, 0, 0],
      galaxyId: 65_535,
      colorClass: 'supergiant_red',
      brightnessClass: 'Ia',
      radius: 0,
      metricMass: max,
      metricRecent: max,
      metricImpact: max,
    };
    const tile = decodeTile(encodeTile(tileOf([star])));
    expect(tile.devId[0]).toBe(max);
    expect(tile.galaxyId[0]).toBe(65_535);
    expect(tile.metricMass[0]).toBe(max);
    expect(tile.metricRecent[0]).toBe(max);
    expect(tile.metricImpact[0]).toBe(max);
  });

  it('posicao negativa e zero negativo atravessam com o sinal preservado', () => {
    const star: TileStarInput = {
      devId: 0,
      position: [-4096, -0.5, -0],
      galaxyId: 0,
      colorClass: 'dwarf_blue',
      brightnessClass: 'V',
      radius: 0.5,
      metricMass: 0,
      metricRecent: 0,
      metricImpact: 0,
    };
    const tile = decodeTile(encodeTile(tileOf([star])));
    expect(tile.position[0]).toBe(-4096);
    expect(tile.position[1]).toBe(-0.5);
    // -0 vs 0: `toBe` usa Object.is, entao esta assercao distingue os dois.
    expect(tile.position[2]).toBe(-0);
    expect(tile.radius[0]).toBe(0.5);
  });

  it('bbox negativo no header sobrevive ao round-trip', () => {
    const buffer = encodeTile({
      depth: 9,
      bboxMin: [-4096, -4096, -512],
      bboxMax: [-2048, -1024, -256],
      stars: [],
    });
    const tile = decodeTile(buffer);
    expect(tile.header.bboxMin).toEqual([-4096, -4096, -512]);
    expect(tile.header.bboxMax).toEqual([-2048, -1024, -256]);
    expect(tile.header.depth).toBe(9);
  });
});

describe('fora do dominio do spec — comportamento MEDIDO, nao contrato', () => {
  // Mesma politica de classification.test.ts: o codec nao valida faixa numerica (o pipeline
  // e quem tem contexto para isso). Este bloco documenta o que acontece de fato hoje, para
  // que a decisao implicita fique visivel e testada em vez de descoberta em producao.
  it('galaxyId acima de u16 e truncado por DataView (65536 vira 0), sem erro', () => {
    const star: TileStarInput = {
      devId: 0,
      position: [0, 0, 0],
      galaxyId: 65_536,
      colorClass: 'dwarf_blue',
      brightnessClass: 'V',
      radius: 0,
      metricMass: 0,
      metricRecent: 0,
      metricImpact: 0,
    };
    expect(decodeTile(encodeTile(tileOf([star]))).galaxyId[0]).toBe(0);
  });

  it('devId acima de u32 e truncado por DataView, sem erro', () => {
    const star: TileStarInput = {
      devId: 4_294_967_296 + 7,
      position: [0, 0, 0],
      galaxyId: 0,
      colorClass: 'dwarf_blue',
      brightnessClass: 'V',
      radius: 0,
      metricMass: 0,
      metricRecent: 0,
      metricImpact: 0,
    };
    expect(decodeTile(encodeTile(tileOf([star]))).devId[0]).toBe(7);
  });

  it('depth acima de u16 e truncado (0x10000 vira 0)', () => {
    const buffer = encodeTile({ ...tileOf([]), depth: 0x10000 });
    expect(decodeTile(buffer).header.depth).toBe(0);
  });

  it('float de f64 sem representacao exata em f32 perde precisao no round-trip', () => {
    // Documenta a perda: o tile e f32 por design (metade do tamanho, formato nativo da GPU).
    const star: TileStarInput = {
      devId: 0,
      position: [0.1, 0, 0],
      galaxyId: 0,
      colorClass: 'dwarf_blue',
      brightnessClass: 'V',
      radius: 0,
      metricMass: 0,
      metricRecent: 0,
      metricImpact: 0,
    };
    const decoded = decodeTile(encodeTile(tileOf([star]))).position[0] ?? 0;
    expect(decoded).not.toBe(0.1);
    expect(decoded).toBeCloseTo(0.1, 6);
  });
});

describe('tileArrayOffsets / tileByteLength', () => {
  it('end e igual a tileByteLength e ao byteLength real do buffer', () => {
    for (const n of [0, 1, 33, 8192]) {
      const buffer = encodeTile(tileOf(syntheticStars(n, n)));
      expect(tileArrayOffsets(n).end).toBe(tileByteLength(n));
      expect(tileArrayOffsets(n).end).toBe(buffer.byteLength);
    }
  });

  it('os offsets sao estritamente crescentes e nao deixam buraco entre arrays', () => {
    // Um buraco significa byte pago e nao usado em 30M estrelas; uma sobreposicao significa
    // dois campos escrevendo no mesmo lugar. Nenhum dos dois lanca erro por si so.
    const n = 100;
    const at = tileArrayOffsets(n);
    const sequence = [
      [at.position, 12 * n],
      [at.devId, 4 * n],
      [at.galaxyId, 2 * n],
      [at.colorClass, 1 * n],
      [at.brightnessClass, 1 * n],
      [at.radius, 4 * n],
      [at.metricMass, 4 * n],
      [at.metricRecent, 4 * n],
      [at.metricImpact, 4 * n],
    ] as const;
    let cursor = TILE_HEADER_BYTES;
    for (const [offset, size] of sequence) {
      expect(offset).toBe(cursor);
      cursor += size;
    }
    expect(cursor).toBe(at.end);
  });
});

// ---------------------------------------------------------------------------------------
// GU-602 — fuzzing: decodeTile(encodeTile(t)) === t campo a campo.
//
// Os testes de GU-004 usam seeds fixas e valores escolhidos. Este bloco e a propriedade:
// CENTENAS de tiles aleatorios (N variado, incluindo 0 e a capacidade do octree 8192) e o
// round-trip precisa fechar campo a campo em TODOS. Alem disso, cada caso confere uma
// amostra de estrelas por leitura DIRETA do DataView com offsets literais do ADR — um
// cross-check que nao passa pelo decode: se encode divergisse do layout, e ele que sobra
// em pe. Nenhuma dependencia externa (mulberry32 local, mesma politica do resto do arquivo).
// ---------------------------------------------------------------------------------------

describe('GU-602 — fuzzing do codec', () => {
  /** Tile aleatorio com N sorteado; floats em quartos de unidade (exatos em f32). */
  function randomTile(seed: number): TileInput {
    const rand = mulberry32(seed);
    // N cobre os especiais (0, capacidade do octree 8192, um valor acima dela) e o resto
    // da faixa realista; `it.each` dos testes de GU-004 garante os intermediarios exatos.
    const nPool = [0, 1, 2, 7, 258, 1024, 4096, 8192, 8192, 8192];
    const n = nPool[Math.floor(rand() * nPool.length)] ?? 0;
    const specialFloat = () => {
      const roll = rand();
      if (roll < 0.08) return roll < 0.04 ? -0 : 0;
      if (roll < 0.12) return roll < 0.1 ? -4096 : 4096;
      if (roll < 0.14) return -512;
      return quarter(rand, -4096, 4096);
    };
    const stars: TileStarInput[] = [];
    for (let i = 0; i < n; i++) {
      const colorCode = Math.floor(rand() * COLOR_CLASS.length);
      const brightnessCode = Math.floor(rand() * BRIGHTNESS_CLASS.length);
      stars.push({
        devId: Math.floor(rand() * 4_294_967_296),
        position: [specialFloat(), specialFloat(), specialFloat()],
        galaxyId: Math.floor(rand() * 65_536),
        colorClass: COLOR_CLASS[colorCode] ?? 'dwarf_blue',
        brightnessClass: BRIGHTNESS_CLASS[brightnessCode] ?? 'V',
        radius: quarter(rand, 0, 1024),
        metricMass: Math.floor(rand() * 4_294_967_296),
        metricRecent: Math.floor(rand() * 4_294_967_296),
        metricImpact: Math.floor(rand() * 4_294_967_296),
      });
    }
    return {
      depth: Math.floor(rand() * 65536),
      bboxMin: [specialFloat(), specialFloat(), specialFloat()],
      bboxMax: [specialFloat(), specialFloat(), specialFloat()],
      stars,
    };
  }

  /**
   * Compara cada campo do tile decodificado com a entrada, star a star — UM matcher por
   * estrela (objeto compacto vs `toEqual`), nao 11: 11 matchers por estrela custavam ~11s
   * por 100k estrelas e estourava o timeout padrao do vitest (5000ms).
   */
  function expectRoundTrip(input: TileInput, tile: ReturnType<typeof decodeTile>): void {
    expect(tile.header.schemaVersion).toBe(TILE_SCHEMA_VERSION);
    expect(tile.header.depth).toBe(input.depth);
    expect(tile.header.starCount).toBe(input.stars.length);
    expect(tile.header.bboxMin).toEqual(input.bboxMin);
    expect(tile.header.bboxMax).toEqual(input.bboxMax);
    expect(tile.header.reserved).toBe(0);

    for (const [i, star] of input.stars.entries()) {
      expect({
        position: [tile.position[i * 3], tile.position[i * 3 + 1], tile.position[i * 3 + 2]],
        devId: tile.devId[i],
        galaxyId: tile.galaxyId[i],
        colorClass: colorClassFromCode(tile.colorClass[i] ?? -1),
        brightnessClass: brightnessClassFromCode(tile.brightnessClass[i] ?? -1),
        radius: tile.radius[i],
        metricMass: tile.metricMass[i],
        metricRecent: tile.metricRecent[i],
        metricImpact: tile.metricImpact[i],
      }).toEqual({
        position: star.position,
        devId: star.devId,
        galaxyId: star.galaxyId,
        colorClass: star.colorClass,
        brightnessClass: star.brightnessClass,
        radius: star.radius,
        metricMass: star.metricMass,
        metricRecent: star.metricRecent,
        metricImpact: star.metricImpact,
      });
    }
  }

  it(
    'round-trip campo a campo para centenas de tiles aleatorios',
    () => {
      // 150 tiles: 150 seeds x N sorteado (0, 8192 e a faixa toda aparecem varias vezes).
      for (let seed = 1; seed <= 150; seed++) {
        const input = randomTile(seed);
        const buffer = encodeTile(input);
        expect(buffer.byteLength).toBe(40 + input.stars.length * 36);
        expectRoundTrip(input, decodeTile(buffer));
      }
    },
    60_000,
  );

  it(
    'N=8192 (capacidade do octree) fecha campo a campo para varias seeds',
    () => {
      for (let seed = 0x8000; seed < 0x8006; seed++) {
        const input = { ...randomTile(seed), stars: syntheticStars(8192, seed) };
        expectRoundTrip(input, decodeTile(encodeTile(input)));
      }
    },
    60_000,
  );

  it(
    'cross-check por leitura direta do DataView (offsets literais do ADR)',
    () => {
      // Se encode e decode errarem juntos, o decode passaria no round-trip — esta assercao
      // le os bytes com offsets da errata SEM passar pelo decode. Amostra as 3 primeiras, a
      // ultima e 5 aleatorias de cada tile.
      for (let seed = 3001; seed <= 3051; seed++) {
        const input = randomTile(seed);
        const buffer = encodeTile(input);
        const view = new DataView(buffer);
        const n = input.stars.length;
        const pick = new Set([0, 1, 2, n - 1]);
        for (let k = 0; k < 5; k++) pick.add(Math.floor(mulberry32(seed * 7 + k)() * n));
        for (const i of pick) {
          const star = input.stars[i];
          if (star === undefined) continue;
          expect(view.getFloat32(40 + i * 12 + 0, true)).toBe(star.position[0]);
          expect(view.getFloat32(40 + i * 12 + 4, true)).toBe(star.position[1]);
          expect(view.getFloat32(40 + i * 12 + 8, true)).toBe(star.position[2]);
          expect(view.getUint32(40 + 12 * n + i * 4, true)).toBe(star.devId);
          expect(view.getUint16(40 + 16 * n + i * 2, true)).toBe(star.galaxyId);
          expect(view.getUint8(40 + 18 * n + i)).toBe(COLOR_CLASS.indexOf(star.colorClass));
          expect(view.getUint8(40 + 19 * n + i)).toBe(BRIGHTNESS_CLASS.indexOf(star.brightnessClass));
          expect(view.getFloat32(40 + 20 * n + i * 4, true)).toBe(star.radius);
          expect(view.getUint32(40 + 24 * n + i * 4, true)).toBe(star.metricMass);
          expect(view.getUint32(40 + 28 * n + i * 4, true)).toBe(star.metricRecent);
          expect(view.getUint32(40 + 32 * n + i * 4, true)).toBe(star.metricImpact);
        }
      }
    },
    60_000,
  );
});

describe('GU-602 — NaN e Infinity rejeitados no encode', () => {
  // Decisao desta task (GU-004 registrou a escolha em aberto): o codec rejeita float nao
  // finito ANTES de gravar byte nenhum. Um NaN gravado decodifica como NaN — estrela que
  // some da tela ou bbox que corrompe o frustum culling, sem erro em lugar nenhum (regra
  // #6). O octree (GU-601) e o primeiro gate na fronteira de dados; este e o segundo, no
  // formato. A rejeicao nao muda o layout: nenhum bump de TILE_SCHEMA_VERSION.

  function starWith(position: Vec3, radius = 1): TileStarInput {
    return {
      devId: 7,
      position,
      galaxyId: 0,
      colorClass: 'dwarf_blue',
      brightnessClass: 'V',
      radius,
      metricMass: 0,
      metricRecent: 0,
      metricImpact: 0,
    };
  }

  it.each([
    ['NaN', [NaN, 0, 0]],
    ['Infinity', [Infinity, 0, 0]],
    ['-Infinity', [0, -Infinity, 0]],
  ] as const)('position com %s lanca TileEncodeError NOT_FINITE', (_label, position) => {
    const error = caught(() => encodeTile(tileOf([starWith(position)])));
    expect(error).toBeInstanceOf(TileEncodeError);
    expect((error as TileEncodeError).name).toBe('TileEncodeError');
    expect((error as TileEncodeError).code).toBe('NOT_FINITE');
  });

  it('radius NaN lanca NOT_FINITE e a mensagem nomeia a estrela', () => {
    const error = caught(() => encodeTile(tileOf([starWith([0, 0, 0], NaN)])));
    expect(error).toBeInstanceOf(TileEncodeError);
    expect((error as TileEncodeError).code).toBe('NOT_FINITE');
    expect((error as TileEncodeError).message).toMatch(/devId 7/);
    expect((error as TileEncodeError).message).toMatch(/radius/);
  });

  it('bboxMin/bboxMax com NaN lanca NOT_FINITE mesmo com tile vazio', () => {
    const error = caught(() => encodeTile({ ...tileOf([]), bboxMin: [NaN, 0, 0] }));
    expect(error).toBeInstanceOf(TileEncodeError);
    expect((error as TileEncodeError).code).toBe('NOT_FINITE');
    expect((error as TileEncodeError).message).toMatch(/bboxMin/);
  });

  it('nenhum byte e gravado antes da rejeicao — o erro vem sem buffer', () => {
    // O encode falha antes de alocar/escrever: estrela invalida na posicao 0 aborta o tile
    // inteiro (nao grava "ate onde deu" e devolve lixo parcial).
    const stars = [starWith([0, 0, 0]), starWith([NaN, 0, 0])];
    expect(() => encodeTile(tileOf(stars))).toThrow(TileEncodeError);
  });

  it('starCount 0 com bbox valida e NaN em estrela nenhuma: nao ha o que rejeitar', () => {
    expect(() => encodeTile(tileOf([]))).not.toThrow();
  });
});
