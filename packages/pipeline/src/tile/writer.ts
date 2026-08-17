/**
 * Writer de tiles para S3 (GU-603, L6-03).
 *
 * Sobe os tiles binarios do octree para `/tiles/{version}/{depth}/{x}/{y}/{z}.bin`
 * (ADR-20260728-tiles-binarios-octree, path do aceite GU-603) com:
 *
 * 1. **Brotli no upload** — `Content-Encoding: br` (aceite #2). Tiles binarios ainda
 *    comprimem ~30%; o cliente (GU-803) pede com `Accept-Encoding` e o CDN entrega
 *    decodificado sem custo extra de parse.
 * 2. **`Cache-Control: public, max-age=31536000, immutable`** (aceite #3) — o path e
 *    versionado, entao o objeto nunca muda; imutavel permite cache de 1 ano sem
 *    revalidacao. Se um dia um tile da MESMA versao precisar mudar, e um bug — a versao
 *    nova e outro path.
 * 3. **Upload paralelo** (aceite #4) — pool de workers com `concurrency` configuravel,
 *    retry explicito com backoff exponencial + jitter em 429/5xx/erro de rede. O retry
 *    do SDK (`maxAttempts`) e desligado no client para existir UMA camada de retry
 *    visivel e testavel (mesma postura do downloader de GU-102).
 * 4. **Retomavel** (aceite #5) — `HEAD` por tile antes do PUT: objeto ja presente na
 *    mesma versao e PULADO. Nenhum estado local, nenhum manifest de progresso: o proprio
 *    S3 e a fonte de verdade do que ja subiu, e a re-execucao apos crash continua do
 *    ponto exato (o path imutavel garante que o que esta la e o que precisava estar).
 * 5. **MinIO em dev, S3/R2 em prod, mesmo codigo** (aceite #6) — config por ambiente:
 *    endpoint/credentials/forcePathStyle via env (`S3_*`, ver `tileWriterConfigFromEnv`).
 *    Em prod, R2 e o alvo (ADR-20260728-hospedagem: egress gratis; tiles servidos do
 *    R2, nunca do Pages — regra inviolavel #5).
 *
 * ## Contrato de entrada
 *
 * Esta task recebe os tiles JA ENCODADOS (buffers de `encodeTile` de @gu/schema) — o
 * mapeamento `octree.tileStars` (indices) -> estrela completa e o writer do manifest
 * (GU-604), que e quem publica a versao inteira atomicamente. A compressao brotli, o
 * metadata e o retry sao responsabilidade deste modulo.
 *
 * ## Regra #6 (corte silencioso proibido)
 *
 * Falha de upload NAO e engolida: o run continua nos tiles seguintes (progresso util
 * para a retomada), acumula as keys que esgotaram os retries e, ao fim, lança
 * `TileUploadError` com a lista — o chamador (GU-604/GU-605) nao publica versao com
 * tile faltando. Contagens (enviados/pulados/falhos/bytes) voltam no resultado e no
 * log, nunca so no throw.
 */

import {
  HeadObjectCommand,
  PutObjectCommand,
  S3Client,
  type S3ClientConfig,
} from '@aws-sdk/client-s3';
import {
  brotliCompress,
  constants as zlibConstants,
  type BrotliOptions,
  type InputType,
} from 'node:zlib';

/** `brotliCompress` em Promise — o promisify perde os overloads do @types/node. */
function compressBrotli(input: InputType, options: BrotliOptions): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    brotliCompress(input, options, (error, result) => {
      if (error !== null) reject(error);
      else resolve(result);
    });
  });
}

/** Quality default do brotli: 5 (equilibrio razao/velocidade; 11 sobe ~2-3x o tempo). */
export const TILE_BROTLI_QUALITY_DEFAULT = 5;

/** Concorrencia default do pool de upload. */
export const TILE_UPLOAD_CONCURRENCY_DEFAULT = 16;

/** Retries default por upload (alem da 1a tentativa). */
export const TILE_UPLOAD_RETRIES_DEFAULT = 3;

