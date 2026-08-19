// Testes do indice de busca estatico particionado por prefixo de login (GU-702, L7-02).
//
// Cobre os criterios de aceite:
//   #1  /search/{version}/{aa}.bin — particao pelos DOIS primeiros caracteres (lower)
//   #2  entrada: login + dev_id u32 + position 3x f32 + galaxy_id u16 (fly-to sem
//       segundo request)
//   #3  shard sintetico de ~23.000 logins realistas < 300 KB comprimido (brotli q11,
//       PRNG seedado — estavel entre execucoes)
//   #4  manifest.json lista SOMENTE os shards existentes e suas contagens (o cliente
//       nunca pede shard inexistente)
//   #5  logins com < 2 caracteres entram no shard especial '_' (assim como logins com
//       caracter fora de [a-z0-9] nos 2 primeiros — decisao documentada no modulo)
//   #6  busca case-insensitive: chave normalizada em minusculas, valor original
//       preservado para exibicao
//   #7  login conhecido esta no shard esperado e decodifica com a posicao correta
//
// Parte 1 — unit puro (particionamento, keys, normalizacao, manifest Zod, CLI parse).
// Parte 2 — integracao local (--out): conteudo decodificado, determinismo, criterio #3.
// Parte 3 — upload (fake S3 HTTP no papel do MinIO, mesmo padrao do dev-shards.test).

import { createServer, type IncomingHttpHeaders, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { brotliDecompressSync } from 'node:zlib';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Pool } from 'pg';
import { afterAll, describe, expect, it } from 'vitest';
import { decodeSearchShard } from '@gu/schema';
import { GALAXIES_SQL } from '../tile/publish.js';
import {
  parseBuildSearchIndexArgs,
  runBuildSearchIndexCli,
} from '../cli.js';
import {
  SEARCH_ALPHANUMERIC_SHARD_KEYS,
  SEARCH_EXCLUDED_COUNTS_SQL,
  SEARCH_DEVS_PAGE_SQL,
  SEARCH_INDEX_CONTENT_TYPE,
  SEARCH_INDEX_MAX_COMPRESSED_BYTES,
  SEARCH_SPECIAL_SHARD_KEY,
  buildSearchIndex,
  formatSearchIndexReport,
  normalizeSearchDevRow,
  searchIndexManifestSchema,
  searchManifestKey,
  searchShardKey,
  searchShardKeyOf,
  type SearchDevRowRaw,
  type SearchIndexManifest,
} from './search-index.js';

/** Versao valida de path usada nos testes (formato ISO do build). */
const VERSION = '2026-08-18T12:00:00.000Z';

// ---------------------------------------------------------------------------
// Parte 1 — unit puro
// ---------------------------------------------------------------------------

describe('searchShardKeyOf — particao pelos 2 primeiros chars do login (aceites #1/#5/#6)', () => {
  it('login conhecido cai no shard esperado (aceite #7): lower(login).slice(0, 2)', () => {
    expect(searchShardKeyOf('octocat').key).toBe('oc');
    expect(searchShardKeyOf('torvalds').key).toBe('to');
    expect(searchShardKeyOf('aBc').key).toBe('ab');
    expect(searchShardKeyOf('0xDEADBEEF').key).toBe('0x');
    expect(searchShardKeyOf('9z').key).toBe('9z');
  });

  it('case-insensitive (aceite #6): chave em minusculas, valor original preservado', () => {
    expect(searchShardKeyOf('GitHub').key).toBe('gi');
    expect(searchShardKeyOf('GITHUB').key).toBe('gi');
    expect(searchShardKeyOf('github').key).toBe('gi');
  });

  it('logins com menos de 2 caracteres entram no shard especial _ (aceite #5)', () => {
    expect(searchShardKeyOf('a').key).toBe(SEARCH_SPECIAL_SHARD_KEY);
    expect(searchShardKeyOf('x').key).toBe(SEARCH_SPECIAL_SHARD_KEY);
    expect(searchShardKeyOf('7').key).toBe(SEARCH_SPECIAL_SHARD_KEY);
    expect(searchShardKeyOf('a').reason).toBe('short');
  });

  it("'-' e qualquer char fora de [a-z0-9] nos 2 primeiros caem no '_' (decisao do modulo)", () => {
    expect(searchShardKeyOf('-foo').key).toBe(SEARCH_SPECIAL_SHARD_KEY);
    expect(searchShardKeyOf('a-bc').key).toBe(SEARCH_SPECIAL_SHARD_KEY);
    expect(searchShardKeyOf('_x').key).toBe(SEARCH_SPECIAL_SHARD_KEY);
    expect(searchShardKeyOf('-foo').reason).toBe('sparse');
    expect(searchShardKeyOf('a-bc').reason).toBe('sparse');
  });

  it('fronteira: 2 chars exatos entram, 1 char nao; digitos sao shard valido', () => {
    expect(searchShardKeyOf('ab').key).toBe('ab');
    expect(searchShardKeyOf('ab').reason).toBe('normal');
    expect(searchShardKeyOf('a').reason).toBe('short');
    expect(searchShardKeyOf('01').key).toBe('01');
    expect(searchShardKeyOf('01').reason).toBe('normal');
  });
});

