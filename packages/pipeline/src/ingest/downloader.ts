import { PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { createReadStream, createWriteStream, promises as fs } from 'node:fs';
import { get as httpGet, type IncomingMessage, type IncomingHttpHeaders } from 'node:http';
import { get as httpsGet } from 'node:https';
import { basename } from 'node:path';
import { createGunzip } from 'node:zlib';

export interface DownloaderOptions {
  concurrency?: number;
  retries?: number;
  backoffBaseMs?: number;
  maxBackoffMs?: number;
  s3?: S3MirrorOptions;
  log?: (message: string) => void;
}

export interface S3MirrorOptions {
  bucket: string;
  prefix: string;
  endpoint?: string;
  region?: string;
  forcePathStyle?: boolean;
  accessKeyId?: string;
  secretAccessKey?: string;
}

export interface S3Mirror {
  upload(key: string, sourcePath: string): Promise<void>;
}

export type DownloadStatus = 'downloaded' | 'gap' | 'error';

export type MirrorStatus = 'skipped' | 'mirrored' | 'failed';

export type DownloadErrorCode = 'HTTP' | 'GZIP_INTEGRITY' | 'IO';

export interface DownloadError {
  code: DownloadErrorCode;
  message: string;
}

export interface DownloadResultBase {
  url: string;
  destination: string;
  attempts: number;
  status: DownloadStatus;
}

export interface DownloadedResult extends DownloadResultBase {
  status: 'downloaded';
  bytes: number;
  resumed: boolean;
  mirror: MirrorStatus;
  mirrorError?: string;
}

export interface GapResult extends DownloadResultBase {
  status: 'gap';
}

export interface DownloadErrorResult extends DownloadResultBase {
  status: 'error';
  error: DownloadError;
}

export type DownloadResult = DownloadedResult | GapResult | DownloadErrorResult;

export interface DownloadEntry {
  url: string;
  destination: string;
}

type TransferKind = 'http' | 'io' | 'integrity';

class TaggedError extends Error {
  constructor(
    readonly kind: TransferKind,
    message: string,
  ) {
    super(message);
  }
}

export class GhArchiveDownloader {
  private readonly concurrency: number;
  private readonly retries: number;
  private readonly backoffBaseMs: number;
  private readonly maxBackoffMs: number;
  private readonly mirror: S3Mirror | null;
  private readonly log: (message: string) => void;

  constructor(options: DownloaderOptions = {}) {
    this.concurrency = options.concurrency ?? 8;
    this.retries = options.retries ?? 5;
    this.backoffBaseMs = options.backoffBaseMs ?? 1000;
    this.maxBackoffMs = options.maxBackoffMs ?? 30000;
    if (!Number.isInteger(this.concurrency) || this.concurrency < 1) {
      throw new RangeError(`concurrency must be an integer >= 1, got ${this.concurrency}`);
    }
    if (!Number.isInteger(this.retries) || this.retries < 0) {
      throw new RangeError(`retries must be an integer >= 0, got ${this.retries}`);
    }
    if (!Number.isFinite(this.backoffBaseMs) || this.backoffBaseMs <= 0) {
      throw new RangeError(`backoffBaseMs must be > 0, got ${this.backoffBaseMs}`);
    }
    if (!Number.isFinite(this.maxBackoffMs) || this.maxBackoffMs < this.backoffBaseMs) {
      throw new RangeError(`maxBackoffMs must be >= backoffBaseMs, got ${this.maxBackoffMs}`);
    }
    this.mirror = options.s3 === undefined ? null : new S3MirrorClient(options.s3);
    this.log = options.log ?? ((message: string) => console.log(`[gh-archive] ${message}`));
  }

  async download(url: string, destination: string): Promise<DownloadResult> {
    const parsed = new URL(url);
    let offset = await this.existingSize(destination);
    let attempts = 0;
    for (;;) {
      attempts += 1;
      const headers: IncomingHttpHeaders = offset > 0 ? { Range: `bytes=${offset}-` } : {};
      let res: IncomingMessage;
      try {
        res = await this.openRequest(parsed, headers);
      } catch (cause) {
        if (attempts <= this.retries) {
          this.log(`network error on attempt ${attempts} for ${url}: ${this.messageOf(cause)}`);
          await this.backoff(attempts);
          continue;
        }
        return this.httpError(url, destination, attempts, `network error: ${this.messageOf(cause)}`);
      }
      const status = res.statusCode ?? 0;
      if (status === 404) {
        res.resume();
        await this.removeIfExists(destination);
        this.log(`gap: ${url} (HTTP 404)`);
        return { url, destination, status: 'gap', attempts };
      }
      if (status === 429 || (status >= 500 && status <= 599)) {
        res.resume();
        if (attempts <= this.retries) {
          this.log(`retrying ${url} after HTTP ${status} (attempt ${attempts})`);
          await this.backoff(attempts);
          continue;
        }
        return this.httpError(url, destination, attempts, `HTTP ${status} after ${attempts} attempts`);
      }
      if (status !== 200 && status !== 206) {
        res.resume();
        return this.httpError(url, destination, attempts, `unexpected HTTP status ${status}`);
      }
      const resumed = status === 206;
      try {
        await this.streamToFile(res, destination, resumed);
      } catch (cause) {
        if (cause instanceof TaggedError && cause.kind === 'io') {
          return { url, destination, status: 'error', attempts, error: { code: 'IO', message: cause.message } };
        }
        if (attempts <= this.retries) {
          offset = await this.existingSize(destination);
          this.log(`download interrupted on attempt ${attempts} for ${url}: ${this.messageOf(cause)}`);
          await this.backoff(attempts);
          continue;
        }
        return this.httpError(url, destination, attempts, `download interrupted: ${this.messageOf(cause)}`);
      }
      const bytes = await this.existingSize(destination);
      try {
        await this.verifyGzip(destination);
      } catch (cause) {
        if (cause instanceof TaggedError && cause.kind === 'io') {
          return { url, destination, status: 'error', attempts, error: { code: 'IO', message: cause.message } };
        }
        await this.removeIfExists(destination);
        this.log(`integrity failure for ${url}: ${this.messageOf(cause)}`);
        return { url, destination, status: 'error', attempts, error: { code: 'GZIP_INTEGRITY', message: this.messageOf(cause) } };
      }
      let mirror: MirrorStatus = 'skipped';
      let mirrorError: string | undefined;
      if (this.mirror !== null) {
        try {
          await this.mirror.upload(basename(destination), destination);
          mirror = 'mirrored';
        } catch (cause) {
          mirror = 'failed';
          mirrorError = this.messageOf(cause);
          this.log(`mirror failed for ${url}: ${mirrorError}`);
        }
      }
      return { url, destination, status: 'downloaded', bytes, resumed, attempts, mirror, mirrorError };
    }
  }

  async downloadMany(
    entries: DownloadEntry[],
    onProgress?: (result: DownloadResult) => void,
  ): Promise<DownloadResult[]> {
    const results = new Array<DownloadResult>(entries.length);
    const tasks = entries.map((entry, index) => ({ entry, index }));
    let next = 0;
    const worker = async (): Promise<void> => {
      for (;;) {
        const task = tasks[next];
        if (task === undefined) return;
        next += 1;
        const result = await this.download(task.entry.url, task.entry.destination);
        results[task.index] = result;
        if (onProgress !== undefined) onProgress(result);
      }
    };
    const slots = Math.min(this.concurrency, tasks.length);
    await Promise.all(Array.from({ length: slots }, () => worker()));
    return results;
  }

  private async openRequest(url: URL, headers: IncomingHttpHeaders): Promise<IncomingMessage> {
    return new Promise<IncomingMessage>((resolve, reject) => {
      const transport = url.protocol === 'https:' ? httpsGet : httpGet;
      const req = transport(url, { headers }, (res) => {
        res.on('error', () => res.destroy());
        resolve(res);
      });
      req.on('error', reject);
    });
  }

  private async streamToFile(res: IncomingMessage, destination: string, append: boolean): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const out = createWriteStream(destination, { flags: append ? 'a' : 'w' });
      let settled = false;
      const rejectHttp = (cause: unknown): void => {
        if (settled) return;
        settled = true;
        res.destroy();
        out.on('close', () => reject(new TaggedError('http', this.messageOf(cause))));
        out.end();
      };
      const rejectIo = (cause: unknown): void => {
        if (settled) return;
        settled = true;
        res.destroy();
        out.destroy();
        reject(new TaggedError('io', this.messageOf(cause)));
      };
      res.on('error', rejectHttp);
      out.on('error', rejectIo);
      out.on('finish', () => {
        if (settled) return;
        settled = true;
        resolve();
      });
      res.pipe(out);
    });
  }

  private async verifyGzip(filePath: string): Promise<void> {
    const stat = await fs.stat(filePath);
    if (stat.size === 0) {
      throw new TaggedError('integrity', 'gzip file is empty');
    }
    const input = createReadStream(filePath);
    const gunzip = createGunzip();
    gunzip.resume();
    await new Promise<void>((resolve, reject) => {
      input.on('error', (cause) => {
        gunzip.destroy();
        reject(new TaggedError('io', this.messageOf(cause)));
      });
      gunzip.on('error', (cause) => {
        input.destroy();
        reject(new TaggedError('integrity', this.messageOf(cause)));
      });
      gunzip.on('end', () => resolve());
      input.pipe(gunzip);
    });
  }

  private async existingSize(filePath: string): Promise<number> {
    try {
      return (await fs.stat(filePath)).size;
    } catch {
      return 0;
    }
  }

  private async removeIfExists(filePath: string): Promise<void> {
    try {
      await fs.unlink(filePath);
    } catch {
      return;
    }
  }

  private async backoff(attemptsDone: number): Promise<void> {
    const delay = Math.min(this.backoffBaseMs * 2 ** (attemptsDone - 1), this.maxBackoffMs);
    await new Promise<void>((resolve) => setTimeout(resolve, delay));
  }

  private httpError(url: string, destination: string, attempts: number, message: string): DownloadErrorResult {
    return { url, destination, status: 'error', attempts, error: { code: 'HTTP', message } };
  }

  private messageOf(cause: unknown): string {
    if (cause instanceof Error) return cause.message;
    return String(cause);
  }
}