/** Base do backoff exponencial (mesma forma do downloader de GU-102). */
export const TILE_UPLOAD_BACKOFF_BASE_MS = 1000;

/** Teto do backoff. */
export const TILE_UPLOAD_MAX_BACKOFF_MS = 30000;

/** Cache-Control do path versionado: imutavel, 1 ano (aceite #3). */
export const TILE_CACHE_CONTROL = 'public, max-age=31536000, immutable';

/** Content-Type dos tiles binarios. */
export const TILE_CONTENT_TYPE = 'application/octet-stream';

/** Um tile pronto para subir: path do octree + bytes do `encodeTile` (schema). */
export interface TileToUpload {
  /** Profundidade do no no octree (parte do path). */
  readonly depth: number;
  readonly x: number;
  readonly y: number;
  readonly z: number;
  /** Bytes CRUS do tile (o writer comprime em brotli — contrato deste modulo). */
  readonly buffer: ArrayBuffer | Uint8Array;
}

/** Opcoes de conexao S3/R2/MinIO — mesmo shape do `S3MirrorOptions` de GU-102. */
export interface TileWriterS3Options {
  readonly bucket: string;
  readonly endpoint?: string;
  readonly region?: string;
  readonly forcePathStyle?: boolean;
  readonly accessKeyId?: string;
  readonly secretAccessKey?: string;
}

/** Opcoes de comportamento do upload. */
export interface TileWriterOptions {
  /** Configuracao do endpoint (MinIO dev / S3 ou R2 prod). Obrigatoria. */
  readonly s3: TileWriterS3Options;
  /** Uploads simultaneos. Default: 16. */
  readonly concurrency?: number;
  /** Retries por tile APOS a 1a tentativa (429/5xx/erro de rede). Default: 3. */
  readonly retries?: number;
  /** Base do backoff exponencial em ms. Default: 1000. */
  readonly backoffBaseMs?: number;
  /** Teto do backoff em ms. Default: 30000. */
  readonly maxBackoffMs?: number;
  /** Quality do brotli (0..11). Default: 5. */
  readonly brotliQuality?: number;
  readonly log?: (message: string) => void;
}

/** Contagens honestas do run (regra #6 — falha nunca some do relatorio). */
export interface TileUploadResult {
  /** Tiles enviados (PUT 200). */
  readonly uploaded: number;
  /** Tiles ja presentes na versao (HEAD 200) — a retomada pulou estes. */
  readonly skipped: number;
  /** Keys que esgotaram os retries. `uploadTiles` LANCA se nao vazio. */
  readonly failed: readonly string[];
  /** Bytes crus antes da compressao. */
  readonly bytesRaw: number;
  /** Bytes enviados apos brotli. */
  readonly bytesCompressed: number;
  readonly elapsedMs: number;
}

/** Erro nomeado do writer — o chamador distingue "upload incompleto" de infra. */
export class TileUploadError extends Error {
  override readonly name = 'TileUploadError';

  constructor(
    readonly failed: readonly string[],
    message: string,
  ) {
    super(message);
  }
}

/** Fonte de true quando o status HTTP e retryavel (429, 5xx) ou a causa e de rede. */
function isRetryable(statusCode: number | undefined): boolean {
  if (statusCode === undefined) return true;
  return statusCode === 429 || (statusCode >= 500 && statusCode <= 599);
}

/**
 * Key do tile no bucket: `/tiles/{version}/{depth}/{x}/{y}/{z}.bin` (ADR-tiles) sem a
 * barra inicial (keys do S3 nao tem leading slash). Exportada para os testes e para o
 * writer do manifest (GU-604) montar o `tile_index.bin` com paths iguais aos do upload.
 */
export function tileKey(version: string, tile: Pick<TileToUpload, 'depth' | 'x' | 'y' | 'z'>): string {
  return `tiles/${version}/${tile.depth}/${tile.x}/${tile.y}/${tile.z}.bin`;
}

/** Valida a versao como segmento de path: sem separadores, sem `..`, sem espacos. */
export function assertValidVersion(version: string): void {
  if (!/^[A-Za-z0-9._:-]+$/.test(version) || version === '.' || version === '..') {
    throw new RangeError(
      `version invalida como path de tiles: ${JSON.stringify(version)} ` +
        `(permitido: [A-Za-z0-9._:-], sem '.' nem '..')`,
    );
  }
}

