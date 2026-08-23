// Indice de busca estatico particionado por prefixo de login (GU-702, L7-02).
//
//   search/{version}/{aa}.bin            ~1.300 shards alfanumericos esparsos
//   search/{version}/_.bin               shard especial (logins < 2 chars ou fora de [a-z0-9])
//   search/{version}/manifest.json       lista SOMENTE os shards existentes + contagens
//
// O cliente (GU-703) baixa o manifest no boot e, ao digitar o 2o caractere, busca o
// shard correspondente — cada entrada carrega login, dev_id, position (3x f32) e
// galaxy_id (u16), entao o fly-to acontece sem segundo request (aceite #2).
//
// DECISOES CENTRAIS:
//
//  1. PARTICIONAMENTO: chave = `lower(login).slice(0, 2)`. Shard valido so se os DOIS
//     primeiros caracteres forem [a-z0-9] (login GitHub valido: [a-zA-Z0-9-]; o '-' NAO
//     entra no shard). Logins com < 2 chars e logins cujos 2 primeiros chars tenham
//     qualquer caracter fora de [a-z0-9] caem no shard especial '_' (sparse ok — o
//     manifest lista o '_' separado). Os dois motivos sao CONTADOS em separado no
//     relatorio (regra 6 — corte nunca silencioso).
//
//  2. MEMORIA O(universo) ~2GB para 30M devs (precedente aceito do GU-701: entrada
//     enxuta por dev — login + devId + 12 B de posicao + u16 — em Map<shard, entries>);
//     depois cada shard e encodado, comprimido e descartado — o pico alem do acumulo e
//     O(shard de ~23k entradas).
//
//  3. FONTE E A MESMA FATIA LIMPA DOS TILES (regra inviolavel #8): `in_universe = true`
//     E com as tres posicoes gravadas (mesmo filtro do octree, UNIVERSE_DEVS_SQL do
//     GU-605) — o indice indexa exatamente os devs que estao nos tiles; o fly-to so faz
//     sentido para dev posicionado. `in_universe=false` e posicionados-de-fora (true sem
//     posicao) sao CONTADOS no relatorio (regra 6). Opt-outs ja foram DELETADOS de devs
//     pelo apply-opt-out (GU-404) — a omissao e POR CONSTRUCAO, nunca refeita aqui.
//
//  4. galaxy_id e resolvido string -> u16 com a MESMA ordem dos tiles (GALAXIES_SQL,
//     COLLATE "C", exportada de tile/publish.ts para o GU-605 — reusada aqui, nunca
//     duplicada: um indice diferente produziria estrela "na galaxia certa" no tile e
//     errada no fly-to). O codec (packages/schema/src/search-codec.ts) opera com u16 e
//     NAO conhece o mapeamento (regra inviolavel #4: writer e reader num unico codec).
//
//  5. LARGURA FIXA do login (39 bytes — teto do GitHub, documentado no codec): leitura
//     O(1) no cliente sem indice de offsets; o "espaco perdido" do padding e recuperado
//     pelo brotli q11 (medido no criterio #3: ~23k logins < 300 KB comprimido).
//
//  6. ORDEM DAS ENTRADAS NO SHARD E CONTRATO: (login lowercase, devId) ascendente —
//     determinismo byte-a-byte entre builds e keys monotonicas para o cliente filtrar
//     por prefixo (GU-703). O codec nao reordena: quem emite ordena (documentado la).
//
//  7. UPLOAD SEM HEAD (mesmo padrao do GU-701): ~1.300 objetos, PUT idempotente em path
//     versionado; retry explicito com backoff+jitter em 429/5xx/rede; pool paralelo (16
//     em flight); falha de PUT acumula e o drain ABORTA com a lista de keys — e o
//     MANIFEST SO SOBE DEPOIS DO DRAIN: shard faltando nunca vira manifest publicado
//     (mesma atomicidade do publish do GU-604). `--out <dir>` grava os MESMOS bytes
//     brotli em disco, sem S3 (testes e inspecao).
//
//  8. CRITERIO #3 (< 300 KB comprimido por shard): medido no relatorio (min/max/media).
//     Shard acima do limite LOG ALTO e nunca e cortado — se um shard realista passar,
//     REDESENHAR o formato, nao maquiar (mesma postura do DEV_SHARDS do GU-701).
//
//  9. MANIFEST COM ZOD NA FRONTEIRA: lista SOMENTE shards existentes (aceite #4 — o
//     cliente nunca pede shard inexistente), ordem lexicografica deterministica, e
//     `shardsCount`/`devsCount` conferem com a soma das entradas (regra 6 executavel,
//     mesmo espirito do `refineRecorte` do manifest do universo). JSON proprio deste
//     modulo (como o dev-shards do GU-701): o codec binario e que mora em
//     packages/schema — o manifest e wire format do pipeline.