describe('searchShardKey / searchManifestKey — paths versionados', () => {
  it('key exata: search/{version}/{aa}.bin e search/{version}/_.bin', () => {
    expect(searchShardKey(VERSION, 'ab')).toBe(`search/${VERSION}/ab.bin`);
    expect(searchShardKey(VERSION, SEARCH_SPECIAL_SHARD_KEY)).toBe(`search/${VERSION}/_.bin`);
    expect(searchManifestKey(VERSION)).toBe(`search/${VERSION}/manifest.json`);
  });

  it('versao invalida ou chave fora do keyspace lancam', () => {
    expect(() => searchShardKey('../evil', 'ab')).toThrow(RangeError);
    expect(() => searchShardKey(VERSION, 'a-')).toThrow(RangeError);
    expect(() => searchShardKey(VERSION, 'A')).toThrow(RangeError);
    expect(() => searchShardKey(VERSION, 'abc')).toThrow(RangeError);
  });
});

describe('normalizeSearchDevRow — fronteira da leitura (nunca entrada inventada)', () => {
  const GALAXY_MAP = new Map<string, number>([
    ['Go', 0],
    ['JavaScript', 1],
    ['unknown', 2],
  ]);
  const valid: SearchDevRowRaw = {
    dev_id: '42',
    login: 'octocat',
    galaxy_id: 'Go',
    pos_x: 1.5,
    pos_y: -2.25,
    pos_z: 0.5,
  };

  it('linha valida vira entrada com galaxy_id ja resolvido para u16 (ordem do manifest)', () => {
    expect(normalizeSearchDevRow(valid, GALAXY_MAP)).toEqual({
      devId: 42,
      login: 'octocat',
      position: [1.5, -2.25, 0.5],
      galaxyId: 0,
    });
  });

  it('galaxy_id fora da tabela aborta (nunca indice inventado — regra #7)', () => {
    expect(() => normalizeSearchDevRow({ ...valid, galaxy_id: 'Ruby' }, GALAXY_MAP)).toThrow(/Ruby/);
    expect(() => normalizeSearchDevRow({ ...valid, galaxy_id: null }, GALAXY_MAP)).toThrow(/fora da tabela/);
  });

  it('dev_id fora de u32, login vazio e posicao corrompida abortam', () => {
    expect(() => normalizeSearchDevRow({ ...valid, dev_id: '0' }, GALAXY_MAP)).toThrow(TypeError);
    expect(() => normalizeSearchDevRow({ ...valid, dev_id: '4294967296' }, GALAXY_MAP)).toThrow(TypeError);
    expect(() => normalizeSearchDevRow({ ...valid, login: '' }, GALAXY_MAP)).toThrow(TypeError);
    expect(() => normalizeSearchDevRow({ ...valid, pos_x: null }, GALAXY_MAP)).toThrow(/NULL/);
    expect(() => normalizeSearchDevRow({ ...valid, pos_y: Number.NaN }, GALAXY_MAP)).toThrow(/nao finita/);
    expect(() => normalizeSearchDevRow({ ...valid, pos_z: Number.POSITIVE_INFINITY }, GALAXY_MAP)).toThrow(/nao finita/);
  });
});