function assertValidTile(tile: TileToUpload, index: number): void {
  for (const [field, value] of [
    ['depth', tile.depth],
    ['x', tile.x],
    ['y', tile.y],
    ['z', tile.z],
  ] as const) {
    if (!Number.isInteger(value) || value < 0) {
      throw new RangeError(
        `tile ${index}: ${field} ${value} invalido — coordenadas do octree sao inteiros >= 0`,
      );
    }
  }
  if (tile.buffer.byteLength === 0) {
    throw new RangeError(`tile ${index} (${tile.depth}/${tile.x}/${tile.y}/${tile.z}): buffer vazio`);
  }
}

function assertOptions(options: TileWriterOptions): void {
  const { s3, concurrency, retries, backoffBaseMs, maxBackoffMs, brotliQuality } = options;
  if (typeof s3.bucket !== 'string' || s3.bucket === '') {
    throw new RangeError('s3.bucket deve ser uma string nao vazia');
  }
  if (concurrency !== undefined && (!Number.isInteger(concurrency) || concurrency < 1)) {
    throw new RangeError(`concurrency deve ser inteiro >= 1, recebido: ${String(concurrency)}`);
  }
  if (retries !== undefined && (!Number.isInteger(retries) || retries < 0)) {
    throw new RangeError(`retries deve ser inteiro >= 0, recebido: ${String(retries)}`);
  }
  const base = backoffBaseMs ?? TILE_UPLOAD_BACKOFF_BASE_MS;
  const max = maxBackoffMs ?? TILE_UPLOAD_MAX_BACKOFF_MS;
  if (!Number.isFinite(base) || base <= 0) {
    throw new RangeError(`backoffBaseMs deve ser > 0, recebido: ${String(backoffBaseMs)}`);
  }
  if (!Number.isFinite(max) || max < base) {
    throw new RangeError(`maxBackoffMs deve ser >= backoffBaseMs, recebido: ${String(maxBackoffMs)}`);
  }
  const quality = brotliQuality ?? TILE_BROTLI_QUALITY_DEFAULT;
  if (!Number.isInteger(quality) || quality < 0 || quality > 11) {
    throw new RangeError(`brotliQuality deve ser inteiro 0..11, recebido: ${String(brotliQuality)}`);
  }
}

/**
 * Config S3 a partir do ambiente — a fronteira que torna o MESMO codigo MinIO (dev),
 * S3 (AWS) e R2 (prod, ADR-hospedagem) sem mudanca: `S3_BUCKET`, `S3_ENDPOINT`,
 * `S3_REGION`, `S3_FORCE_PATH_STYLE` (default true — MinIO e R2 usam path-style),
 * `S3_ACCESS_KEY_ID` e `S3_SECRET_ACCESS_KEY`. Sem endpoint, o SDK resolve a AWS
 * (us-east-1) por credenciais padrao — o caso de S3 de verdade.
 */
export function tileWriterConfigFromEnv(): TileWriterS3Options {
  return {
    bucket: process.env.S3_BUCKET ?? 'universe',
    endpoint: process.env.S3_ENDPOINT,
    region: process.env.S3_REGION ?? 'us-east-1',
    forcePathStyle: process.env.S3_FORCE_PATH_STYLE !== 'false',
    accessKeyId: process.env.S3_ACCESS_KEY_ID,
    secretAccessKey: process.env.S3_SECRET_ACCESS_KEY,
  };
}