import { PutObjectCommand, S3Client, type S3ClientConfig } from '@aws-sdk/client-s3';
import type { Pool } from 'pg';
import { brotliCompressSync, constants as zlibConstants } from 'node:zlib';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import {
  encodeSearchShard,
  type SearchIndexEntry,
} from '@gu/schema';
import {
  GALAXIES_SQL,
} from '../tile/publish.js';
import {
  TILE_CACHE_CONTROL,
  assertValidVersion,
  type TileWriterS3Options,
} from '../tile/writer.js';

/** Prefixo dos shards no bucket: `search/` (aceite #1). */
export const SEARCH_INDEX_PREFIX = 'search/';

/** Chave do shard especial (aceites #5/#6: logins < 2 chars ou fora de [a-z0-9]). */
export const SEARCH_SPECIAL_SHARD_KEY = '_';

/** Teto de shards alfanumericos: 36 x 36 (a-z + 0-9) = 1296. */
export const SEARCH_ALPHANUMERIC_SHARD_KEYS = 36 * 36;

/** Cache-Control dos shards: path versionado, imutavel — mesmo padrao dos tiles. */
export const SEARCH_INDEX_CACHE_CONTROL = TILE_CACHE_CONTROL;

/** Content-Type dos shards binarios. */
export const SEARCH_INDEX_CONTENT_TYPE = 'application/octet-stream';

/** Content-Type do manifest. */
export const SEARCH_INDEX_MANIFEST_CONTENT_TYPE = 'application/json; charset=utf-8';

/** Quality do brotli: 11 (maximo) — mesmo padrao do GU-701; o build e offline. */
export const SEARCH_INDEX_BROTLI_QUALITY = 11;

/** Criterio de aceite #3: shard comprimido deve ficar abaixo de 300 KB. */
export const SEARCH_INDEX_MAX_COMPRESSED_BYTES = 300 * 1024;

/** Tamanho da pagina do keyset de devs (memoria bounded por pagina). */
export const SEARCH_INDEX_PAGE_SIZE = 50_000;

/** Retries por upload APOS a 1a tentativa (mesmo padrao do writer de tiles). */
export const SEARCH_INDEX_UPLOAD_RETRIES = 3;

/** Base do backoff exponencial (mesma forma do writer de tiles). */
export const SEARCH_INDEX_BACKOFF_BASE_MS = 1000;

/** Teto do backoff. */
export const SEARCH_INDEX_MAX_BACKOFF_MS = 30_000;

/** Concorrencia default do pool de upload. */
export const SEARCH_INDEX_UPLOAD_CONCURRENCY = 16;

// ---------------------------------------------------------------------------
// Contrato Zod do manifest (decisao 9) — fronteira do que vai para a rede
// ---------------------------------------------------------------------------

const manifestShardSchema = z.object({
  /** Chave de particao: `lower(login).slice(0, 2)` valida ([a-z0-9]{2}). */
  key: z.string().regex(/^[a-z0-9]{2}$/),
  /** Path relativo a `search/{version}/`: `{key}.bin`. */
  path: z.string().regex(/^[a-z0-9]{2}\.bin$/),
  /** Quantas entradas o shard tem (o cliente decide se vale baixar). */
  entries: z.number().int().min(1),
});

const manifestSpecialSchema = z.object({
  key: z.literal(SEARCH_SPECIAL_SHARD_KEY),
  path: z.literal(`${SEARCH_SPECIAL_SHARD_KEY}.bin`),
  entries: z.number().int().min(1),
});

/**
 * Manifest do indice de busca. `shards` lista SOMENTE os shards que existem (aceite #4:
 * o cliente nunca pede shard inexistente); `special` e omitido quando o shard '_' esta
 * vazio (nao existe, logo nao e listado). `shardsCount` e o tamanho de `shards` e
 * `devsCount` a soma de TODAS as entradas — o refine abaixo torna a regra 6 executavel:
 * um manifest que minta sobre o proprio conteudo e rejeitado pelo writer.
 */