describe('searchIndexManifestSchema — fronteira Zod do manifest (aceite #4 + regra 6)', () => {
  const base = {
    version: VERSION,
    generatedAt: VERSION,
    shards: [
      { key: 'ab', path: 'ab.bin', entries: 2 },
      { key: 'oc', path: 'oc.bin', entries: 1 },
    ],
    shardsCount: 2,
    devsCount: 4,
    special: { key: SEARCH_SPECIAL_SHARD_KEY, path: '_.bin', entries: 1 },
  };

  it('manifest valido: so shards existentes, contagens que fecham, ordem lexicografica', () => {
    expect(searchIndexManifestSchema.safeParse(base).success).toBe(true);
  });

  it('special e opcional (so existe quando o shard _ tem devs)', () => {
    const withoutSpecial = { ...base, special: undefined, devsCount: 3 };
    expect(searchIndexManifestSchema.safeParse(withoutSpecial).success).toBe(true);
  });

  it('shardsCount divergente de shards.length e rejeitado (o manifest so lista existentes)', () => {
    expect(searchIndexManifestSchema.safeParse({ ...base, shardsCount: 3 }).success).toBe(false);
  });

  it('devsCount divergente da soma das entradas e rejeitado (regra 6 executavel)', () => {
    expect(searchIndexManifestSchema.safeParse({ ...base, devsCount: 99 }).success).toBe(false);
  });

  it('ordem nao lexicografica e chave invalida sao rejeitadas', () => {
    const shuffled = { ...base, shards: [base.shards[1], base.shards[0]] };
    expect(searchIndexManifestSchema.safeParse(shuffled).success).toBe(false);
    expect(
      searchIndexManifestSchema.safeParse({
        ...base,
        shards: [{ key: 'a-', path: 'a-.bin', entries: 1 }],
        shardsCount: 1,
        devsCount: 2,
      }).success,
    ).toBe(false);
  });

  it('chave nao-alphanumerica dentro do array de shards e rejeitada (o _ so entra em special)', () => {
    expect(
      searchIndexManifestSchema.safeParse({
        ...base,
        shards: [{ key: SEARCH_SPECIAL_SHARD_KEY, path: '_.bin', entries: 1 }, ...base.shards],
        shardsCount: 3,
        devsCount: 5,
      }).success,
    ).toBe(false);
  });
});

describe('parseBuildSearchIndexArgs (CLI) — mesmo contrato do build-dev-shards', () => {
  it('default: versao = instante do build (ISO com ms), sem --out (upload S3)', () => {
    const before = new Date().toISOString();
    const args = parseBuildSearchIndexArgs([]);
    const after = new Date().toISOString();
    expect(args.version >= before && args.version <= after).toBe(true);
    expect(args.outDir).toBeUndefined();
  });

  it('--version e --out sao aceitos; desconhecido e formato invalido lancam', () => {
    expect(parseBuildSearchIndexArgs(['--version', VERSION, '--out', '/tmp/x'])).toEqual({
      version: VERSION,
      outDir: '/tmp/x',
    });
    expect(() => parseBuildSearchIndexArgs(['--version', '2026-08-18'])).toThrow(RangeError);
    expect(() => parseBuildSearchIndexArgs(['--nope'])).toThrow(RangeError);
  });
});

// ---------------------------------------------------------------------------
// Parte 2 — integracao local (--out): conteudo, determinismo, criterio #3
// ---------------------------------------------------------------------------

/** PRNG deterministico (mulberry32) — o criterio #3 nao pode depender de sorte. */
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

const GALAXY_IDS = ['Go', 'JavaScript', 'Python', 'Rust', 'TypeScript', 'unknown', 'other'];