/** Backoff exponencial com jitter (±20%): pool paralelo nao ressincroniza tentativas. */
function backoffDelay(attempt: number, baseMs: number, maxMs: number): number {
  const exp = Math.min(baseMs * 2 ** (attempt - 1), maxMs);
  const jitter = 0.8 + Math.random() * 0.4;
  return Math.round(exp * jitter);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Propoe uma chave de log igual a do downloader de GU-102. */
function defaultLog(message: string): void {
  console.log(`[tile-writer] ${message}`);
}

function statusCodeOf(error: unknown): number | undefined {
  const candidate = error as { $metadata?: { httpStatusCode?: number } };
  return candidate?.$metadata?.httpStatusCode;
}

/** E o erro "nao existe" do `HeadObjectCommand`? O SDK lanca `NotFound` com 404. */
function isNotFound(error: unknown): boolean {
  if (statusCodeOf(error) === 404) return true;
  const name = (error as { name?: string }).name;
  return name === 'NotFound';
}

/** `HEAD` + retry leve: sem HEAD confiavel, o PUT a seguir decide (idempotente). */
async function objectExists(
  client: S3Client,
  bucket: string,
  key: string,
  retries: number,
  backoffBaseMs: number,
  maxBackoffMs: number,
): Promise<boolean | null> {
  let attempts = 0;
  for (;;) {
    attempts += 1;
    try {
      await client.send(new HeadObjectCommand({ Bucket: bucket, Key: key }));
      return true;
    } catch (error) {
      if (isNotFound(error)) return false;
      if (attempts <= retries) {
        await sleep(backoffDelay(attempts, backoffBaseMs, maxBackoffMs));
        continue;
      }
      // HEAD indisponivel: nao da para saber. O PUT sobrescreve (mesma versao =
      // mesmos bytes, GU-601) e a falha real seria reportada la — honesto.
      return null;
    }
  }
}

/** `PUT` com retry explicito em 429/5xx/erro de rede. 4xx != 429 nao retenta. */
async function putWithRetry(
  client: S3Client,
  bucket: string,
  key: string,
  body: Uint8Array,
  contentLength: number,
  retries: number,
  backoffBaseMs: number,
  maxBackoffMs: number,
  log: (message: string) => void,
): Promise<void> {
  let attempts = 0;
  for (;;) {
    attempts += 1;
    try {
      await client.send(
        new PutObjectCommand({
          Bucket: bucket,
          Key: key,
          Body: body,
          ContentLength: contentLength,
          ContentType: TILE_CONTENT_TYPE,
          ContentEncoding: 'br',
          CacheControl: TILE_CACHE_CONTROL,
        }),
      );
      return;
    } catch (error) {
      const status = statusCodeOf(error);
      if (!isRetryable(status) && status !== undefined) {
        throw error;
      }
      if (attempts <= retries) {
        log(
          `retry ${key} (tentativa ${attempts}/${retries}): ` +
            `${status !== undefined ? `HTTP ${status}` : 'erro de rede'} — ${error instanceof Error ? error.message : String(error)}`,
        );
        await sleep(backoffDelay(attempts, backoffBaseMs, maxBackoffMs));
        continue;
      }
      throw error;
    }
  }
}

/**
 * Sobe os tiles de uma versao para `/tiles/{version}/...` (ver header do arquivo).
 *
 * `tiles` e um `Iterable` (nao array) para o chamador poder streamar os tiles do
 * octree sem materializar ~2,2 GB (30M estrelas) em memoria — os workers consomem o
 * iterador de forma segura (iteracao sincrona, sem corrida no single thread).
 *
 * Retorna `TileUploadResult` com contagens honestas. Se QUALQUER tile esgotar os
 * retries, lanca `TileUploadError` com as keys — a versao NAO esta completa e o
 * chamador nao deve publica-la (regra #6).
 */
export async function uploadTiles(
  version: string,
  tiles: Iterable<TileToUpload>,
  options: TileWriterOptions,
): Promise<TileUploadResult> {
  assertValidVersion(version);
  assertOptions(options);
  const log = options.log ?? defaultLog;
  const concurrency = options.concurrency ?? TILE_UPLOAD_CONCURRENCY_DEFAULT;
  const retries = options.retries ?? TILE_UPLOAD_RETRIES_DEFAULT;
  const backoffBaseMs = options.backoffBaseMs ?? TILE_UPLOAD_BACKOFF_BASE_MS;
  const maxBackoffMs = options.maxBackoffMs ?? TILE_UPLOAD_MAX_BACKOFF_MS;
  const brotliQuality = options.brotliQuality ?? TILE_BROTLI_QUALITY_DEFAULT;

  const { s3 } = options;
  const clientConfig: S3ClientConfig = {
    region: s3.region ?? 'us-east-1',
    endpoint: s3.endpoint,
    forcePathStyle: s3.forcePathStyle ?? true,
    maxAttempts: 1, // retry proprio e explicito abaixo; o do SDK ficaria invisivel/testavel
    credentials:
      s3.accessKeyId !== undefined && s3.secretAccessKey !== undefined
        ? { accessKeyId: s3.accessKeyId, secretAccessKey: s3.secretAccessKey }
        : undefined,
  };
  const client = new S3Client(clientConfig);

  const startedAt = Date.now();
  let uploaded = 0;
  let skipped = 0;
  let bytesRaw = 0;
  let bytesCompressed = 0;
  const failed: string[] = [];
  const total = Array.isArray(tiles) ? tiles.length : undefined;
  let nextIndex = 0;

  const worker = async (): Promise<void> => {
    for (;;) {
      const item = nextIndex;
      nextIndex += 1;
      // Iteracao sincrona: `next()` de array ou generator nao pode ser intercalada
      // por outro microtask neste ponto — sem lock, sem corrida.
      let tile: TileToUpload;
      try {
        const step = iterator.next();
        if (step.done === true) return;
        tile = step.value;
      } catch (cause) {
        // Iterador quebrou no meio (fonte do chamador): falha alta com contexto.
        failed.push(`<iterador> ${cause instanceof Error ? cause.message : String(cause)}`);
        return;
      }
      assertValidTile(tile, item);
      const key = tileKey(version, tile);

      const exists = await objectExists(client, s3.bucket, key, retries, backoffBaseMs, maxBackoffMs);
      if (exists === true) {
        skipped += 1;
        continue;
      }

      let body: Uint8Array;
      try {
        // `Buffer` (do promisify) ja e Uint8Array — sem copia extra do corpo comprimido.
        body = await compressBrotli(tile.buffer, {
          params: { [zlibConstants.BROTLI_PARAM_QUALITY]: brotliQuality },
        });
      } catch (cause) {
        failed.push(key);
        log(`falha ao comprimir ${key}: ${cause instanceof Error ? cause.message : String(cause)}`);
        continue;
      }

      bytesRaw += tile.buffer.byteLength;
      bytesCompressed += body.byteLength;
      try {
        await putWithRetry(
          client,
          s3.bucket,
          key,
          body,
          body.byteLength,
          retries,
          backoffBaseMs,
          maxBackoffMs,
          log,
        );
        uploaded += 1;
      } catch (cause) {
        failed.push(key);
        log(`falha DEFINITIVA ${key}: ${cause instanceof Error ? cause.message : String(cause)}`);
      }
    }
  };

  const iterator = tiles[Symbol.iterator]();
  const slots = Math.min(concurrency, total ?? concurrency);
  try {
    await Promise.all(Array.from({ length: slots }, () => worker()));
  } finally {
    // Sempre destroi o client (sockets keep-alive): o erro de upload nao pode
    // vazar handles que pendurem o processo de build.
    client.destroy();
  }

  const elapsedMs = Date.now() - startedAt;
  const result: TileUploadResult = {
    uploaded,
    skipped,
    failed,
    bytesRaw,
    bytesCompressed,
    elapsedMs,
  };
  log(
    `versao ${version}: ${uploaded} enviados, ${skipped} pulados (ja presentes), ` +
      `${failed.length} falhos${total !== undefined ? ` de ${total}` : ''} — ` +
      `${(bytesRaw / 1024 / 1024).toFixed(1)} MiB cru / ` +
      `${(bytesCompressed / 1024 / 1024).toFixed(1)} MiB brotli ` +
      `(${bytesRaw > 0 ? Math.round((1 - bytesCompressed / bytesRaw) * 100) : 0}%) em ${elapsedMs}ms`,
  );
  if (failed.length > 0) {
    throw new TileUploadError(failed, `upload incompleto: ${failed.length} tile(s) falharam: ${failed.join(', ')}`);
  }
  return result;
}