export const searchIndexManifestSchema = z
  .object({
    /** Versao do path (`search/{version}/`), ISO 8601 UTC com milissegundos. */
    version: z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/),
    /** Instante do build (ISO 8601 UTC com milissegundos). */
    generatedAt: z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/),
    /** Shards alfanumericos existentes, em ordem lexicografica das chaves. */
    shards: z.array(manifestShardSchema),
    /** Quantos shards o manifest lista (igual a `shards.length`). */
    shardsCount: z.number().int().min(0),
    /** Devs indexados no total (soma das entradas de todos os shards listados). */
    devsCount: z.number().int().min(0),
    /** Shard especial '_' (logins curtos/fora de [a-z0-9]) — so quando existe. */
    special: manifestSpecialSchema.optional(),
  })
  .superRefine((manifest, ctx) => {
    if (manifest.shards.length !== manifest.shardsCount) {
      ctx.addIssue({
        code: 'custom',
        path: ['shardsCount'],
        message:
          `shardsCount (${manifest.shardsCount}) != shards.length (${manifest.shards.length}): ` +
          'o manifest so lista shards existentes',
      });
    }
    const entriesSum =
      manifest.shards.reduce((sum, shard) => sum + shard.entries, 0) +
      (manifest.special?.entries ?? 0);
    if (entriesSum !== manifest.devsCount) {
      ctx.addIssue({
        code: 'custom',
        path: ['devsCount'],
        message:
          `devsCount (${manifest.devsCount}) != soma das entradas (${entriesSum}): ` +
          'o manifest nao pode declarar devs que nenhum shard carrega',
      });
    }
    for (let i = 1; i < manifest.shards.length; i += 1) {
      const previous = manifest.shards[i - 1]!.key;
      const current = manifest.shards[i]!.key;
      if (previous >= current) {
        ctx.addIssue({
          code: 'custom',
          path: ['shards'],
          message: `shards fora de ordem lexicografica: ${JSON.stringify(previous)} >= ${JSON.stringify(current)}`,
        });
      }
    }
  });

export type SearchIndexManifest = z.infer<typeof searchIndexManifestSchema>;

// ---------------------------------------------------------------------------
// Particionamento (decisao 1) — puro, testavel sem banco
// ---------------------------------------------------------------------------

const SHARD_KEY_RE = /^[a-z0-9]{2}$/;

export type SearchShardFallbackReason = 'short' | 'sparse';

/**
 * Chave de shard de um login (decisao 1): `lower(login).slice(0, 2)` quando os DOIS
 * primeiros caracteres sao [a-z0-9]; senao o shard especial '_'. O motivo do fallback e
 * devolvido para o relatorio (regra 6): `short` (login < 2 chars) ou `sparse` (algum dos
 * 2 primeiros chars fora de [a-z0-9] — ex.: '-' ou nao-ASCII).
 */
export function searchShardKeyOf(
  login: string,
): { key: string; reason: 'normal' | SearchShardFallbackReason } {
  const lower = login.toLowerCase();
  if (lower.length < 2) {
    return { key: SEARCH_SPECIAL_SHARD_KEY, reason: 'short' };
  }
  const prefix = lower.slice(0, 2);
  if (!SHARD_KEY_RE.test(prefix)) {
    return { key: SEARCH_SPECIAL_SHARD_KEY, reason: 'sparse' };
  }
  return { key: prefix, reason: 'normal' };
}

/** Key do shard no bucket: `search/{version}/{key}.bin` (sem barra inicial). */
export function searchShardKey(version: string, key: string): string {
  assertValidVersion(version);
  if (key !== SEARCH_SPECIAL_SHARD_KEY && !SHARD_KEY_RE.test(key)) {
    throw new RangeError(`chave de shard invalida: ${JSON.stringify(key)} (esperado [a-z0-9]{2} ou '_')`);
  }
  return `${SEARCH_INDEX_PREFIX}${version}/${key}.bin`;
}

/** Key do manifest no bucket: `search/{version}/manifest.json`. */
export function searchManifestKey(version: string): string {
  assertValidVersion(version);
  return `${SEARCH_INDEX_PREFIX}${version}/manifest.json`;
}

// ---------------------------------------------------------------------------
// Leitura do Postgres (decisao 3 — a mesma fatia limpa dos tiles)
// ---------------------------------------------------------------------------

/**
 * Pagina do keyset sobre devs da fatia limpa E posicionados (mesmo filtro do octree do
 * GU-605: o indice indexa os devs que estao nos tiles). Opt-outs ja DELETADOS por
 * GU-404 — omitidos por construcao.
 */
export const SEARCH_DEVS_PAGE_SQL = `
SELECT dev_id, login, galaxy_id, pos_x, pos_y, pos_z
FROM devs
WHERE in_universe = true
  AND pos_x IS NOT NULL AND pos_y IS NOT NULL AND pos_z IS NOT NULL
  AND dev_id > $1
ORDER BY dev_id
LIMIT $2`;

/** Excluidos e posicionados-de-fora, CONTADOS para o relatorio (regra 6). */
export const SEARCH_EXCLUDED_COUNTS_SQL = `
SELECT
  count(*) FILTER (WHERE in_universe = false) AS not_in_universe,
  count(*) FILTER (
    WHERE in_universe = true AND (pos_x IS NULL OR pos_y IS NULL OR pos_z IS NULL)
  ) AS unpositioned
FROM devs`;

/** Linha crua de devs (pg serializa bigint como string). */
export interface SearchDevRowRaw {
  dev_id: string | number;
  login: string;
  galaxy_id: string | null;
  pos_x: number | null;
  pos_y: number | null;
  pos_z: number | null;
}