/** Palavras reais comecando com 'ab' (shard 'ab' do criterio #3) — logins realistas. */
const AB_WORDS = [
  'abandon', 'abandono', 'abacate', 'abacaxi', 'abacus', 'abalone', 'abasi', 'abate', 'abated',
  'abbey', 'abbott', 'abbrevi', 'abc', 'abdul', 'aberdeen', 'abernathy', 'abeyance', 'abhorrent',
  'abide', 'abigail', 'ability', 'abject', 'abjure', 'ablaze', 'able', 'abloom', 'ablution',
  'abnegate', 'abnormal', 'aboard', 'abode', 'abolish', 'abominable', 'abound', 'about', 'above',
  'abraham', 'abrasive', 'abreast', 'abridge', 'abroad', 'abrogate', 'abrupt', 'abscess',
  'abscond', 'absence', 'absent', 'absinthe', 'absolute', 'absolve', 'absorb', 'abstain',
  'abstract', 'absurd', 'abundance', 'abundant', 'abuse', 'abusive', 'abut', 'abuzz', 'aby',
  'abyss', 'abyssal',
];

/** Dev realista para o criterio #3 (login com prefixo 'ab', posicao em quartos de unidade). */
function realisticDev(i: number, rand: () => number): SearchDevRowRaw {
  const word = AB_WORDS[Math.floor(rand() * AB_WORDS.length)] ?? 'abandon';
  const digits = rand() < 0.3 ? `${Math.floor(rand() * 10000)}` : '';
  const galaxy = GALAXY_IDS[Math.floor(rand() * GALAXY_IDS.length)] ?? 'unknown';
  return {
    dev_id: String(i + 1),
    login: `${word}${digits}`,
    galaxy_id: galaxy,
    pos_x: Math.round((rand() * 8192 - 4096) * 4) / 4,
    pos_y: Math.round((rand() * 8192 - 4096) * 4) / 4,
    pos_z: Math.round((rand() * 1024 - 512) * 4) / 4,
  };
}

/** Fake do pool Postgres: responde por conteudo de cada SQL (padrao do repo). */
class FakePoolClient {
  devs: SearchDevRowRaw[] = [];
  galaxies: { id: string }[] = [];
  excluded: { not_in_universe: string; unpositioned: string } = {
    not_in_universe: '0',
    unpositioned: '0',
  };
  queries: string[] = [];

  query(sql: string, params?: unknown[]): { rows: unknown[] } {
    this.queries.push(sql);
    if (sql === GALAXIES_SQL) {
      return { rows: this.galaxies };
    }
    if (sql === SEARCH_DEVS_PAGE_SQL) {
      const cursor = Number(params?.[0] ?? 0);
      const pageSize = Number(params?.[1]);
      return {
        rows: this.devs
          .filter((dev) => Number(dev.dev_id) > cursor)
          .sort((a, b) => Number(a.dev_id) - Number(b.dev_id))
          .slice(0, pageSize),
      };
    }
    if (sql === SEARCH_EXCLUDED_COUNTS_SQL) {
      return { rows: [this.excluded] };
    }
    return { rows: [] };
  }
}

function fakePool(client: FakePoolClient): Pool {
  // `end` existe no CLI (finally do runBuildSearchIndexCli).
  return {
    query: (sql: string, params?: unknown[]) => client.query(sql, params),
    end: async () => {},
  } as unknown as Pool;
}

/** Cenario de build dos testes: devs com particoes variadas, incluindo o '_'. */
function seedCenario(client: FakePoolClient): void {
  client.galaxies = [
    { id: 'Go' },
    { id: 'JavaScript' },
    { id: 'Python' },
    { id: 'unknown' },
  ];
  client.devs = [
    {
      dev_id: '1',
      login: 'octocat',
      galaxy_id: 'Go',
      pos_x: 1.5,
      pos_y: -2.25,
      pos_z: 0.5,
    },
    {
      dev_id: '2',
      login: 'OctoCat2', // case misto: shard 'oc', valor original preservado
      galaxy_id: 'JavaScript',
      pos_x: -10.25,
      pos_y: 20.5,
      pos_z: 0,
    },
    {
      dev_id: '3',
      login: 'a', // < 2 chars -> shard especial '_'
      galaxy_id: 'Python',
      pos_x: 100,
      pos_y: 200,
      pos_z: 300,
    },
    {
      dev_id: '4',
      login: '-lead', // '-' nos 2 primeiros -> shard especial '_' (sparse)
      galaxy_id: 'unknown',
      pos_x: -1,
      pos_y: -2,
      pos_z: -3,
    },
    {
      dev_id: '5',
      login: '0xdead', // digitos sao shard valido
      galaxy_id: 'Go',
      pos_x: 0.25,
      pos_y: 0.5,
      pos_z: 0.75,
    },
  ];
}

