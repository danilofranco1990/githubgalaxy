// Testes do writer de tiles para S3 (GU-603, L6-03).
//
// Parte 1 — unit com servidor HTTP fake no papel de S3 (sem rede externa, mesmo
//   padrao do downloader.test.ts): shape das keys, headers do upload (brotli,
//   Content-Encoding, Cache-Control, Content-Type), retomada por HEAD (200 skip),
//   retry com backoff em 5xx/429, falha honesta (TileUploadError com as keys),
//   compressao brotli real (decompila e compara com os bytes de entrada).
// Parte 2 — integracao contra o MinIO do compose (skipIf probe do healthcheck):
//   subir tiles de verdade, HeadObject confere metadata, re-run pula, GetObject
//   devolve os bytes originais apos decompressao.

import {
  CreateBucketCommand,
  DeleteBucketCommand,
  DeleteObjectsCommand,
  GetObjectCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  S3Client,
} from '@aws-sdk/client-s3';
import { encodeTile, type TileStarInput } from '@gu/schema';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { brotliDecompressSync } from 'node:zlib';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  TILE_CACHE_CONTROL,
  TILE_CONTENT_TYPE,
  TileUploadError,
  tileKey,
  tileWriterConfigFromEnv,
  uploadTiles,
  type TileToUpload,
  type TileWriterS3Options,
} from './writer.js';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Tile binario sintetico pequeno (encodeTile de @gu/schema — contrato real). */
function makeTileBuffer(seed: number, starCount: number): ArrayBuffer {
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

function tile(seed: number, depth = 0, x = 0, y = 0, z = 0, starCount = 64): TileToUpload {
  return { depth, x, y, z, buffer: makeTileBuffer(seed, starCount) };
}

/** Servidor fake de S3: HEAD/PUT reais, body capturado, status/erros configuraveis. */
interface FakeS3 {
  server: Server;
  baseUrl: string;
  /** Objetos por KEY (sem o segmento do bucket — o fake normaliza o path-style). */
  objects: Map<string, Uint8Array>;
  putHeaders: Array<{ key: string; headers: Record<string, string | string[]> }>;
  /** Fila de status consumida pelos PUTs (ordem de chegada). */
  failPutStatuses: number[];
  /** Keys que SEMPRE falham o PUT com 500 (independente da ordem de chegada). */
  failPutKeys: string[];
  failHeadStatuses: number[];
  putCount: number;
  headCount: number;
}

async function startFakeS3(bucket = 'universe'): Promise<FakeS3> {
  const state: FakeS3 = {
    server: createServer(),
    baseUrl: '',
    objects: new Map(),
    putHeaders: [],
    failPutStatuses: [],
    failPutKeys: [],
    failHeadStatuses: [],
    putCount: 0,
    headCount: 0,
  };
  state.server.on('request', (req: IncomingMessage, res: ServerResponse) => {
    // Path-style: a URL e /<bucket>/<key>?x-id=<Operacao> (o SDK anexa o query
    // param de operacao). Normaliza para a key real, sem bucket e sem query.
    const rawPath = decodeURIComponent((req.url ?? '/').split('?')[0] ?? '').replace(/^\//, '');
    const key = rawPath.startsWith(`${bucket}/`) ? rawPath.slice(bucket.length + 1) : rawPath;
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const body = Buffer.concat(chunks);
      if (req.method === 'HEAD') {
        state.headCount += 1;
        if (state.failHeadStatuses.length > 0) {
          const status = state.failHeadStatuses.shift()!;
          res.writeHead(status);
          res.end();
          return;
        }
        if (state.objects.has(key)) {
          res.writeHead(200, { etag: '"fake"' });
          res.end();
        } else {
          res.writeHead(404);
          res.end();
        }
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
        state.objects.set(key, new Uint8Array(body));
        state.putHeaders.push({ key, headers: req.headers as Record<string, string | string[]> });
        res.writeHead(200);
        res.end();
        return;
      }
      res.writeHead(405);
      res.end();
    });
  });
  await new Promise<void>((resolve) => state.server.listen(0, '127.0.0.1', resolve));
  const port = (state.server.address() as { port: number }).port;
  state.baseUrl = `http://127.0.0.1:${port}`;
  return state;
}

const s3Options = (fake: FakeS3): TileWriterS3Options => ({
  bucket: 'universe',
  endpoint: fake.baseUrl,
  accessKeyId: 'minioadmin',
  secretAccessKey: 'minioadmin',
});

const silentLog = (): ((message: string) => void) => () => {};

const VERSION = '2026-08-16T00:00:00Z';

// ---------------------------------------------------------------------------
// Parte 1 — unit (servidor fake)
// ---------------------------------------------------------------------------