function toNonNegativeInteger(value: string | number, field: string): number {
  const number = typeof value === 'string' ? Number(value) : value;
  if (!Number.isSafeInteger(number) || number < 0) {
    throw new TypeError(
      `valor corrompido em ${field}: ${JSON.stringify(value)} ` +
        '(esperado inteiro seguro >= 0) — build abortado, nunca dev inventado',
    );
  }
  return number;
}

/**
 * Valida uma linha da fatia para o indice (mesmo contrato dos demais loads: dado
 * corrompido ABORTA com o dev_id, nunca vira entrada errada no indice — o codec trunca
 * u32/u16 em silencio, entao a fronteira vive aqui). `galaxy_id` fora da tabela
 * 'galaxies' (mesma ordem dos tiles) aborta: um dev com indice inventado apareceria na
 * galaxia errada no fly-to (regra inviolavel #7).
 */
export function normalizeSearchDevRow(
  raw: SearchDevRowRaw,
  galaxyIndexByGalaxyId: ReadonlyMap<string, number>,
): SearchIndexEntry {
  const devId = toNonNegativeInteger(raw.dev_id, 'dev_id');
  if (!Number.isInteger(devId) || devId < 1 || devId > 4_294_967_295) {
    throw new TypeError(
      `valor corrompido em dev_id: ${JSON.stringify(raw.dev_id)} ` +
        '(esperado u32 em 1..4294967295) — build abortado, nunca dev inventado',
    );
  }
  if (typeof raw.login !== 'string' || raw.login.length === 0) {
    throw new TypeError(`dev ${devId}: login ausente ou vazio — build abortado`);
  }
  const galaxyIndex = galaxyIndexByGalaxyId.get(raw.galaxy_id ?? '');
  if (galaxyIndex === undefined) {
    throw new TypeError(
      `dev ${devId}: galaxy_id ${JSON.stringify(raw.galaxy_id)} fora da tabela ` +
        "'galaxies' (divergencia com o GU-501) — build abortado, nunca indice inventado",
    );
  }
  const posX = raw.pos_x;
  const posY = raw.pos_y;
  const posZ = raw.pos_z;
  if (posX === null || posY === null || posZ === null) {
    // O SQL ja filtra NULL; chegar aqui e um bug do filtro — nunca fabricar posicao.
    throw new TypeError(`dev ${devId}: posicao NULL entrou no load do indice — bug do filtro SQL`);
  }
  if (![posX, posY, posZ].every((value) => Number.isFinite(value))) {
    throw new TypeError(
      `dev ${devId}: posicao nao finita (${posX}, ${posY}, ${posZ}) — ` +
        'build abortado, nunca posicao inventada',
    );
  }
  return {
    devId,
    login: raw.login,
    position: [posX, posY, posZ],
    galaxyId: galaxyIndex,
  };
}

/**
 * Indice u16 das galaxias NA MESMA ORDEM dos tiles (GALAXIES_SQL, COLLATE "C" — GU-604
 * exporta exatamente para este tipo de reuso; duplicar o texto criaria segunda fonte de
 * verdade). O search-index resolve string -> u16 aqui, nunca no codec (decisao 4).
 */
export async function loadSearchGalaxyIndexMap(pool: Pool): Promise<Map<string, number>> {
  const result = await pool.query<{ id: string }>(GALAXIES_SQL);
  const map = new Map<string, number>();
  for (let i = 0; i < result.rows.length; i += 1) {
    if (i >= 65_536) {
      throw new Error(
        `mais de 65536 galaxias (${result.rows.length}) — o indice u16 do shard estouraria; ` +
          'nunca truncar em silencio',
      );
    }
    map.set(result.rows[i]!.id, i);
  }
  return map;
}

// ---------------------------------------------------------------------------
// Upload (decisao 7): PUT com retry explicito, sem HEAD — mesmo padrao do
// writer de tiles e do build-dev-shards (GU-701), reimplementado localmente.
// ---------------------------------------------------------------------------

function isRetryable(statusCode: number | undefined): boolean {
  if (statusCode === undefined) return true;
  return statusCode === 429 || (statusCode >= 500 && statusCode <= 599);
}