export class S3MirrorClient implements S3Mirror {
  private readonly client: S3Client;
  private readonly bucket: string;
  private readonly keyPrefix: string;

  constructor(options: S3MirrorOptions) {
    this.bucket = options.bucket;
    this.keyPrefix = options.prefix.replace(/\/+$/, '');
    this.client = new S3Client({
      region: options.region ?? 'us-east-1',
      endpoint: options.endpoint,
      forcePathStyle: options.forcePathStyle ?? true,
      credentials:
        options.accessKeyId !== undefined && options.secretAccessKey !== undefined
          ? { accessKeyId: options.accessKeyId, secretAccessKey: options.secretAccessKey }
          : undefined,
    });
  }

  async upload(key: string, sourcePath: string): Promise<void> {
    const stat = await fs.stat(sourcePath);
    const body = createReadStream(sourcePath);
    try {
      await this.client.send(
        new PutObjectCommand({
          Bucket: this.bucket,
          Key: this.keyPrefix === '' ? key : `${this.keyPrefix}/${key}`,
          Body: body,
          ContentLength: stat.size,
        }),
      );
    } finally {
      body.destroy();
    }
  }

  close(): void {
    this.client.destroy();
  }
}

export function formatHourUrl(date: Date, hour: number): string {
  if (Number.isNaN(date.getTime())) {
    throw new RangeError(`invalid date: ${date}`);
  }
  if (!Number.isInteger(hour) || hour < 0 || hour > 23) {
    throw new RangeError(`hour must be an integer in [0, 23], got ${hour}`);
  }
  const year = date.getUTCFullYear();
  const month = String(date.getUTCMonth() + 1).padStart(2, '0');
  const day = String(date.getUTCDate()).padStart(2, '0');
  // MEDIDO no GH Archive (2011..2026): horas 0-9 NAO sao zero-padded no
  // nome do arquivo — '2026-07-30-0.json.gz' existe, '2026-07-30-00.json.gz'
  // responde 404. Com padding, 10 das 24 horas viravam 'gap' silencioso
  // (~42% dos eventos sumiam do backfill). O alvo do checkpoint (YYYY-MM-DD-HH
  // zero-padded) e so a chave local de dedup e NAO muda.
  return `https://data.gharchive.org/${year}-${month}-${day}-${hour}.json.gz`;
}