function toArrayBuffer(buffer: Buffer): ArrayBuffer {
  // Buffer.buffer e ArrayBufferLike (pode ser SharedArrayBuffer em tese); o slice de um
  // Buffer node nunca e compartilhado — o cast documenta o invariante para o tsc strict.
  return buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength) as ArrayBuffer;
}

async function readShard(outDir: string, key: string): Promise<ReturnType<typeof decodeSearchShard>> {
  const compressed = await readFile(join(outDir, `${key}.bin`));
  const raw = brotliDecompressSync(compressed);
  return decodeSearchShard(toArrayBuffer(raw));
}

async function readManifest(outDir: string): Promise<SearchIndexManifest> {
  const compressed = await readFile(join(outDir, 'manifest.json'));
  const raw = brotliDecompressSync(compressed).toString('utf8');
  const parsed = searchIndexManifestSchema.safeParse(JSON.parse(raw));
  expect(parsed.success).toBe(true);
  if (!parsed.success) throw new Error('manifest invalido');
  return parsed.data;
}

describe('buildSearchIndex — integracao local (--out)', () => {
  const tempDirs: string[] = [];
  afterAll(async () => {
    await Promise.all(tempDirs.map((dir) => rm(dir, { recursive: true, force: true })));
  });

  async function tempDir(): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), 'gu702-'));
    tempDirs.push(dir);
    return dir;
  }

  it('aceite #7: login conhecido esta no shard esperado e decodifica com a posicao correta', async () => {
    const client = new FakePoolClient();
    seedCenario(client);
    const outDir = await tempDir();
    const result = await buildSearchIndex({
      pool: fakePool(client),
      version: VERSION,
      outDir,
      log: () => {},
    });

    expect(result.devsRead).toBe(5);
    expect(result.shardsWritten).toBe(2); // 'oc' e '0x' (soma de GALAXY_IDS nao importa aqui)
    expect(result.specialShard?.entries).toBe(2); // 'a' (short) + '-lead' (sparse)
    expect(result.shortLoginDevs).toBe(1);
    expect(result.sparseDevs).toBe(1);

    const oc = await readShard(outDir, 'oc');
    expect(oc.entryCount).toBe(2);
    // Ordem do shard e contrato: (login lowercase, devId) ascendente.
    // 'octocat' < 'octocat2' (lowercase), logo octocat vem antes de OctoCat2.
    expect(oc.entries.map((entry) => entry.login)).toEqual(['octocat', 'OctoCat2']);
    const octocat = oc.entries.find((entry) => entry.devId === 1);
    expect(octocat).toBeDefined();
    expect(octocat?.login).toBe('octocat');
    expect(octocat?.position).toEqual([1.5, -2.25, 0.5]);
    expect(octocat?.galaxyId).toBe(0); // 'Go' na ordem de GALAXY_IDS do cenario

    const special = await readShard(outDir, SEARCH_SPECIAL_SHARD_KEY);
    expect(special.entries.map((entry) => entry.login)).toEqual(['-lead', 'a']);

    const hex = await readShard(outDir, '0x');
    expect(hex.entries).toHaveLength(1);
    expect(hex.entries[0]?.position).toEqual([0.25, 0.5, 0.75]);
  });

  it('aceite #6: chave em minusculas, valor original preservado para exibicao', async () => {
    const client = new FakePoolClient();
    seedCenario(client);
    const outDir = await tempDir();
    await buildSearchIndex({ pool: fakePool(client), version: VERSION, outDir, log: () => {} });

    const oc = await readShard(outDir, 'oc');
    const octocat2 = oc.entries.find((entry) => entry.devId === 2);
    // O login armazenado e o ORIGINAL ('OctoCat2'), nao o lowercase.
    expect(octocat2?.login).toBe('OctoCat2');
  });

  it('aceite #4: manifest lista SOMENTE shards existentes, com contagens e ordem lexicografica', async () => {
    const client = new FakePoolClient();
    seedCenario(client);
    const outDir = await tempDir();
    await buildSearchIndex({ pool: fakePool(client), version: VERSION, outDir, log: () => {} });

    const manifest = await readManifest(outDir);
    expect(manifest.version).toBe(VERSION);
    expect(manifest.shards.map((shard) => shard.key)).toEqual(['0x', 'oc']); // lexicografica
    expect(manifest.shards).toEqual([
      { key: '0x', path: '0x.bin', entries: 1 },
      { key: 'oc', path: 'oc.bin', entries: 2 },
    ]);
    expect(manifest.shardsCount).toBe(2);
    expect(manifest.devsCount).toBe(5);
    expect(manifest.special).toEqual({ key: '_', path: '_.bin', entries: 2 });
    // 'ab' nao existe no cenario e NAO aparece no manifest (aceite #4).
    expect(manifest.shards.some((shard) => shard.key === 'ab')).toBe(false);
  });

  it('relatorio conta excluidos, posicionados-de-fora e vazios (regra 6 — corte nunca silencioso)', async () => {
    const client = new FakePoolClient();
    seedCenario(client);
    client.excluded = { not_in_universe: '7', unpositioned: '3' };
    const outDir = await tempDir();
    const logged: string[] = [];
    const result = await buildSearchIndex({
      pool: fakePool(client),
      version: VERSION,
      outDir,
      log: (message) => logged.push(message),
    });

    expect(result.devsExcludedNotInUniverse).toBe(7);
    expect(result.devsUnpositioned).toBe(3);
    // 1296 possiveis - 2 escritos = 1294 vazios, ausentes do manifest.
    expect(result.emptyShards).toHaveLength(SEARCH_ALPHANUMERIC_SHARD_KEYS - 2);
    expect(result.emptyShards).not.toContain('oc');
    expect(result.emptyShards).not.toContain('0x');
    const report = formatSearchIndexReport(result);
    expect(report).toContain('excluidos do universo (in_universe=false): 7');
    expect(report).toContain('sem posicao (fora dos tiles): 3');
    expect(report).toContain("logins < 2 chars: 1");
    expect(report).toContain('fora de [a-z0-9] nos 2 primeiros: 1');
    expect(report).toContain('vazios: 1294');
  });

  it('determinismo: shards sao byte-a-byte iguais; manifest e igual exceto generatedAt', async () => {
    const client1 = new FakePoolClient();
    const client2 = new FakePoolClient();
    seedCenario(client1);
    seedCenario(client2);
    const out1 = await tempDir();
    const out2 = await tempDir();
    await buildSearchIndex({ pool: fakePool(client1), version: VERSION, outDir: out1, log: () => {} });
    await buildSearchIndex({ pool: fakePool(client2), version: VERSION, outDir: out2, log: () => {} });
    // O conteudo (shards) e deterministico byte a byte: mesma entrada, mesmos bytes.
    expect(await readFile(join(out1, 'oc.bin'))).toEqual(await readFile(join(out2, 'oc.bin')));
    expect(await readFile(join(out1, '_.bin'))).toEqual(await readFile(join(out2, '_.bin')));
    // O manifest carrega generatedAt (instante do build) e nao pode ser byte-igual;
    // o restante — contagens, chaves, ordem — e identico.
    const manifest1 = await readManifest(out1);
    const manifest2 = await readManifest(out2);
    expect(manifest1.generatedAt).not.toBe(manifest2.generatedAt);
    expect(manifest1).toEqual({ ...manifest2, generatedAt: manifest1.generatedAt });
  });

  it('criterio #3: shard de ~23.000 logins realistas fica abaixo de 300 KB comprimido', async () => {
    const client = new FakePoolClient();
    client.galaxies = GALAXY_IDS.map((id) => ({ id }));
    const rand = mulberry32(0x702_702);
    client.devs = [];
    for (let i = 0; i < 23_000; i++) {
      client.devs.push(realisticDev(i, rand));
    }
    const outDir = await tempDir();
    const logged: string[] = [];
    const result = await buildSearchIndex({
      pool: fakePool(client),
      version: VERSION,
      outDir,
      log: (message) => logged.push(message),
    });

    expect(result.devsRead).toBe(23_000);
    expect(result.shardsWritten).toBe(1); // todos os logins comecam com 'ab'
    expect(result.overLimitShards).toEqual([]);
    const shard = await readShard(outDir, 'ab');
    expect(shard.entryCount).toBe(23_000);
    const compressed = await readFile(join(outDir, 'ab.bin'));
    expect(compressed.byteLength).toBeLessThan(SEARCH_INDEX_MAX_COMPRESSED_BYTES);
    // Margem documentada no header do modulo: ~1,31 MB cru -> bem abaixo de 300 KB com q11.
    expect(compressed.byteLength / 1024).toBeLessThan(280);
    const report = formatSearchIndexReport(result);
    expect(report).toContain('brotli min');
    expect(logged.some((line) => line.includes('ALERTA ALTO'))).toBe(false);
  }, 30_000); // q11 com 23k entradas leva alguns segundos — o teto de 300 KB e o ponto

  it('guards: version invalida e s3 obrigatorio sem outDir', async () => {
    const client = new FakePoolClient();
    seedCenario(client);
    await expect(
      buildSearchIndex({ pool: fakePool(client), version: '..', outDir: await tempDir() }),
    ).rejects.toThrow(RangeError);
    await expect(
      buildSearchIndex({ pool: fakePool(client), version: VERSION }),
    ).rejects.toThrow(/s3 e obrigatorio/);
  });

  it('login acima de 39 bytes aborta o build (nunca truncar em silencio)', async () => {
    const client = new FakePoolClient();
    seedCenario(client);
    client.devs.push({
      dev_id: '99',
      login: 'a'.repeat(40),
      galaxy_id: 'Go',
      pos_x: 0,
      pos_y: 0,
      pos_z: 0,
    });
    await expect(
      buildSearchIndex({ pool: fakePool(client), version: VERSION, outDir: await tempDir() }),
    ).rejects.toThrow(/LOGIN_TOO_LONG|acima do teto/);
  });

  it('runBuildSearchIndexCli (caminho do CLI): relatorio no out e exit 0; falha -> exit 1', async () => {
    const client = new FakePoolClient();
    seedCenario(client);
    const outDir = await tempDir();
    const outLines: string[] = [];
    const logged: string[] = [];
    let exitCode: number | null = null;
    await runBuildSearchIndexCli(['--version', VERSION, '--out', outDir], {
      pool: fakePool(client) as Pool,
      s3: { bucket: 'universe' },
      out: (message) => outLines.push(message),
      log: (message) => logged.push(message),
      setExitCode: (code) => { exitCode = code; },
    });
    expect(exitCode).toBeNull();
    expect(outLines.some((line) => line.startsWith('build-search-index'))).toBe(true);

    // Falha (galaxy_id fora da tabela) -> exit 1 com relatorio parcial.
    const broken = new FakePoolClient();
    seedCenario(broken);
    broken.devs.push({
      dev_id: '77',
      login: 'zzz',
      galaxy_id: 'Nope',
      pos_x: 0,
      pos_y: 0,
      pos_z: 0,
    });
    exitCode = null;
    await runBuildSearchIndexCli(['--version', VERSION, '--out', outDir], {
      pool: fakePool(broken) as Pool,
      s3: { bucket: 'universe' },
      out: () => {},
      log: (message) => logged.push(message),
      setExitCode: (code) => { exitCode = code; },
    });
    expect(exitCode).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// Parte 3 — upload (fake S3 HTTP): headers, retry, manifest por ultimo
// ---------------------------------------------------------------------------

interface FakeS3PutServer {
  server: Server;
  baseUrl: string;
  puts: Array<{ key: string; body: Uint8Array; headers: IncomingHttpHeaders }>;
  failPutKeys: string[];
  headCount: number;
}

async function startFakeS3Put(bucket = 'universe'): Promise<FakeS3PutServer> {
  const state: FakeS3PutServer = {
    server: createServer(),
    baseUrl: '',
    puts: [],
    failPutKeys: [],
    headCount: 0,
  };
  state.server.on('request', (req: IncomingMessage, res: ServerResponse) => {
    const rawPath = decodeURIComponent((req.url ?? '/').split('?')[0] ?? '').replace(/^\//, '');
    const key = rawPath.startsWith(`${bucket}/`) ? rawPath.slice(bucket.length + 1) : rawPath;
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const body = Buffer.concat(chunks);
      if (req.method === 'HEAD') {
        state.headCount += 1;
        res.writeHead(404);
        res.end();
        return;
      }
      if (req.method === 'PUT') {
        state.puts.push({ key, body: new Uint8Array(body), headers: req.headers });
        res.writeHead(state.failPutKeys.includes(key) ? 500 : 200);
        res.end();
        return;
      }
      res.writeHead(405);
      res.end();
    });
  });
  await new Promise<void>((resolve) => state.server.listen(0, '127.0.0.1', resolve));
  const address = state.server.address();
  if (address === null || typeof address === 'string') {
    throw new Error('fake S3 sem endereco');
  }
  state.baseUrl = `http://127.0.0.1:${address.port}`;
  return state;
}

describe('buildSearchIndex — upload (fake S3 HTTP)', () => {
  const servers: Server[] = [];
  afterAll(async () => {
    await Promise.all(servers.map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
  });

  const s3Of = (state: FakeS3PutServer) => ({
    bucket: 'universe',
    endpoint: state.baseUrl,
    forcePathStyle: true,
    accessKeyId: 'minio',
    secretAccessKey: 'minio123',
  });

  it('PUT com brotli, Content-Encoding br, Content-Type e Cache-Control immutable; sem HEAD; manifest por ultimo', async () => {
    const client = new FakePoolClient();
    seedCenario(client);
    const s3 = await startFakeS3Put();
    servers.push(s3.server);
    const result = await buildSearchIndex({ pool: fakePool(client), version: VERSION, s3: s3Of(s3) });

    const keys = s3.puts.map((entry) => entry.key);
    // A propriedade de atomicidade: o manifest so sobe DEPOIS de todos os shards.
    // (A ordem entre shards varia com a concorrencia do pool de 16 em flight.)
    expect(keys[keys.length - 1]).toBe(`search/${VERSION}/manifest.json`);
    expect(new Set(keys.slice(0, -1))).toEqual(
      new Set([
        `search/${VERSION}/_.bin`,
        `search/${VERSION}/0x.bin`,
        `search/${VERSION}/oc.bin`,
      ]),
    );
    for (const put of s3.puts) {
      expect(put.headers['content-encoding']).toBe('br');
      expect(put.headers['cache-control']).toBe('public, max-age=31536000, immutable');
      const decoded = brotliDecompressSync(Buffer.from(put.body));
      expect(decoded.length).toBeGreaterThan(0);
    }
    // Shards binarios e manifest JSON tem Content-Types distintos. O manifest e o
    // ultimo PUT garantido pela assercao de atomicidade acima.
    expect(s3.puts[0]?.headers['content-type']).toBe(SEARCH_INDEX_CONTENT_TYPE);
    expect(s3.puts[keys.length - 1]?.headers['content-type']).toBe('application/json; charset=utf-8');
    // Sem HEAD: o fake conta e o upload nao deve consultar nada (decisao 7).
    expect(s3.headCount).toBe(0);
    expect(result.manifestUploaded).toBe(true);
  });

  it('falha 5xx de um shard aborta SEM publicar o manifest (regra 6 — nunca silencioso)', async () => {
    const client = new FakePoolClient();
    seedCenario(client);
    const s3 = await startFakeS3Put();
    servers.push(s3.server);
    s3.failPutKeys = [`search/${VERSION}/oc.bin`];
    await expect(
      buildSearchIndex({ pool: fakePool(client), version: VERSION, s3: s3Of(s3) }),
    ).rejects.toThrow(AggregateError);
    // Os demais shards sobem mesmo assim (progresso util) e o erro lista as keys.
    expect(s3.puts.some((entry) => entry.key.endsWith('/0x.bin'))).toBe(true);
    // O manifest NAO sobe: shard faltando nunca vira indice publicado.
    expect(s3.puts.some((entry) => entry.key.endsWith('/manifest.json'))).toBe(false);
    const failed = s3.puts.filter((entry) => entry.key.endsWith('/oc.bin'));
    expect(failed.length).toBeGreaterThan(1); // 1a tentativa + retries
  }, 20_000); // backoff real (1s+2s+4s com jitter) — nao reduzir o backoff
});