function backoffDelay(attempt: number, baseMs: number, maxMs: number): number {
  const exp = Math.min(baseMs * 2 ** (attempt - 1), maxMs);
  const jitter = 0.8 + Math.random() * 0.4;
  return Math.round(exp * jitter);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function statusCodeOf(error: unknown): number | undefined {
  const candidate = error as { $metadata?: { httpStatusCode?: number } };
  return candidate?.$metadata?.httpStatusCode;
}

async function putShardWithRetry(
  client: S3Client,
  s3: TileWriterS3Options,
  key: string,
  body: Uint8Array,
  retries: number,
  contentType: string,
  log: (message: string) => void,
): Promise<void> {
  let attempts = 0;
  for (;;) {
    attempts += 1;
    try {
      await client.send(
        new PutObjectCommand({
          Bucket: s3.bucket,
          Key: key,
          Body: body,
          ContentLength: body.byteLength,
          ContentType: contentType,
          ContentEncoding: 'br',
          CacheControl: SEARCH_INDEX_CACHE_CONTROL,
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
        await sleep(backoffDelay(attempts, SEARCH_INDEX_BACKOFF_BASE_MS, SEARCH_INDEX_MAX_BACKOFF_MS));
        continue;
      }
      throw error;
    }
  }
}

/**
 * Pool de upload com N PUTs em flight (mesma mecanica do GU-701): falhas sao acumuladas
 * por key — o drain continua os demais PUTs e, ao fim, lanca com a lista completa (nunca
 * versao publicada com shard faltando, e o erro nunca e engolido: regra #6).
 */
class UploadPool {
  private readonly queue: Array<() => Promise<void>> = [];
  private running = 0;
  private readonly failures: { key: string; error: Error }[] = [];
  private waiters: Array<() => void> = [];

  constructor(private readonly concurrency: number) {}

  /** Enfileira um PUT; a execucao comeca assim que houver slot (FIFO). */
  push(key: string, task: () => Promise<void>): void {
    this.queue.push(async () => {
      try {
        await task();
      } catch (error) {
        this.failures.push({
          key,
          error: error instanceof Error ? error : new Error(String(error)),
        });
      }
    });
    this.pump();
  }

  private pump(): void {
    while (this.running < this.concurrency && this.queue.length > 0) {
      const task = this.queue.shift()!;
      this.running += 1;
      void task().finally(() => {
        this.running -= 1;
        this.pump();
      });
    }
    if (this.running === 0 && this.queue.length === 0) {
      const waiters = this.waiters;
      this.waiters = [];
      for (const resolve of waiters) resolve();
    }
  }

  /** Aguarda o esvaziamento da fila; lanca com as falhas acumuladas, se houver. */
  async drain(): Promise<void> {
    if (this.running === 0 && this.queue.length === 0) {
      this.throwIfFailed();
      return;
    }
    await new Promise<void>((resolve) => {
      this.waiters.push(resolve);
    });
    this.throwIfFailed();
  }

  private throwIfFailed(): void {
    if (this.failures.length > 0) {
      const keys = this.failures.map((entry) => entry.key).join(', ');
      throw new AggregateError(
        this.failures.map((entry) => entry.error),
        `falha no upload de ${this.failures.length} shard(s): ${keys} — ` +
          'nenhum shard faltando pode ser publicado (retry ja esgotado por key)',
      );
    }
  }
}

// ---------------------------------------------------------------------------
// Relatorio (regra 6 — todas as contagens ao lado)
// ---------------------------------------------------------------------------

export interface BuildSearchIndexResult {
  version: string;
  /** Devs indexados (in_universe=true E posicionados). */
  devsRead: number;
  /** Devs fora do universo (in_universe=false) — CONTADOS, nunca silenciosos. */
  devsExcludedNotInUniverse: number;
  /** Devs em in_universe=true sem posicao (fora dos tiles) — CONTADOS. */
  devsUnpositioned: number;
  /** Shards alfanumericos com pelo menos 1 dev, escritos/upados. */
  shardsWritten: number;
  /** Chaves alfanumericas sem dev nenhum (ausentes do manifest — aceite #4). */
  emptyShards: readonly string[];
  /** Shard especial '_' (só quando existe). */
  specialShard: { key: typeof SEARCH_SPECIAL_SHARD_KEY; entries: number } | null;
  /** Logins com < 2 caracteres (motivo do fallback para '_'). */
  shortLoginDevs: number;
  /** Logins cujos 2 primeiros chars tem algo fora de [a-z0-9] (motivo do fallback). */
  sparseDevs: number;
  devsPerShard: { min: number; max: number; avg: number };
  bytesRaw: { min: number; max: number; avg: number };
  bytesCompressed: { min: number; max: number; avg: number };
  /** Shards acima de SEARCH_INDEX_MAX_COMPRESSED_BYTES — log ALTO, nunca corte. */
  overLimitShards: readonly { key: string; bytes: number }[];
  /** Shards subidos ao S3 (0 no modo local --out). */
  uploaded: number;
  /** Manifest subido ao S3 (sempre depois do drain dos shards). */
  manifestUploaded: boolean;
  /** Shards gravados no disco no modo local. */
  writtenToDisk: number;
  /** Manifest gravado no disco no modo local. */
  manifestWritten: boolean;
  elapsedMs: number;
}

/** Relatorio consolidado — impresso SEMPRE (sucesso e falha parcial). */
export function formatSearchIndexReport(result: BuildSearchIndexResult): string {
  const lines = [
    `build-search-index ${result.version}: ${result.devsRead} devs indexados em ` +
      `${result.shardsWritten} shards alfanumericos` +
      `${result.specialShard !== null ? ` + 1 especial ('_' com ${result.specialShard.entries})` : ''} ` +
      `(${result.elapsedMs}ms)`,
    `  excluidos do universo (in_universe=false): ${result.devsExcludedNotInUniverse} — contados, nunca silenciosos`,
    `  devs em in_universe=true sem posicao (fora dos tiles): ${result.devsUnpositioned} — contados, nunca silenciosos`,
    `  shards alfanumericos escritos: ${result.shardsWritten} de ${SEARCH_ALPHANUMERIC_SHARD_KEYS} possiveis ` +
      `(vazios: ${result.emptyShards.length} — ausentes do manifest, o cliente nunca os pede)`,
    `  shard especial '_': ${result.specialShard?.entries ?? 0} devs ` +
      `(logins < 2 chars: ${result.shortLoginDevs}; fora de [a-z0-9] nos 2 primeiros: ${result.sparseDevs} — sparse ok)`,
    `  devs por shard: min ${result.devsPerShard.min}, max ${result.devsPerShard.max}, ` +
      `media ${result.devsPerShard.avg.toFixed(1)}`,
    `  bytes por shard: cru min ${result.bytesRaw.min} / max ${result.bytesRaw.max} / ` +
      `media ${result.bytesRaw.avg.toFixed(0)}; brotli min ${result.bytesCompressed.min} / ` +
      `max ${result.bytesCompressed.max} / media ${result.bytesCompressed.avg.toFixed(0)} ` +
      `(criterio #3: < ${SEARCH_INDEX_MAX_COMPRESSED_BYTES} B)`,
  ];
  if (result.overLimitShards.length > 0) {
    lines.push(
      `  ALERTA ALTO: ${result.overLimitShards.length} shard(s) acima do limite — ` +
        result.overLimitShards.map((entry) => `'${entry.key}' (${entry.bytes} B)`).join(', ') +
        ' — REDESENHAR o formato, nunca cortar',
    );
  }
  if (result.uploaded > 0) {
    lines.push(
      `  upload: ${result.uploaded} shards + manifest no S3 (brotli, immutable)` +
        (result.manifestUploaded ? '' : ' — manifest NAO publicado (falha anterior)'),
    );
  } else if (result.writtenToDisk > 0) {
    lines.push(
      `  modo local: ${result.writtenToDisk} shards gravados em disco (brotli)` +
        (result.manifestWritten ? ' + manifest.json' : ' — manifest NAO gravado (falha anterior)'),
    );
  }
  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// Fluxo principal
// ---------------------------------------------------------------------------

export interface BuildSearchIndexOptions {
  pool: Pool;
  /** S3 do upload. Obrigatorio quando `outDir` nao e informado. */
  s3?: TileWriterS3Options;
  /** Grava os MESMOS bytes brotli em disco, sem S3 (testes/inspecao). */
  outDir?: string;
  /** Versao do path. Default resolvido pelo chamador (instante do build). */
  version: string;
  log?: (message: string) => void;
}

/**
 * Constroi e sobe (ou grava localmente) o indice de busca + manifest. Leitura de devs
 * por keyset acumulada em RAM O(universe) (decisao 2); cada shard e encodado, comprimido
 * e descartado em seguida. Valida o manifest com Zod ANTES de publicar (decisao 9) e
 * publica o manifest SEMPRE DEPOIS do drain dos shards (decisao 7).
 */
export async function buildSearchIndex(options: BuildSearchIndexOptions): Promise<BuildSearchIndexResult> {
  const log = options.log ?? ((message: string) => console.log(`[search-index] ${message}`));
  assertValidVersion(options.version);
  const useS3 = options.outDir === undefined;
  if (useS3 && options.s3 === undefined) {
    throw new RangeError('s3 e obrigatorio quando outDir nao e informado');
  }
  const startedAt = Date.now();

  // 0) Indice u16 das galaxias na MESMA ordem dos tiles (decisao 4).
  const galaxyIndexByGalaxyId = await loadSearchGalaxyIndexMap(options.pool);
  log(`ordem de galaxias do manifest (u16): ${galaxyIndexByGalaxyId.size} galaxias, COLLATE "C"`);

  // 1) Leitura da fatia por keyset, acumulando por shard (decisao 2).
  const byShard = new Map<string, SearchIndexEntry[]>();
  let devsRead = 0;
  let shortLoginDevs = 0;
  let sparseDevs = 0;
  let cursor = 0;
  for (;;) {
    const pageResult = await options.pool.query<SearchDevRowRaw>(SEARCH_DEVS_PAGE_SQL, [
      cursor,
      SEARCH_INDEX_PAGE_SIZE,
    ]);
    const rows = pageResult.rows;
    if (rows.length === 0) {
      break;
    }
    for (const raw of rows) {
      const entry = normalizeSearchDevRow(raw, galaxyIndexByGalaxyId);
      const { key, reason } = searchShardKeyOf(entry.login);
      if (reason === 'short') shortLoginDevs += 1;
      if (reason === 'sparse') sparseDevs += 1;
      const bucket = byShard.get(key) ?? [];
      bucket.push(entry);
      byShard.set(key, bucket);
      devsRead += 1;
      cursor = Math.max(cursor, entry.devId);
    }
    log(`pagina de devs completa (${devsRead} acumulados, cursor ${cursor})`);
  }

  // 2) Excluidos do universo e posicionados-de-fora, contados (regra 6).
  const excludedResult = await options.pool.query<{ not_in_universe: string; unpositioned: string }>(
    SEARCH_EXCLUDED_COUNTS_SQL,
  );
  const devsExcludedNotInUniverse = Number(excludedResult.rows[0]?.not_in_universe ?? 0);
  const devsUnpositioned = Number(excludedResult.rows[0]?.unpositioned ?? 0);
  log(
    `devs lidos: ${devsRead}; fora do universo (in_universe=false): ` +
      `${devsExcludedNotInUniverse}; posicionados-de-fora (sem posicao): ${devsUnpositioned} ` +
      '— contados, nunca silenciosos',
  );

  // 3) Cada shard: ordena (contrato do codec), encoda, comprime, escreve.
  const emptyShards: string[] = [];
  const overLimitShards: { key: string; bytes: number }[] = [];
  const devsPerShard: number[] = [];
  const bytesRaw: number[] = [];
  const bytesCompressed: number[] = [];
  let uploaded = 0;
  let writtenToDisk = 0;
  let manifestUploaded = false;
  let manifestWritten = false;

  let s3Client: S3Client | null = null;
  let uploadPool: UploadPool | null = null;
  if (useS3 && options.s3 !== undefined) {
    const clientConfig: S3ClientConfig = {
      region: options.s3.region ?? 'us-east-1',
      endpoint: options.s3.endpoint,
      forcePathStyle: options.s3.forcePathStyle ?? true,
      maxAttempts: 1, // retry proprio e explicito — o do SDK ficaria invisivel
      credentials:
        options.s3.accessKeyId !== undefined && options.s3.secretAccessKey !== undefined
          ? { accessKeyId: options.s3.accessKeyId, secretAccessKey: options.s3.secretAccessKey }
          : undefined,
    };
    s3Client = new S3Client(clientConfig);
    uploadPool = new UploadPool(SEARCH_INDEX_UPLOAD_CONCURRENCY);
  }

  // Chaves deterministas: lexicograficas ('_' inclusa — o manifest separa depois).
  const shardKeys = [...byShard.keys()].sort();
  const manifestShards: SearchIndexManifest['shards'] = [];
  let specialEntries = 0;
  let drained = false;

  try {
    for (const key of shardKeys) {
      const entries = byShard.get(key)!;
      // Ordem e contrato do codec (decisao 6): (login lowercase, devId) ascendente.
      entries.sort((a, b) => {
        const lowerA = a.login.toLowerCase();
        const lowerB = b.login.toLowerCase();
        if (lowerA < lowerB) return -1;
        if (lowerA > lowerB) return 1;
        return a.devId - b.devId;
      });

      const buffer = encodeSearchShard(entries);
      const rawBytes = buffer.byteLength;
      const compressed = brotliCompressSync(Buffer.from(buffer), {
        params: { [zlibConstants.BROTLI_PARAM_QUALITY]: SEARCH_INDEX_BROTLI_QUALITY },
      });

      devsPerShard.push(entries.length);
      bytesRaw.push(rawBytes);
      bytesCompressed.push(compressed.byteLength);
      if (compressed.byteLength > SEARCH_INDEX_MAX_COMPRESSED_BYTES) {
        overLimitShards.push({ key, bytes: compressed.byteLength });
        log(
          `ALERTA ALTO: shard '${key}' com ${compressed.byteLength} B comprimido ` +
            `(limite ${SEARCH_INDEX_MAX_COMPRESSED_BYTES} B) — nunca cortar; redesenhar o formato`,
        );
      }

      if (key === SEARCH_SPECIAL_SHARD_KEY) {
        specialEntries = entries.length;
      } else {
        manifestShards.push({ key, path: `${key}.bin`, entries: entries.length });
      }

      if (useS3) {
        uploadPool!.push(searchShardKey(options.version, key), () =>
          putShardWithRetry(
            s3Client!,
            options.s3!,
            searchShardKey(options.version, key),
            compressed,
            SEARCH_INDEX_UPLOAD_RETRIES,
            SEARCH_INDEX_CONTENT_TYPE,
            log,
          ),
        );
        uploaded += 1;
      } else {
        await mkdir(options.outDir!, { recursive: true });
        await writeFile(join(options.outDir!, `${key}.bin`), compressed);
        writtenToDisk += 1;
      }
      log(
        `shard '${key}': ${entries.length} devs, ${rawBytes} B cru / ${compressed.byteLength} B brotli`,
      );
    }

    // Manifest (decisao 9): monta, valida com Zod, e publica DEPOIS do drain — shard
    // faltando nunca vira manifest publicado (decisao 7).
    const manifest: SearchIndexManifest = {
      version: options.version,
      generatedAt: new Date().toISOString(),
      shards: manifestShards,
      shardsCount: manifestShards.length,
      devsCount: devsRead,
      special:
        specialEntries > 0
          ? { key: SEARCH_SPECIAL_SHARD_KEY, path: `${SEARCH_SPECIAL_SHARD_KEY}.bin`, entries: specialEntries }
          : undefined,
    };
    const parsed = searchIndexManifestSchema.safeParse(manifest);
    if (!parsed.success) {
      const issues = parsed.error.issues
        .slice(0, 5)
        .map((issue) => `${issue.path.join('.') || '(raiz)'}: ${issue.message}`)
        .join('; ');
      throw new TypeError(
        `manifest invalido na fronteira Zod (${parsed.error.issues.length} problema(s)): ${issues}`,
      );
    }
    const manifestBytes = new TextEncoder().encode(JSON.stringify(parsed.data));
    const manifestCompressed = brotliCompressSync(manifestBytes, {
      params: { [zlibConstants.BROTLI_PARAM_QUALITY]: SEARCH_INDEX_BROTLI_QUALITY },
    });

    if (useS3) {
      await uploadPool!.drain(); // lanca AggregateError com as keys — manifest nunca sobe sozinho
      drained = true;
      await putShardWithRetry(
        s3Client!,
        options.s3!,
        searchManifestKey(options.version),
        manifestCompressed,
        SEARCH_INDEX_UPLOAD_RETRIES,
        SEARCH_INDEX_MANIFEST_CONTENT_TYPE,
        log,
      );
      manifestUploaded = true;
      log(`manifest publicado: ${manifestShards.length} shards, ${devsRead} devs, ${manifestCompressed.byteLength} B brotli`);
    } else {
      await mkdir(options.outDir!, { recursive: true });
      await writeFile(join(options.outDir!, 'manifest.json'), manifestCompressed);
      manifestWritten = true;
      log(`manifest gravado em disco: ${manifestShards.length} shards, ${devsRead} devs`);
    }
  } finally {
    if (uploadPool !== null && !drained) {
      // Drain ANTES do destroy: PUTs em flight precisam do client vivo; falha acumulada
      // aqui aborta o build com a lista de keys (regra #6).
      await uploadPool.drain();
    }
    s3Client?.destroy();
  }

  // 4) Shards alfanumericos vazios: as chaves possiveis que nao existem (nao entram no
  //    manifest — aceite #4). Derivado do keyspace, nunca uma segunda leitura.
  const writtenKeys = new Set(manifestShards.map((shard) => shard.key));
  for (const first of 'abcdefghijklmnopqrstuvwxyz0123456789') {
    for (const second of 'abcdefghijklmnopqrstuvwxyz0123456789') {
      const candidate = `${first}${second}`;
      if (!writtenKeys.has(candidate)) {
        emptyShards.push(candidate);
      }
    }
  }
  emptyShards.sort();

  const avg = (values: number[]): number =>
    values.length === 0 ? 0 : values.reduce((sum, value) => sum + value, 0) / values.length;
  const result: BuildSearchIndexResult = {
    version: options.version,
    devsRead,
    devsExcludedNotInUniverse,
    devsUnpositioned,
    shardsWritten: manifestShards.length,
    emptyShards,
    specialShard: specialEntries > 0 ? { key: SEARCH_SPECIAL_SHARD_KEY, entries: specialEntries } : null,
    shortLoginDevs,
    sparseDevs,
    devsPerShard: {
      min: devsPerShard.length === 0 ? 0 : Math.min(...devsPerShard),
      max: devsPerShard.length === 0 ? 0 : Math.max(...devsPerShard),
      avg: avg(devsPerShard),
    },
    bytesRaw: {
      min: bytesRaw.length === 0 ? 0 : Math.min(...bytesRaw),
      max: bytesRaw.length === 0 ? 0 : Math.max(...bytesRaw),
      avg: avg(bytesRaw),
    },
    bytesCompressed: {
      min: bytesCompressed.length === 0 ? 0 : Math.min(...bytesCompressed),
      max: bytesCompressed.length === 0 ? 0 : Math.max(...bytesCompressed),
      avg: avg(bytesCompressed),
    },
    overLimitShards,
    uploaded,
    manifestUploaded,
    writtenToDisk,
    manifestWritten,
    elapsedMs: Date.now() - startedAt,
  };
  log(formatSearchIndexReport(result));
  return result;
}