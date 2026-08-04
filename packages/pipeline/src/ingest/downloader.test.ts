import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer, type IncomingHttpHeaders, type IncomingMessage, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';
import { afterEach, describe, expect, it } from 'vitest';
import {
  GhArchiveDownloader,
  S3MirrorClient,
  formatHourUrl,
  type DownloadEntry,
  type DownloadResult,
} from './downloader.js';

interface TestServer {
  baseUrl: string;
  requests: Array<{ url: string; headers: IncomingHttpHeaders }>;
  maxActive: () => number;
  close: () => Promise<void>;
}

async function startServer(handler: (req: IncomingMessage, res: ServerResponse) => void): Promise<TestServer> {
  const requests: Array<{ url: string; headers: IncomingHttpHeaders }> = [];
  let active = 0;
  let maxActive = 0;
  const server = createServer((req, res) => {
    requests.push({ url: req.url ?? '', headers: req.headers });
    active += 1;
    maxActive = Math.max(maxActive, active);
    res.on('close', () => {
      active -= 1;
    });
    handler(req, res);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (address === null || typeof address === 'string') {
    throw new Error('test server failed to bind');
  }
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    requests,
    maxActive: () => maxActive,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

function serveFiles(files: Map<string, Buffer>): (req: IncomingMessage, res: ServerResponse) => void {
  return (req, res) => {
    const path = new URL(req.url ?? '/', 'http://localhost').pathname;
    const file = files.get(path);
    if (file === undefined) {
      res.writeHead(404);
      res.end();
      return;
    }
    const range = req.headers.range;
    if (range !== undefined) {
      const match = /^bytes=(\d+)-$/.exec(range);
      if (match !== null) {
        const start = Number(match[1] ?? '0');
        res.writeHead(206, {
          'accept-ranges': 'bytes',
          'content-range': `bytes ${start}-${file.length - 1}/${file.length}`,
          'content-length': String(file.length - start),
        });
        res.end(file.subarray(start));
        return;
      }
    }
    res.writeHead(200, { 'content-length': String(file.length) });
    res.end(file);
  };
}

const PAYLOAD = Array.from(
  { length: 200 },
  (_, i) => `{"id":${i},"repo":"owner/repo-${i}","login":"user_${i}","type":"PushEvent"}\n`,
).join('');
const GZIP = gzipSync(Buffer.from(PAYLOAD));

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'gu-102-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

function silentLog(): (message: string) => void {
  return () => undefined;
}

describe('formatHourUrl', () => {
  it('formats the GH Archive hourly URL from UTC components', () => {
    expect(formatHourUrl(new Date('2026-07-31T00:00:00Z'), 14)).toBe(
      'https://data.gharchive.org/2026-07-31-14.json.gz',
    );
  });

  it('uses UTC components regardless of local timezone', () => {
    expect(formatHourUrl(new Date('2026-07-31T23:30:00-03:00'), 5)).toBe(
      'https://data.gharchive.org/2026-08-01-5.json.gz',
    );
  });

  // MEDIDO no GH Archive real: horas 0-9 nao sao zero-padded no nome do
  // arquivo (2026-07-30-0.json.gz existe; -00 responde 404). Padding aqui
  // vira gap silencioso de 10/24 horas.
  it('does not zero-pad hours 0-9 — GH Archive filenames are unpadded', () => {
    expect(formatHourUrl(new Date('2026-07-30T00:00:00Z'), 0)).toBe(
      'https://data.gharchive.org/2026-07-30-0.json.gz',
    );
    expect(formatHourUrl(new Date('2026-07-30T09:00:00Z'), 9)).toBe(
      'https://data.gharchive.org/2026-07-30-9.json.gz',
    );
  });

  it('rejects hours outside [0, 23] and invalid dates', () => {
    expect(() => formatHourUrl(new Date('2026-07-31T00:00:00Z'), 24)).toThrow(RangeError);
    expect(() => formatHourUrl(new Date('2026-07-31T00:00:00Z'), -1)).toThrow(RangeError);
    expect(() => formatHourUrl(new Date('2026-07-31T00:00:00Z'), 1.5)).toThrow(RangeError);
    expect(() => formatHourUrl(new Date('not-a-date'), 0)).toThrow(RangeError);
  });
});

describe('GhArchiveDownloader.download — success paths', () => {
  it('downloads a valid gzip with HTTP 200', async () => {
    const server = await startServer(serveFiles(new Map([['/2026-07-31-14.json.gz', GZIP]])));
    const dir = await makeTempDir();
    const destination = join(dir, '2026-07-31-14.json.gz');
    const downloader = new GhArchiveDownloader({ log: silentLog() });
    try {
      const result = await downloader.download(`${server.baseUrl}/2026-07-31-14.json.gz`, destination);
      expect(result.status).toBe('downloaded');
      if (result.status !== 'downloaded') return;
      expect(result.bytes).toBe(GZIP.length);
      expect(result.attempts).toBe(1);
      expect(result.resumed).toBe(false);
      expect(result.mirror).toBe('skipped');
      const onDisk = await readBuffer(destination);
      expect(onDisk.equals(GZIP)).toBe(true);
      expect(gunzipSync(onDisk).toString('utf8')).toBe(PAYLOAD);
      expect(server.requests.length).toBe(1);
    } finally {
      await server.close();
    }
  });

  it('reports a gap on HTTP 404 and removes any partial file', async () => {
    const server = await startServer((req, res) => {
      void req;
      res.writeHead(404);
      res.end();
    });
    const dir = await makeTempDir();
    const destination = join(dir, 'missing.json.gz');
    await writeFile(destination, GZIP.subarray(0, 100));
    const logged: string[] = [];
    const downloader = new GhArchiveDownloader({ log: (message) => logged.push(message) });
    try {
      const result = await downloader.download(`${server.baseUrl}/missing.json.gz`, destination);
      expect(result.status).toBe('gap');
      if (result.status !== 'gap') return;
      expect(result.attempts).toBe(1);
      await expect(readBuffer(destination)).rejects.toThrow();
      expect(logged.some((message) => message.includes('gap'))).toBe(true);
    } finally {
      await server.close();
    }
  });

  it('mirrors to S3 when configured and records mirror failure without failing the download', async () => {
    const server = await startServer(serveFiles(new Map([['/file.json.gz', GZIP]])));
    const dir = await makeTempDir();
    const destination = join(dir, 'file.json.gz');
    const downloader = new GhArchiveDownloader({
      log: silentLog(),
      s3: {
        bucket: 'universe',
        prefix: 'gharchive',
        endpoint: 'http://127.0.0.1:1',
        accessKeyId: 'minioadmin',
        secretAccessKey: 'minioadmin',
      },
    });
    try {
      const result = await downloader.download(`${server.baseUrl}/file.json.gz`, destination);
      expect(result.status).toBe('downloaded');
      if (result.status !== 'downloaded') return;
      expect(result.mirror).toBe('failed');
      expect(result.mirrorError).toBeDefined();
      expect((await readBuffer(destination)).equals(GZIP)).toBe(true);
    } finally {
      await server.close();
    }
  });
});

describe('GhArchiveDownloader.download — retry and backoff', () => {
  it('retries HTTP 429 with backoff and succeeds', async () => {
    let calls = 0;
    const server = await startServer((req, res) => {
      void req;
      calls += 1;
      if (calls === 1) {
        res.writeHead(429);
        res.end();
        return;
      }
      res.writeHead(200, { 'content-length': String(GZIP.length) });
      res.end(GZIP);
    });
    const dir = await makeTempDir();
    const destination = join(dir, 'file.json.gz');
    const downloader = new GhArchiveDownloader({ log: silentLog(), retries: 5, backoffBaseMs: 30 });
    try {
      const startedAt = Date.now();
      const result = await downloader.download(`${server.baseUrl}/file.json.gz`, destination);
      const elapsed = Date.now() - startedAt;
      expect(result.status).toBe('downloaded');
      if (result.status !== 'downloaded') return;
      expect(result.attempts).toBe(2);
      expect(elapsed).toBeGreaterThanOrEqual(30);
      expect((await readBuffer(destination)).equals(GZIP)).toBe(true);
    } finally {
      await server.close();
    }
  });

  it('fails definitively after exhausting retries on HTTP 500', async () => {
    let calls = 0;
    const server = await startServer((req, res) => {
      void req;
      calls += 1;
      res.writeHead(500);
      res.end();
    });
    const dir = await makeTempDir();
    const destination = join(dir, 'file.json.gz');
    const downloader = new GhArchiveDownloader({ log: silentLog(), retries: 2, backoffBaseMs: 5 });
    try {
      const result = await downloader.download(`${server.baseUrl}/file.json.gz`, destination);
      expect(result.status).toBe('error');
      if (result.status !== 'error') return;
      expect(result.error.code).toBe('HTTP');
      expect(result.error.message).toContain('500');
      expect(result.attempts).toBe(3);
      expect(calls).toBe(3);
      await expect(readBuffer(destination)).rejects.toThrow();
    } finally {
      await server.close();
    }
  });

  it('does not retry non-retryable statuses like HTTP 403', async () => {
    let calls = 0;
    const server = await startServer((req, res) => {
      void req;
      calls += 1;
      res.writeHead(403);
      res.end();
    });
    const dir = await makeTempDir();
    const destination = join(dir, 'file.json.gz');
    const downloader = new GhArchiveDownloader({ log: silentLog(), retries: 5, backoffBaseMs: 5 });
    try {
      const result = await downloader.download(`${server.baseUrl}/file.json.gz`, destination);
      expect(result.status).toBe('error');
      if (result.status !== 'error') return;
      expect(result.attempts).toBe(1);
      expect(calls).toBe(1);
    } finally {
      await server.close();
    }
  });

  it('retries after a mid-body connection reset and resumes from the partial file', async () => {
    let calls = 0;
    const server = await startServer((req, res) => {
      calls += 1;
      if (calls === 1) {
        res.writeHead(200, { 'content-length': String(GZIP.length) });
        res.write(GZIP.subarray(0, 50), () => {
          res.socket?.destroy();
        });
        return;
      }
      const range = req.headers.range;
      if (range !== undefined) {
        const start = Number(/^bytes=(\d+)-$/.exec(range)?.[1] ?? '0');
        res.writeHead(206, {
          'accept-ranges': 'bytes',
          'content-range': `bytes ${start}-${GZIP.length - 1}/${GZIP.length}`,
          'content-length': String(GZIP.length - start),
        });
        res.end(GZIP.subarray(start));
        return;
      }
      res.writeHead(200, { 'content-length': String(GZIP.length) });
      res.end(GZIP);
    });
    const dir = await makeTempDir();
    const destination = join(dir, 'file.json.gz');
    const downloader = new GhArchiveDownloader({ log: silentLog(), retries: 5, backoffBaseMs: 5 });
    try {
      const result = await downloader.download(`${server.baseUrl}/file.json.gz`, destination);
      expect(result.status).toBe('downloaded');
      if (result.status !== 'downloaded') return;
      expect(result.attempts).toBe(2);
      expect(result.resumed).toBe(true);
      expect(server.requests[1]?.headers.range).toBe('bytes=50-');
      expect((await readBuffer(destination)).equals(GZIP)).toBe(true);
      expect(gunzipSync(await readBuffer(destination)).toString('utf8')).toBe(PAYLOAD);
    } finally {
      await server.close();
    }
  });
});

describe('GhArchiveDownloader.download — resume', () => {
  it('sends Range and appends on HTTP 206, producing a complete valid file', async () => {
    const server = await startServer(serveFiles(new Map([['/file.json.gz', GZIP]])));
    const dir = await makeTempDir();
    const destination = join(dir, 'file.json.gz');
    await writeFile(destination, GZIP.subarray(0, 128));
    const downloader = new GhArchiveDownloader({ log: silentLog() });
    try {
      const result = await downloader.download(`${server.baseUrl}/file.json.gz`, destination);
      expect(result.status).toBe('downloaded');
      if (result.status !== 'downloaded') return;
      expect(result.resumed).toBe(true);
      expect(result.attempts).toBe(1);
      expect(server.requests[0]?.headers.range).toBe('bytes=128-');
      const onDisk = await readBuffer(destination);
      expect(onDisk.equals(GZIP)).toBe(true);
      expect(gunzipSync(onDisk).toString('utf8')).toBe(PAYLOAD);
    } finally {
      await server.close();
    }
  });

  it('restarts from zero when the server ignores Range and answers 200', async () => {
    const server = await startServer((req, res) => {
      void req;
      res.writeHead(200, { 'content-length': String(GZIP.length) });
      res.end(GZIP);
    });
    const dir = await makeTempDir();
    const destination = join(dir, 'file.json.gz');
    await writeFile(destination, Buffer.from('stale partial content that is not gzip at all'));
    const downloader = new GhArchiveDownloader({ log: silentLog() });
    try {
      const result = await downloader.download(`${server.baseUrl}/file.json.gz`, destination);
      expect(result.status).toBe('downloaded');
      if (result.status !== 'downloaded') return;
      expect(result.resumed).toBe(false);
      const onDisk = await readBuffer(destination);
      expect(onDisk.equals(GZIP)).toBe(true);
      expect(gunzipSync(onDisk).toString('utf8')).toBe(PAYLOAD);
    } finally {
      await server.close();
    }
  });
});

describe('GhArchiveDownloader.download — gzip integrity', () => {
  it.each([
    ['corrupted body', (() => {
      const bad = Buffer.from(GZIP);
      bad.writeUInt8(bad.readUInt8(10) ^ 0xff, 10);
      return bad;
    })()],
    ['truncated trailer', GZIP.subarray(0, GZIP.length - 8)],
  ])('rejects %s, deletes the file and reports GZIP_INTEGRITY', async (_label, broken) => {
    const server = await startServer(serveFiles(new Map([['/broken.json.gz', broken]])));
    const dir = await makeTempDir();
    const destination = join(dir, 'broken.json.gz');
    const logged: string[] = [];
    const downloader = new GhArchiveDownloader({ log: (message) => logged.push(message) });
    try {
      const result = await downloader.download(`${server.baseUrl}/broken.json.gz`, destination);
      expect(result.status).toBe('error');
      if (result.status !== 'error') return;
      expect(result.error.code).toBe('GZIP_INTEGRITY');
      await expect(readBuffer(destination)).rejects.toThrow();
      expect(logged.some((message) => message.includes('integrity'))).toBe(true);
    } finally {
      await server.close();
    }
  });

  it('rejects an empty downloaded file as an integrity failure', async () => {
    const server = await startServer((req, res) => {
      void req;
      res.writeHead(200, { 'content-length': '0' });
      res.end();
    });
    const dir = await makeTempDir();
    const destination = join(dir, 'empty.json.gz');
    const downloader = new GhArchiveDownloader({ log: silentLog() });
    try {
      const result = await downloader.download(`${server.baseUrl}/empty.json.gz`, destination);
      expect(result.status).toBe('error');
      if (result.status !== 'error') return;
      expect(result.error.code).toBe('GZIP_INTEGRITY');
      await expect(readBuffer(destination)).rejects.toThrow();
    } finally {
      await server.close();
    }
  });
});

describe('GhArchiveDownloader.downloadMany — concurrency', () => {
  it('never exceeds the configured concurrency', async () => {
    const files = new Map<string, Buffer>();
    for (let i = 0; i < 10; i += 1) {
      files.set(`/f${i}.json.gz`, gzipSync(Buffer.from(`payload ${i}`)));
    }
    const server = await startServer((req, res) => {
      void req;
      setTimeout(() => {
        const path = new URL(req.url ?? '/', 'http://localhost').pathname;
        const file = files.get(path);
        if (file === undefined) {
          res.writeHead(404);
          res.end();
          return;
        }
        res.writeHead(200, { 'content-length': String(file.length) });
        res.end(file);
      }, 30);
    });
    const dir = await makeTempDir();
    const entries: DownloadEntry[] = [];
    for (let i = 0; i < 10; i += 1) {
      entries.push({ url: `${server.baseUrl}/f${i}.json.gz`, destination: join(dir, `f${i}.json.gz`) });
    }
    const downloader = new GhArchiveDownloader({ log: silentLog(), concurrency: 3 });
    try {
      const results = await downloader.downloadMany(entries);
      expect(server.maxActive()).toBeLessThanOrEqual(3);
      expect(results).toHaveLength(10);
      expect(results.every((result) => result.status === 'downloaded')).toBe(true);
      expect(results[0]?.status).toBe('downloaded');
      for (let i = 0; i < 10; i += 1) {
        expect(gunzipSync(await readBuffer(join(dir, `f${i}.json.gz`))).toString('utf8')).toBe(`payload ${i}`);
      }
    } finally {
      await server.close();
    }
  });

  it('preserves input order in results and reports per-entry outcomes', async () => {
    const server = await startServer((req, res) => {
      const path = new URL(req.url ?? '/', 'http://localhost').pathname;
      if (path === '/gap.json.gz') {
        res.writeHead(404);
        res.end();
        return;
      }
      res.writeHead(200, { 'content-length': String(GZIP.length) });
      res.end(GZIP);
    });
    const dir = await makeTempDir();
    const entries: DownloadEntry[] = [
      { url: `${server.baseUrl}/a.json.gz`, destination: join(dir, 'a.json.gz') },
      { url: `${server.baseUrl}/gap.json.gz`, destination: join(dir, 'gap.json.gz') },
      { url: `${server.baseUrl}/b.json.gz`, destination: join(dir, 'b.json.gz') },
    ];
    const progress: DownloadResult[] = [];
    const downloader = new GhArchiveDownloader({ log: silentLog(), concurrency: 2 });
    try {
      const results = await downloader.downloadMany(entries, (result) => progress.push(result));
      expect(results.map((result) => result.url.split('/').pop())).toEqual(['a.json.gz', 'gap.json.gz', 'b.json.gz']);
      expect(results[1]?.status).toBe('gap');
      expect(progress).toHaveLength(3);
    } finally {
      await server.close();
    }
  });
});

describe('S3MirrorClient', () => {
  it('uploads to a fake S3 endpoint with path-style addressing', async () => {
    const uploaded: Array<{ method: string; url: string }> = [];
    const server = await startServer((req, res) => {
      uploaded.push({ method: req.method ?? '', url: req.url ?? '' });
      res.writeHead(200);
      res.end();
    });
    const dir = await makeTempDir();
    const source = join(dir, 'file.json.gz');
    await writeFile(source, GZIP);
    const mirror = new S3MirrorClient({
      bucket: 'universe',
      prefix: 'gharchive/raw/',
      endpoint: server.baseUrl,
      accessKeyId: 'minioadmin',
      secretAccessKey: 'minioadmin',
      region: 'us-east-1',
    });
    try {
      await mirror.upload('file.json.gz', source);
      expect(uploaded[0]?.method).toBe('PUT');
      expect(new URL(uploaded[0]?.url ?? '/', 'http://localhost').pathname).toBe(
        '/universe/gharchive/raw/file.json.gz',
      );
    } finally {
      mirror.close();
      await server.close();
    }
  });
});

describe('GhArchiveDownloader options validation', () => {
  it('rejects invalid option values at construction', () => {
    expect(() => new GhArchiveDownloader({ concurrency: 0 })).toThrow(RangeError);
    expect(() => new GhArchiveDownloader({ retries: -1 })).toThrow(RangeError);
    expect(() => new GhArchiveDownloader({ backoffBaseMs: 0 })).toThrow(RangeError);
    expect(() => new GhArchiveDownloader({ backoffBaseMs: 100, maxBackoffMs: 10 })).toThrow(RangeError);
  });

  it('downloads a single file when downloadMany has one entry', async () => {
    const server = await startServer(serveFiles(new Map([['/f.json.gz', GZIP]])));
    const dir = await makeTempDir();
    const downloader = new GhArchiveDownloader({ log: silentLog() });
    try {
      const results = await downloader.downloadMany([
        { url: `${server.baseUrl}/f.json.gz`, destination: join(dir, 'f.json.gz') },
      ]);
      expect(results[0]?.status).toBe('downloaded');
    } finally {
      await server.close();
    }
  });
});

async function readBuffer(filePath: string): Promise<Buffer> {
  const { readFile } = await import('node:fs/promises');
  return readFile(filePath);
}
