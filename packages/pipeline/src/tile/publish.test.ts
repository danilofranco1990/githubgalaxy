// Testes do publish (GU-604): writer do manifest e publicacao atomica.
//
// Parte 1 — unit: pool fake (Postgres) + servidor fake de S3 (PUT/GET/LIST/
//   DELETE/HEAD reais sobre HTTP, como no writer.test.ts). Sem rede externa.
// Parte 2 — integracao contra o MinIO do compose (aceite #7): o fluxo de
//   publicacao REAL (PUT atomico, LIST com Delimiter, DeleteObjects) com pool
//   fake — a camada de dados ja e coberta na parte 1.
//
// Aceites cobertos:
//   #1 manifest validado por UniverseManifestSchema antes de publicar — invalido
//      aborta com ZERO PUTs de tiles;
//   #2 galaxies (GU-501) + nebulas (GU-405) + top N constellations (GU-406)
//      com totais ao lado dos incluidos (meta) e recorte honesto de posicao
//      NULL / no central NULL;
//   #3 latest.json so aponta para a nova versao DEPOIS que tiles + index +
//      manifest subiram;
//   #4 versoes anteriores permanecem serviveis (nao sao tocadas pela
//      publicacao; retencao respeita as N mais recentes);
//   #5 retencao: manter N (default 7), apagar as demais (manifest + tiles);
//   #6 falha no meio do upload de tiles NAO move o ponteiro latest.