describe('tileKey e validacao de versao', () => {
  it('monta /tiles/{version}/{depth}/{x}/{y}/{z}.bin (aceite #1)', () => {
    expect(tileKey(VERSION, { depth: 2, x: 3, y: 4, z: 5 })).toBe(
      'tiles/2026-08-16T00:00:00Z/2/3/4/5.bin',
    );
    expect(tileKey(VERSION, { depth: 0, x: 0, y: 0, z: 0 })).toBe(
      'tiles/2026-08-16T00:00:00Z/0/0/0/0.bin',
    );
  });

  it('rejeita versao insegura como segmento de path', async () => {
    const fake = await startFakeS3();
    try {
      const options = { s3: s3Options(fake), log: silentLog() };
      for (const bad of ['', 'a/b', 'a\\b', '..', 'a b', 'a#b']) {
        await expect(uploadTiles(bad, [tile(1)], options)).rejects.toThrow(/version invalida/);
      }
      expect(fake.putCount).toBe(0);
    } finally {
      fake.server.close();
    }
  });

  it('rejeita coordenadas invalidas e buffer vazio', async () => {
    const fake = await startFakeS3();
    try {
      const options = { s3: s3Options(fake), log: silentLog() };
      await expect(uploadTiles(VERSION, [tile(1, -1)], options)).rejects.toThrow(/depth/);
      await expect(uploadTiles(VERSION, [tile(1, 0, 1.5)], options)).rejects.toThrow(/x/);
      await expect(
        uploadTiles(VERSION, [{ depth: 0, x: 0, y: 0, z: 0, buffer: new ArrayBuffer(0) }], options),
      ).rejects.toThrow(/vazio/);
      expect(fake.putCount).toBe(0);
    } finally {
      fake.server.close();
    }
  });

  it('rejeita opcoes invalidas na construcao da chamada', async () => {
    const fake = await startFakeS3();
    try {
      const base = { s3: s3Options(fake) };
      await expect(uploadTiles(VERSION, [], { ...base, concurrency: 0 })).rejects.toThrow(RangeError);
      await expect(uploadTiles(VERSION, [], { ...base, retries: -1 })).rejects.toThrow(RangeError);
      await expect(uploadTiles(VERSION, [], { ...base, backoffBaseMs: 0 })).rejects.toThrow(RangeError);
      await expect(uploadTiles(VERSION, [], { ...base, maxBackoffMs: 10 })).rejects.toThrow(RangeError);
      await expect(uploadTiles(VERSION, [], { ...base, brotliQuality: 12 })).rejects.toThrow(RangeError);
      await expect(uploadTiles(VERSION, [], { s3: { bucket: '' } })).rejects.toThrow(RangeError);
    } finally {
      fake.server.close();
    }
  });

  it('tileWriterConfigFromEnv le S3_* com defaults de dev', () => {
    const saved = { ...process.env };
    try {
      delete process.env.S3_BUCKET;
      delete process.env.S3_ENDPOINT;
      delete process.env.S3_REGION;
      delete process.env.S3_FORCE_PATH_STYLE;
      delete process.env.S3_ACCESS_KEY_ID;
      delete process.env.S3_SECRET_ACCESS_KEY;
      const config = tileWriterConfigFromEnv();
      expect(config.bucket).toBe('universe');
      expect(config.region).toBe('us-east-1');
      expect(config.forcePathStyle).toBe(true);
      expect(config.endpoint).toBeUndefined();
      process.env.S3_ENDPOINT = 'http://localhost:9010';
      process.env.S3_FORCE_PATH_STYLE = 'false';
      process.env.S3_BUCKET = 'b2';
      expect(tileWriterConfigFromEnv().endpoint).toBe('http://localhost:9010');
      expect(tileWriterConfigFromEnv().forcePathStyle).toBe(false);
      expect(tileWriterConfigFromEnv().bucket).toBe('b2');
    } finally {
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });
});

describe('uploadTiles — servidor fake (aceites #1-#5)', () => {
  it('sobe todos os tiles com brotli + Content-Encoding br + Cache-Control immutable', async () => {
    const fake = await startFakeS3();
    try {
      const tiles = [tile(1, 0, 0, 0, 0), tile(2, 1, 1, 0, 1), tile(3, 2, 3, 2, 1)];
      const result = await uploadTiles(VERSION, tiles, { s3: s3Options(fake), log: silentLog() });
      expect(result.uploaded).toBe(3);
      expect(result.skipped).toBe(0);
      expect(result.failed).toEqual([]);

      // Headers por KEY (ordem de chegada dos PUTs nao e garantida sob paralelismo).
      const headersByKey = new Map(fake.putHeaders.map((entry) => [entry.key, entry.headers]));
      for (const t of tiles) {
        const key = tileKey(VERSION, t);
        const body = fake.objects.get(key);
        expect(body, `objeto ${key} existe`).toBeDefined();
        const raw = Buffer.from(t.buffer as ArrayBuffer);
        // Corpo armazenado e brotli de verdade: decompila e compara byte a byte.
        expect(brotliDecompressSync(Buffer.from(body!))).toEqual(raw);
        const headers = headersByKey.get(key);
        expect(headers, `headers do PUT de ${key}`).toBeDefined();
        expect(headers?.['content-encoding']).toBe('br');
        expect(headers?.['cache-control']).toBe(TILE_CACHE_CONTROL);
        expect(headers?.['content-type']).toBe(TILE_CONTENT_TYPE);
      }
      // Brotli comprime de verdade (aceite #2 — "ainda comprimem ~30%"); tiles
      // repetitivos dos testes comprimem bem mais, o assert e por menos bytes.
      const totalRaw = tiles.reduce((sum, t) => sum + t.buffer.byteLength, 0);
      const totalCompressed = [...fake.objects.values()].reduce((sum, b) => sum + b.byteLength, 0);
      expect(totalCompressed).toBeLessThan(totalRaw);
      expect(result.bytesRaw).toBe(totalRaw);
      expect(result.bytesCompressed).toBe(totalCompressed);
    } finally {
      fake.server.close();
    }
  });

  it('retomada: tiles ja presentes na versao sao pulados (aceite #5)', async () => {
    const fake = await startFakeS3();
    try {
      const tiles = [tile(1, 0, 0, 0, 0), tile(2, 1, 1, 0, 1)];
      const options = { s3: s3Options(fake), log: silentLog() };
      const first = await uploadTiles(VERSION, tiles, options);
      expect(first.uploaded).toBe(2);

      // Re-run com o MESMO servidor (objetos persistem): HEAD 200 -> skip, sem PUT.
      const beforePuts = fake.putCount;
      const second = await uploadTiles(VERSION, tiles, options);
      expect(second.uploaded).toBe(0);
      expect(second.skipped).toBe(2);
      expect(fake.putCount).toBe(beforePuts);

      // Versao diferente NAO e pulada (path versionado: imutavel por versao).
      const other = await uploadTiles('2026-08-17T00:00:00Z', tiles, options);
      expect(other.uploaded).toBe(2);
    } finally {
      fake.server.close();
    }
  });

  it('retry com backoff em 5xx e 429, e NAO retenta 4xx', async () => {
    const fake = await startFakeS3();
    try {
      // 1o PUT da raiz: 500 duas vezes, depois 200 — retry transparente.
      fake.failPutStatuses.push(500, 500);
      const result = await uploadTiles(VERSION, [tile(1, 0, 0, 0, 0)], {
        s3: s3Options(fake),
        retries: 3,
        backoffBaseMs: 1,
        maxBackoffMs: 5,
        log: silentLog(),
      });
      expect(result.uploaded).toBe(1);
      expect(result.failed).toEqual([]);
      expect(fake.putCount).toBe(3); // 1a tentativa + 2 retries

      // 429 (secondary rate limit) tambem retenta. Coordenada DIFERENTE do run1:
      // se reutilizasse 0/0/0/0 o HEAD acharia o objeto e pularia sem PUT.
      fake.failPutStatuses.push(429);
      const result2 = await uploadTiles(VERSION, [tile(2, 1, 0, 0, 0)], {
        s3: s3Options(fake),
        retries: 3,
        backoffBaseMs: 1,
        maxBackoffMs: 5,
        log: silentLog(),
      });
      expect(result2.uploaded).toBe(1);

      // 403 nao e retryavel: falha imediata, contabilizada.
      fake.failPutStatuses.push(403);
      await expect(
        uploadTiles(VERSION, [tile(3, 2, 0, 0, 0)], {
          s3: s3Options(fake),
          retries: 3,
          backoffBaseMs: 1,
          maxBackoffMs: 5,
          log: silentLog(),
        }),
      ).rejects.toThrow(TileUploadError);
      expect(fake.putCount).toBe(6); // tile1: 3 puts (2 retries) + tile2: 2 + tile3: 1
    } finally {
      fake.server.close();
    }
  });

  it('falha honesta (regra #6): run continua, erro final lista as keys', async () => {
    const fake = await startFakeS3();
    try {
      // failPutKeys falha por KEY (nao por fila): deterministico sob qualquer
      // ordem de chegada. O tile 1/1/1/1 esgota os retries; os outros dois sobem
      // mesmo assim (progresso util para a retomada).
      fake.failPutKeys.push(tileKey(VERSION, { depth: 1, x: 1, y: 1, z: 1 }));
      const tiles = [tile(1, 0, 0, 0, 0), tile(2, 1, 1, 1, 1), tile(3, 2, 2, 2, 2)];
      const options = {
        s3: s3Options(fake),
        retries: 3,
        backoffBaseMs: 1,
        maxBackoffMs: 5,
        log: silentLog(),
      };
      const error = await uploadTiles(VERSION, tiles, options).then(
        () => null,
        (cause: unknown) => cause,
      );
      expect(error).toBeInstanceOf(TileUploadError);
      const uploadError = error as TileUploadError;
      expect(uploadError.failed).toEqual([tileKey(VERSION, { depth: 1, x: 1, y: 1, z: 1 })]);
      // Os outros dois subiram mesmo assim (progresso util para a retomada).
      expect(fake.objects.has(tileKey(VERSION, { depth: 0, x: 0, y: 0, z: 0 }))).toBe(true);
      expect(fake.objects.has(tileKey(VERSION, { depth: 2, x: 2, y: 2, z: 2 }))).toBe(true);
    } finally {
      fake.server.close();
    }
  });

  it('HEAD indisponivel nao trava: PUT decide (idempotente para a mesma versao)', async () => {
    const fake = await startFakeS3();
    try {
      fake.failHeadStatuses.push(500, 500, 500, 500); // HEAD sempre falha
      const result = await uploadTiles(VERSION, [tile(1, 0, 0, 0, 0)], {
        s3: s3Options(fake),
        retries: 3,
        backoffBaseMs: 1,
        maxBackoffMs: 5,
        log: silentLog(),
      });
      expect(result.uploaded).toBe(1);
      expect(fake.objects.has('tiles/2026-08-16T00:00:00Z/0/0/0/0.bin')).toBe(true);
    } finally {
      fake.server.close();
    }
  });

  it('upload vazio: 0/0, sem erro, sem throw', async () => {
    const fake = await startFakeS3();
    try {
      const result = await uploadTiles(VERSION, [], { s3: s3Options(fake), log: silentLog() });
      expect(result.uploaded).toBe(0);
      expect(result.skipped).toBe(0);
      expect(result.failed).toEqual([]);
    } finally {
      fake.server.close();
    }
  });

  it('aceita gerador (iteravel nao-array) — streaming sem materializar', async () => {
    const fake = await startFakeS3();
    try {
      function* tiles(): Generator<TileToUpload> {
        for (let i = 0; i < 5; i++) yield tile(i, 0, 0, 0, i);
      }
      const result = await uploadTiles(VERSION, tiles(), { s3: s3Options(fake), log: silentLog() });
      expect(result.uploaded).toBe(5);
      expect(fake.objects.size).toBe(5);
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

describe.skipIf(!minioAvailable)('uploadTiles — integracao contra o MinIO do compose', () => {
  const TEST_BUCKET = `universe-test-writer-${process.pid}`;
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
      // limpeza best-effort: o bucket remoto nao deve derrubar o teste
    }
    client.destroy();
  });

  it('sobe, comprime e retoma contra MinIO real', async () => {
    const tiles = [
      tile(11, 0, 0, 0, 0),
      tile(22, 1, 1, 0, 1),
      tile(33, 2, 3, 2, 1),
      tile(44, 3, 4, 5, 6),
    ];
    const options: TileWriterS3Options = {
      bucket: TEST_BUCKET,
      endpoint: MINIO_ENDPOINT,
      accessKeyId: 'minioadmin',
      secretAccessKey: 'minioadmin',
    };

    const first = await uploadTiles(VERSION, tiles, { s3: options, log: silentLog() });
    expect(first.uploaded).toBe(4);
    expect(first.failed).toEqual([]);
    expect(first.bytesCompressed).toBeLessThan(first.bytesRaw);

    // HeadObject: metadata exato (aceites #2 e #3).
    const head = await client.send(
      new HeadObjectCommand({ Bucket: TEST_BUCKET, Key: tileKey(VERSION, tiles[0]!) }),
    );
    expect(head.ContentEncoding).toBe('br');
    expect(head.CacheControl).toBe(TILE_CACHE_CONTROL);
    expect(head.ContentType).toBe(TILE_CONTENT_TYPE);

    // GetObject: corpo e brotli dos bytes originais.
    const got = await client.send(
      new GetObjectCommand({ Bucket: TEST_BUCKET, Key: tileKey(VERSION, tiles[3]!) }),
    );
    const stored = Buffer.from((await got.Body?.transformToByteArray()) ?? new Uint8Array());
    expect(brotliDecompressSync(stored)).toEqual(Buffer.from(tiles[3]!.buffer as ArrayBuffer));

    // Re-run: retomavel de verdade (aceite #5) — nada re-sobe.
    const second = await uploadTiles(VERSION, tiles, { s3: options, log: silentLog() });
    expect(second.uploaded).toBe(0);
    expect(second.skipped).toBe(4);

    // A versao nova re-sobe (imutavel por versao, nao por conteudo).
    const other = await uploadTiles('2026-08-17T00:00:00Z', tiles, { s3: options, log: silentLog() });
    expect(other.uploaded).toBe(4);
  });
});