import { createServer, type Server } from 'node:http';
import { brotliDecompressSync } from 'node:zlib';
import {
  CreateBucketCommand,
  DeleteBucketCommand,
  DeleteObjectsCommand,
  GetObjectCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import type { Pool } from 'pg';
import { encodeTile, UniverseManifestSchema, type TileStarInput } from '@gu/schema';
import { describe, expect, it, beforeAll, afterAll } from 'vitest';
import {
  LATEST_KEY,
  MANIFEST_FILE,
  PublishDataUnavailableError,
  PublishManifestError,
  TILE_INDEX_FILE,
  buildManifest,
  galaxyColor,
  manifestKey,
  publishVersion,
  tileIndexKey,
  type PublishManifestInput,
} from './publish.js';
import { TILE_CACHE_CONTROL, type TileToUpload, type TileWriterS3Options } from './writer.js';

const VERSION = '2026-08-16T00:00:00Z';
const BUCKET = 'universe';

// ---------------------------------------------------------------------------
// Dados sinteticos (encodeTile real de @gu/schema — contrato)
// ---------------------------------------------------------------------------

function makeTileBuffer(seed: number, starCount = 8): ArrayBuffer {
  const stars: TileStarInput[] = [];
  for (let i = 0; i < starCount; i++) {
    stars.push({
      devId: seed * 1000 + i,
      position: [seed + i * 0.01, seed * 2, seed * 3],
      galaxyId: seed % 200,
      colorClass: 'dwarf_blue',
      brightnessClass: 'V',
      radius: Math.sqrt(seed + i),
      metricMass: seed + i,
      metricRecent: 1,
      metricImpact: 0,
    });
  }
  return encodeTile({ depth: 0, bboxMin: [-1, -1, -1], bboxMax: [1, 1, 1], stars });
}

function tile(seed: number, depth = 0, x = 0, y = 0, z = 0): TileToUpload {
  return { depth, x, y, z, buffer: makeTileBuffer(seed) };
}

const INPUT: PublishManifestInput = {
  version: VERSION,
  bounds: { min: [-4096, -4096, -512], max: [4096, 4096, 512] },
  octree: { max_depth: 9, root_tile: '0/0/0/0', tile_capacity: 8192 },
  tileIndex: new Uint8Array([0x54, 0x49, 0x4e, 0x44, 1, 0, 0, 0]).buffer,
  tiles: [tile(1), tile(2, 1, 1, 1, 1)],
};

const silentLog = (): ((message: string) => void) => () => {};

// ---------------------------------------------------------------------------
// Fake S3 (HTTP real): PUT/HEAD/GET/LIST(Delimiter)/DELETE + injecao de falha
// ---------------------------------------------------------------------------

interface FakeS3 {
  server: Server;
  baseUrl: string;
  objects: Map<string, Uint8Array>;
  putHeaders: Map<string, Record<string, string | string[]>>;
  putCount: number;
  deletedKeys: string[];
  failPutStatuses: number[];
  failPutKeys: string[];
}

function s3Options(fake: FakeS3, bucket = BUCKET): TileWriterS3Options {
  return {
    bucket,
    endpoint: fake.baseUrl,
    region: 'us-east-1',
    forcePathStyle: true,
    accessKeyId: 'minioadmin',
    secretAccessKey: 'minioadmin',
  };
}

async function startFakeS3(): Promise<FakeS3> {
  const state: FakeS3 = {
    server: undefined as unknown as Server,
    baseUrl: '',
    objects: new Map(),
    putHeaders: new Map(),
    putCount: 0,
    deletedKeys: [],
    failPutStatuses: [],
    failPutKeys: [],
  };

  state.server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const rawPath = decodeURIComponent(url.pathname.replace(/^\//, ''));
    const key = rawPath.startsWith(`${BUCKET}/`) ? rawPath.slice(BUCKET.length + 1) : rawPath;
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      // DeleteObjects: POST /<bucket>?delete com corpo XML <Object><Key>...
      if (req.method === 'POST' && url.searchParams.has('delete')) {
        const body = Buffer.concat(chunks).toString('utf8');
        const keys = [...body.matchAll(/<Key>([^<]+)<\/Key>/g)].map((match) => match[1]!);
        for (const deletedKey of keys) {
          state.objects.delete(deletedKey);
          state.deletedKeys.push(deletedKey);
        }
        res.writeHead(200, { 'content-type': 'application/xml' });
        res.end('<?xml version="1.0" encoding="UTF-8"?><DeleteResult/>');
        return;
      }
      // ListObjectsV2: GET com list-type=2 — resposta XML (parser do SDK).
      if (req.method === 'GET' && url.searchParams.get('list-type') === '2') {
        const prefix = url.searchParams.get('prefix') ?? '';
        const delimiter = url.searchParams.get('delimiter');
        const contents: string[] = [];
        const commonPrefixes: string[] = [];
        for (const storedKey of state.objects.keys()) {
          if (!storedKey.startsWith(prefix)) continue;
          if (delimiter !== null) {
            const rest = storedKey.slice(prefix.length);
            const separator = rest.indexOf(delimiter);
            if (separator === -1) {
              contents.push(storedKey);
            } else {
              const common = prefix + rest.slice(0, separator + 1);
              if (!commonPrefixes.includes(common)) commonPrefixes.push(common);
            }
          } else {
            contents.push(storedKey);
          }
        }
        const contentsXml = contents
          .map((storedKey) => {
            const body = state.objects.get(storedKey);
            return `<Contents><Key>${storedKey}</Key><Size>${body?.byteLength ?? 0}</Size></Contents>`;
          })
          .join('');
        const prefixesXml = commonPrefixes.map((prefixValue) => `<CommonPrefixes><Prefix>${prefixValue}</Prefix></CommonPrefixes>`).join('');
        const xml =
          `<?xml version="1.0" encoding="UTF-8"?>` +
          `<ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">` +
          `<IsTruncated>false</IsTruncated><KeyCount>${contents.length + commonPrefixes.length}</KeyCount>` +
          `<MaxKeys>1000</MaxKeys>${contentsXml}${prefixesXml}</ListBucketResult>`;
        res.writeHead(200, { 'content-type': 'application/xml' });
        res.end(xml);
        return;
      }
      if (req.method === 'HEAD') {
        const status = state.objects.has(key) ? 200 : 404;
        res.writeHead(status);
        res.end();
        return;
      }
      if (req.method === 'GET') {
        const body = state.objects.get(key);
        if (body === undefined) {
          res.writeHead(404);
          res.end();
          return;
        }
        res.writeHead(200);
        res.end(body);
        return;
      }
      if (req.method === 'PUT') {
        state.putCount += 1;
        if (state.failPutKeys.includes(key)) {
          res.writeHead(500);
          res.end();
          return;
        }
        if (state.failPutStatuses.length > 0) {
          const status = state.failPutStatuses.shift()!;
          res.writeHead(status);
          res.end();
          return;
        }
        const body = Buffer.concat(chunks);
        state.objects.set(key, new Uint8Array(body));
        state.putHeaders.set(key, req.headers as Record<string, string | string[]>);
        res.writeHead(200);
        res.end();
        return;
      }
      res.writeHead(400);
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

// ---------------------------------------------------------------------------
// Pool fake (rota por prefixo de SQL — mesmo padrao dos fakes do pipeline)
// ---------------------------------------------------------------------------

type GalaxySeed = {
  id: string;
  name: string;
  pos_x: number;
  pos_y: number;
  pos_z: number;
  radius: number;
  dev_count: string;
  total_commits: string;
};
type NebulaSeed = {
  id: string;
  name: string;
  tags: string[];
  galaxy_id: string;
  pos_x: number | null;
  pos_y: number | null;
  pos_z: number | null;
  radius: number;
  density: number;
};
type ConstellationSeed = {
  id: string;
  name: string;
  galaxy_id: string | null;
  pos_x: number | null;
  pos_y: number | null;
  pos_z: number | null;
  member_count: string;
  total_commits: string;
  central_dev_id: string | null;
};

const DEFAULT_GALAXIES: GalaxySeed[] = [
  { id: 'Go', name: 'Go', pos_x: -300, pos_y: -200, pos_z: 0, radius: 420, dev_count: '6120044', total_commits: '8123400000' },
  { id: 'unknown', name: 'unknown', pos_x: 4090, pos_y: 4090, pos_z: 500, radius: 200, dev_count: '123456', total_commits: '987654' },
];

const DEFAULT_NEBULAS: NebulaSeed[] = [
  { id: 'neb_Go_grpc', name: 'gRPC', tags: ['grpc'], galaxy_id: 'Go', pos_x: -280, pos_y: -190, pos_z: 5, radius: 40, density: 0.5 },
  // Sem posicao (build fresco — L4 antes do L5): fora do manifest, contada.
  { id: 'neb_Go_fiber', name: 'Fiber', tags: ['fiber'], galaxy_id: 'Go', pos_x: null, pos_y: null, pos_z: null, radius: 30, density: 0.4 },
];

const DEFAULT_CONSTELLATIONS: ConstellationSeed[] = [
  { id: 'con_1', name: 'Google', galaxy_id: 'Go', pos_x: -250, pos_y: -180, pos_z: 10, member_count: '5000', total_commits: '999000', central_dev_id: '42' },
  { id: 'con_2', name: 'Sem central', galaxy_id: null, pos_x: 100, pos_y: 100, pos_z: 0, member_count: '10', total_commits: '50', central_dev_id: null },
  { id: 'con_3', name: 'Sem posicao', galaxy_id: 'Go', pos_x: null, pos_y: null, pos_z: null, member_count: '8', total_commits: '40', central_dev_id: '7' },
];

const COVERAGE_ROW = { coverage_pct: 87.4 };

const COMMIT_COVERAGE_ROW = {
  pushes_total: '95000000000',
  pushes_without_count: '0',
  min_target: '2011-02-12-00',
  max_target: '2026-08-02-14',
};

interface FakePoolSeed {
  galaxies?: GalaxySeed[];
  nebulas?: NebulaSeed[];
  constellations?: ConstellationSeed[];
  counts?: { devs?: string; repos?: string; orgs?: string; nebulas?: string };
  coverage?: { coverage_pct: number | null } | null;
  commitCoverage?: typeof COMMIT_COVERAGE_ROW | null;
}

class FakePool {
  seed: FakePoolSeed;

  constructor(seed: FakePoolSeed = {}) {
    this.seed = seed;
  }

  async query(sql: string): Promise<{ rows: unknown[] }> {
    const flat = sql.replace(/\s+/g, ' ').trim();
    if (flat.startsWith('SELECT COALESCE(SUM(pushes_total)')) {
      return { rows: this.seed.commitCoverage === null ? [] : [this.seed.commitCoverage ?? COMMIT_COVERAGE_ROW] };
    }
    if (flat.startsWith('SELECT id, name, pos_x, pos_y, pos_z, radius, dev_count')) {
      return { rows: this.seed.galaxies ?? DEFAULT_GALAXIES };
    }
    if (flat.startsWith('SELECT id, name, tags, galaxy_id')) {
      return { rows: this.seed.nebulas ?? DEFAULT_NEBULAS };
    }
    if (flat.startsWith('SELECT id, name, galaxy_id, pos_x, pos_y, pos_z, member_count')) {
      return { rows: this.seed.constellations ?? DEFAULT_CONSTELLATIONS };
    }
    if (flat.startsWith('SELECT count(*) AS total FROM devs')) {
      return { rows: [{ total: this.seed.counts?.devs ?? '12345678' }] };
    }
    if (flat.startsWith('SELECT count(*) AS total FROM repos')) {
      return { rows: [{ total: this.seed.counts?.repos ?? '9876543' }] };
    }
    if (flat.startsWith('SELECT count(*) AS total FROM orgs')) {
      return { rows: [{ total: this.seed.counts?.orgs ?? '4800000' }] };
    }
    if (flat.startsWith('SELECT count(*) AS total FROM nebulas')) {
      return { rows: [{ total: this.seed.counts?.nebulas ?? String(this.seed.nebulas?.length ?? DEFAULT_NEBULAS.length) }] };
    }
    if (flat.startsWith('SELECT coverage_pct FROM language_coverage_history')) {
      if (this.seed.coverage === null) return { rows: [] };
      return { rows: [this.seed.coverage ?? COVERAGE_ROW] };
    }
    throw new Error(`query nao esperada pelo fake pool: ${flat.slice(0, 80)}`);
  }
}

function fakePoolOf(seed: FakePoolSeed = {}): Pool {
  return new FakePool(seed) as unknown as Pool;
}

function withTiles(...extra: TileToUpload[]): PublishManifestInput {
  return { ...INPUT, tiles: [tile(1), tile(2, 1, 1, 1, 1), ...extra] };
}

// ---------------------------------------------------------------------------
// Parte 1 — unit
// ---------------------------------------------------------------------------

describe('galaxyColor — mapeamento da paleta (contrato entities.ts)', () => {
  it('chaves de GALAXY_COLORS usam a cor da paleta', () => {
    expect(galaxyColor('Go')).toBe('#00add8');
    expect(galaxyColor('JavaScript')).toBe('#f7df1e');
  });

  it('unknown tem cor propria (periferia, ADR-atribuicao)', () => {
    expect(galaxyColor('unknown')).toBe('#52525b');
  });

  it('mixed e linguagens fora da paleta caem em other — nunca cor inventada', () => {
    expect(galaxyColor('mixed')).toBe('#a1a1aa');
    expect(galaxyColor('Elm')).toBe('#a1a1aa');
  });
});

describe('buildManifest — montagem e validacao (aceites #1 e #2)', () => {
  it('monta manifest valido com galaxies, recorte de nebulas/constellations e totais', async () => {
    const { manifest, recorte } = await buildManifest(INPUT, { pool: fakePoolOf() });

    expect(manifest.galaxies).toHaveLength(2);
    expect(manifest.galaxies[0]).toMatchObject({
      id: 'Go',
      name: 'Go',
      color: '#00add8',
      position: [-300, -200, 0],
      radius: 420,
      stats: { dev_count: 6_120_044, total_commits: 8_123_400_000 },
    });

    // Nebulosa sem posicao sai do manifest, mas o total declara a verdade.
    expect(manifest.nebulas).toHaveLength(1);
    expect(manifest.nebulas[0]?.id).toBe('neb_Go_grpc');
    expect(manifest.meta.nebulas_included).toBe(1);
    expect(manifest.meta.total_nebulas).toBe(2);
    expect(recorte.nebulasSkippedNoPosition).toBe(1);

    // Constelacao sem central E sem posicao saem; galaxy_id NULL nao entra.
    expect(manifest.constellations).toHaveLength(1);
    expect(manifest.constellations[0]).toMatchObject({
      id: 'con_1',
      member_count: 5000,
      total_commits: 999000,
      central_dev_id: 42,
    });
    expect(manifest.constellations[0]?.galaxy_id).toBe('Go');
    expect(manifest.meta.constellations_included).toBe(1);
    expect(manifest.meta.total_orgs).toBe(4_800_000);
    expect(recorte.constellationsSkippedNoPosition).toBe(1);
    expect(recorte.constellationsSkippedNoCentral).toBe(1);

    expect(manifest.meta.total_devs).toBe(12_345_678);
    expect(manifest.meta.total_repos).toBe(9_876_543);
    expect(manifest.meta.language_coverage_pct).toBe(87.4);
    expect(manifest.meta.commit_coverage.status).toBe('complete');
    expect(manifest.schema_version).toBe('2.0.0');
    expect(manifest.octree).toEqual({ max_depth: 9, root_tile: '0/0/0/0', tile_capacity: 8192 });
    expect(manifest.tile_index_url).toBe(`universe/${VERSION}/${TILE_INDEX_FILE}`);
    expect(manifest.bounds).toEqual({ min: [-4096, -4096, -512], max: [4096, 4096, 512] });
  });

  it('manifest montado e aceito por UniverseManifestSchema (mesma fronteira do cliente)', async () => {
    const { manifest } = await buildManifest(INPUT, { pool: fakePoolOf() });
    const parsed = UniverseManifestSchema.safeParse(manifest);
    expect(parsed.success).toBe(true);
  });

  it('constelacao com galaxy_id NULL nao emite o campo (contrato: opcional de proposito)', async () => {
    const { manifest } = await buildManifest(INPUT, {
      pool: fakePoolOf({
        constellations: [
          {
            id: 'con_9',
            name: 'Sem galaxia',
            galaxy_id: null,
            pos_x: 1,
            pos_y: 2,
            pos_z: 3,
            member_count: '3',
            total_commits: '9',
            central_dev_id: '11',
          },
        ],
      }),
    });
    expect(manifest.constellations).toHaveLength(1);
    expect('galaxy_id' in manifest.constellations[0]!).toBe(false);
  });

  it('sem cobertura medida: aborta (nunca publicar numero inventado)', async () => {
    await expect(
      buildManifest(INPUT, { pool: fakePoolOf({ coverage: null }) }),
    ).rejects.toBeInstanceOf(PublishDataUnavailableError);
  });

  it('coverage_pct NULL (metrica indisponivel): aborta', async () => {
    await expect(
      buildManifest(INPUT, { pool: fakePoolOf({ coverage: { coverage_pct: null } }) }),
    ).rejects.toBeInstanceOf(PublishDataUnavailableError);
  });

  it('sem ingestao concluida (janela vazia): aborta', async () => {
    await expect(
      buildManifest(INPUT, { pool: fakePoolOf({ commitCoverage: null }) }),
    ).rejects.toBeInstanceOf(PublishDataUnavailableError);
  });

  it('manifest INVALIDO aborta com PublishManifestError e as issues (aceite #1)', async () => {
    // Recorte inconsistente: constelacoes_included (2) > total_orgs (1).
    await expect(
      buildManifest(INPUT, {
        pool: fakePoolOf({
          counts: { orgs: '1' },
          constellations: [
            DEFAULT_CONSTELLATIONS[0]!,
            { ...DEFAULT_CONSTELLATIONS[0]!, id: 'con_2' },
          ],
        }),
      }),
    ).rejects.toSatisfy((error: unknown) => {
      if (!(error instanceof PublishManifestError)) return false;
      expect(error.issues.join('\n')).toContain('meta.constellations_included');
      return true;
    });
  });
});

describe('publishVersion — publicacao atomica (aceites #3, #4, #5, #6)', () => {
  it('sobe tiles -> index -> manifest -> latest, e o ponteiro aponta para a versao nova', async () => {
    const fake = await startFakeS3();
    try {
      const result = await publishVersion(withTiles(), { pool: fakePoolOf(), s3: s3Options(fake), log: silentLog() });

      // Tiles no path versionado (writer, GU-603).
      expect(fake.objects.has(`tiles/${VERSION}/0/0/0/0.bin`)).toBe(true);
      expect(fake.objects.has(`tiles/${VERSION}/1/1/1/1.bin`)).toBe(true);
      expect(result.tileUpload.uploaded).toBe(2);

      // tile_index.bin no diretorio da versao, brotli de verdade.
      const indexKey = tileIndexKey(VERSION);
      expect(fake.objects.has(indexKey)).toBe(true);
      expect(brotliDecompressSync(Buffer.from(fake.objects.get(indexKey)!))).toEqual(
        Buffer.from(INPUT.tileIndex),
      );

      // Manifest no diretorio da versao, brotli, e validado pelo schema.
      const manifestKeyValue = manifestKey(VERSION);
      const manifestRaw = brotliDecompressSync(Buffer.from(fake.objects.get(manifestKeyValue)!));
      const manifest = JSON.parse(manifestRaw.toString('utf8')) as Record<string, unknown>;
      expect(manifest.version).toBe(VERSION);
      expect(manifest.tile_index_url).toBe(`universe/${VERSION}/${TILE_INDEX_FILE}`);

      // latest.json so existe DEPOIS de tudo (ponteiro por ultimo).
      const latestRaw = brotliDecompressSync(Buffer.from(fake.objects.get(LATEST_KEY)!));
      expect(JSON.parse(latestRaw.toString('utf8'))).toEqual({
        version: VERSION,
        schema_version: '2.0.0',
      });
      expect(result.latestKey).toBe(LATEST_KEY);
      expect(result.galaxiesIncluded).toBe(2);
      expect(result.nebulasIncluded).toBe(1);
      expect(result.nebulasSkippedNoPosition).toBe(1);
      expect(result.constellationsIncluded).toBe(1);
      expect(result.constellationsSkippedNoPosition).toBe(1);
      expect(result.constellationsSkippedNoCentral).toBe(1);
    } finally {
      fake.server.close();
    }
  });

  it('headers: artefatos versionados imutaveis; latest tem cache curto', async () => {
    const fake = await startFakeS3();
    try {
      await publishVersion(withTiles(), { pool: fakePoolOf(), s3: s3Options(fake), log: silentLog() });
      expect(fake.putHeaders.get(manifestKey(VERSION))?.['cache-control']).toBe(TILE_CACHE_CONTROL);
      expect(fake.putHeaders.get(tileIndexKey(VERSION))?.['cache-control']).toBe(TILE_CACHE_CONTROL);
      expect(fake.putHeaders.get(tileIndexKey(VERSION))?.['content-encoding']).toBe('br');
      expect(fake.putHeaders.get(LATEST_KEY)?.['cache-control']).toBe('public, max-age=300');
    } finally {
      fake.server.close();
    }
  });

  it('aceite #6: falha no meio do upload de tiles nao move o ponteiro latest', async () => {
    const fake = await startFakeS3();
    try {
      fake.failPutKeys.push(`tiles/${VERSION}/1/1/1/1.bin`);
      await expect(
        publishVersion(withTiles(), {
          pool: fakePoolOf(),
          s3: s3Options(fake),
          retries: 1,
          backoffBaseMs: 1,
          maxBackoffMs: 5,
          log: silentLog(),
        }),
      ).rejects.toThrow(/incompleto/);

      // Nenhum artefato de versao subiu; o ponteiro NAO existe.
      expect(fake.objects.has(LATEST_KEY)).toBe(false);
      expect(fake.objects.has(manifestKey(VERSION))).toBe(false);
      expect(fake.objects.has(tileIndexKey(VERSION))).toBe(false);
      expect(fake.objects.has(`tiles/${VERSION}/0/0/0/0.bin`)).toBe(true); // tile bom subiu (progresso)
    } finally {
      fake.server.close();
    }
  });

  it('aceite #1: manifest invalido aborta o build ANTES de qualquer upload', async () => {
    const fake = await startFakeS3();
    try {
      await expect(
        publishVersion(withTiles(), {
          pool: fakePoolOf({ counts: { orgs: '0' } }),
          s3: s3Options(fake),
          log: silentLog(),
        }),
      ).rejects.toBeInstanceOf(PublishManifestError);
      expect(fake.putCount).toBe(0);
      expect(fake.objects.size).toBe(0);
    } finally {
      fake.server.close();
    }
  });

  it('aceite #5: retencao mantem N versoes e apaga as demais (manifest E tiles)', async () => {
    const fake = await startFakeS3();
    try {
      // 3 versoes antigas no bucket (escrevidas direto, como se de builds passados).
      const oldVersions = ['2026-08-13T00:00:00Z', '2026-08-14T00:00:00Z', '2026-08-15T00:00:00Z'];
      for (const old of oldVersions) {
        fake.objects.set(`universe/${old}/${MANIFEST_FILE}`, new Uint8Array([1]));
        fake.objects.set(`universe/${old}/${TILE_INDEX_FILE}`, new Uint8Array([2]));
        fake.objects.set(`tiles/${old}/0/0/0/0.bin`, new Uint8Array([3]));
      }

      const result = await publishVersion(withTiles(), {
        pool: fakePoolOf(),
        s3: s3Options(fake),
        retention: 3,
        log: silentLog(),
      });

      // 4 versoes no total (3 antigas + nova): retencao 3 apaga a mais velha.
      expect(result.versionsDeleted).toEqual(['2026-08-13T00:00:00Z']);
      expect(result.versionsRetained).toBe(3);
      expect(fake.objects.has(`universe/2026-08-13T00:00:00Z/${MANIFEST_FILE}`)).toBe(false);
      expect(fake.objects.has(`tiles/2026-08-13T00:00:00Z/0/0/0/0.bin`)).toBe(false);
      // Versoes mantidas permanecem serviveis (aceite #4) — inclusive os tiles.
      expect(fake.objects.has(`universe/2026-08-14T00:00:00Z/${MANIFEST_FILE}`)).toBe(true);
      expect(fake.objects.has(`tiles/2026-08-15T00:00:00Z/0/0/0/0.bin`)).toBe(true);
      // O ponteiro e a versao nova intactos.
      expect(fake.objects.has(LATEST_KEY)).toBe(true);
      expect(fake.objects.has(`universe/${VERSION}/${MANIFEST_FILE}`)).toBe(true);
      expect(fake.objects.has(`tiles/${VERSION}/0/0/0/0.bin`)).toBe(true);
    } finally {
      fake.server.close();
    }
  });

  it('retencao default e 7: versoes antigas demais saem, latest jamais e tocado', async () => {
    const fake = await startFakeS3();
    try {
      for (let i = 1; i <= 7; i++) {
        fake.objects.set(`universe/2026-08-0${i}T00:00:00Z/${MANIFEST_FILE}`, new Uint8Array([1]));
      }
      const result = await publishVersion(withTiles(), {
        pool: fakePoolOf(),
        s3: s3Options(fake),
        log: silentLog(),
      });
      expect(result.versionsDeleted).toHaveLength(1);
      expect(result.versionsDeleted[0]).toBe('2026-08-01T00:00:00Z');
      expect(fake.objects.has(LATEST_KEY)).toBe(true);
      expect(fake.objects.has(`universe/2026-08-02T00:00:00Z/${MANIFEST_FILE}`)).toBe(true);
    } finally {
      fake.server.close();
    }
  });

  it('versao insegura e rejeitada antes de qualquer I/O', async () => {
    const fake = await startFakeS3();
    try {
      await expect(
        publishVersion({ ...INPUT, version: 'a/b' }, { pool: fakePoolOf(), s3: s3Options(fake), log: silentLog() }),
      ).rejects.toThrow(RangeError);
      expect(fake.putCount).toBe(0);
    } finally {
      fake.server.close();
    }
  });
});

// ---------------------------------------------------------------------------
// Parte 2 — integracao contra o MinIO do compose (aceite #7)
// ---------------------------------------------------------------------------

const MINIO_ENDPOINT = process.env.MINIO_ENDPOINT ?? 'http://localhost:9010';

async function probeMinio(): Promise<boolean> {
  try {
    const response = await fetch(`${MINIO_ENDPOINT}/minio/health/live`, {
      signal: AbortSignal.timeout(2000),
    });
    return response.ok;
  } catch {
    return false;
  }
}

const minioAvailable = await probeMinio();

describe.skipIf(!minioAvailable)('publishVersion — integracao contra o MinIO do compose', () => {
  const TEST_BUCKET = `universe-test-publish-${process.pid}`;
  let client: S3Client;

  beforeAll(async () => {
    client = new S3Client({
      region: 'us-east-1',
      endpoint: MINIO_ENDPOINT,
      forcePathStyle: true,
      credentials: { accessKeyId: 'minioadmin', secretAccessKey: 'minioadmin' },
      maxAttempts: 1,
    });
    try {
      await client.send(new CreateBucketCommand({ Bucket: TEST_BUCKET }));
    } catch {
      // bucket ja existe (re-run) — segue
    }
  });

  afterAll(async () => {
    if (client === undefined) return;
    try {
      const listed = await client.send(new ListObjectsV2Command({ Bucket: TEST_BUCKET }));
      const keys = (listed.Contents ?? []).map((object) => object.Key).filter((key): key is string => key !== undefined);
      if (keys.length > 0) {
        await client.send(
          new DeleteObjectsCommand({
            Bucket: TEST_BUCKET,
            Delete: { Objects: keys.map((Key) => ({ Key })), Quiet: true },
          }),
        );
      }
      await client.send(new DeleteBucketCommand({ Bucket: TEST_BUCKET }));
    } catch {
      // limpeza best-effort
    }
    client.destroy();
  });

  it('publica atomicamente, valida manifest, e aplica retencao em S3 real', async () => {
    const options: TileWriterS3Options = {
      bucket: TEST_BUCKET,
      endpoint: MINIO_ENDPOINT,
      accessKeyId: 'minioadmin',
      secretAccessKey: 'minioadmin',
    };

    // 2 versoes antigas presentes (escritas direto via SDK).
    for (const old of ['2026-08-14T00:00:00Z', '2026-08-15T00:00:00Z']) {
      await client.send(
        new PutObjectCommand({
          Bucket: TEST_BUCKET,
          Key: `universe/${old}/${MANIFEST_FILE}`,
          Body: new Uint8Array([1]),
        }),
      );
    }

    const result = await publishVersion(withTiles(), {
      pool: fakePoolOf(),
      s3: options,
      retention: 2,
      log: silentLog(),
    });
    expect(result.versionsDeleted).toEqual(['2026-08-14T00:00:00Z']);
    expect(result.tileUpload.uploaded).toBe(2);

    // Manifest no S3 real: brotli, valida no schema, meta honesto.
    const manifestGot = await client.send(
      new GetObjectCommand({ Bucket: TEST_BUCKET, Key: manifestKey(VERSION) }),
    );
    const manifestRaw = Buffer.from((await manifestGot.Body?.transformToByteArray()) ?? new Uint8Array());
    const manifest = JSON.parse(brotliDecompressSync(manifestRaw).toString('utf8')) as Record<string, unknown>;
    expect(manifest.version).toBe(VERSION);
    expect(manifest.meta).toMatchObject({
      nebulas_included: 1,
      total_nebulas: 2,
      constellations_included: 1,
    });

    // tile_index.bin: HEAD metadata + conteudo.
    const indexHead = await client.send(
      new HeadObjectCommand({ Bucket: TEST_BUCKET, Key: tileIndexKey(VERSION) }),
    );
    expect(indexHead.ContentEncoding).toBe('br');
    expect(indexHead.CacheControl).toBe(TILE_CACHE_CONTROL);

    // Ponteriro: aponta para a versao nova; versao antiga mantida ainda existe.
    const latestGot = await client.send(new GetObjectCommand({ Bucket: TEST_BUCKET, Key: LATEST_KEY }));
    const latestRaw = Buffer.from((await latestGot.Body?.transformToByteArray()) ?? new Uint8Array());
    expect(JSON.parse(brotliDecompressSync(latestRaw).toString('utf8'))).toEqual({
      version: VERSION,
      schema_version: '2.0.0',
    });
    await expect(
      client.send(new HeadObjectCommand({ Bucket: TEST_BUCKET, Key: `universe/2026-08-15T00:00:00Z/${MANIFEST_FILE}` })),
    ).resolves.toBeDefined();
    await expect(
      client.send(new HeadObjectCommand({ Bucket: TEST_BUCKET, Key: `universe/2026-08-14T00:00:00Z/${MANIFEST_FILE}` })),
    ).rejects.toMatchObject({ name: 'NotFound' });
  });
});