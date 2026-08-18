// Shards estaticos de detalhe de desenvolvedor (GU-701, L7-01).
//
//   devs/{version}/{devId mod 4096}.json   (~7.300 devs por shard em 30M)
//
// O painel de detalhe (GU-1005) abre um shard e materializa a estrela, os
// planetas e as luas SEM segundo request: cada entrada traz as metricas, as
// orgs, o historico mensal de 13 meses (12 rolantes + mes corrente = a janela
// de retencao de dev_metrics_monthly — migration 005; a tabela e o que existe,
// o cliente nao deve assumir 13 linhas) e os repos do dev com parametros de
// orbita + issues_open/prs_open (as luas, migration 015 + sync-moons).
//
// DECISOES CENTRAIS:
//
//  1. PARTICIONAMENTO devId mod 4096 (riskNote da task): distribui uniforme —
//     faixas criariam shards gigantes nos ids antigos. Nome do arquivo SEM
//     zero-padding ('0.json'..'4095.json'), mesmo padrao do ADR-hospedagem.
//
//  2. MEMORIA O(universo) ~3GB para 30M devs (precedente aceito do
//     GU-601/GU-604: octree em RAM): a leitura de devs acumula uma entrada
//     enxuta por dev em Map<shard, entries>. Depois cada shard e processado
//     um por vez (3 queries Postgres + montagem + validacao + compressao) e
//     descartado — o pico alem do acumulo e O(shard).
//
//  3. FONTE E A FATIA JA LIMPA (regra inviolavel #8): leitura com
//     `in_universe = true` — buracos negros INCLUIDOS (in_universe=true);
//     opt-outs ja foram DELETADOS de devs pelo apply-opt-out (GU-404), entao
//     a omissao e POR CONSTRUCAO, nunca refeita aqui. in_universe=false e
//     CONTADO no relatorio (regra 6 — corte nunca silencioso).
//
//  4. SHAPE JSON COM ORDEM DE CHAVES FIXA: determinismo byte-a-byte entre
//     builds do mesmo Postgres (o cliente pode cachear por etag/versao).
//     Campos nulos sao serializados como null (nunca omitidos): o contrato
//     Zod e estavel e o cliente nao adivinha. Campos extras (galaxy_id,
//     color_class, brightness_class) custam centenas de bytes por shard e
//     deixam o painel renderizar a estrela consistente com o tile. O historico
//     viaja como pares [YYYYMM, commits] (mes explicito, ~35% menor que o
//     objeto {month, commits} — medido no criterio #6; contrato identico).
//
//  4b. BROTLI q11 (nao q5 dos tiles): medido com 7300 devs realistas
//     (distribuicao log-normal de commits com ~35% de meses zerados, stars/
//     forks de cauda pesada): q5 da ~470-650 KB — o teto de 400 KB e o motivo
//     do q11; build offline torna o custo desprezivel.
//
//  5. VALIDACAO ZOD ANTES DO PUT (fronteira): schema definido NESTE modulo
//     (o filesHint nao toca packages/schema — shards sao JSON proprio do
//     pipeline; TILE_SCHEMA_VERSION intacto). Shard corrompido ABORTA com o
//     indice — nunca lixo no ar.
//
//  6. UPLOAD SEM HEAD: 4096 objetos (ordem de grandeza menor que os ~100k
//     tiles de GU-603) e o PUT e idempotente (path versionado, mesmos bytes).
//     Retry explicito com backoff+jitter em 429/5xx/rede — o MESMO padrao do
//     writer de tiles, reimplementado localmente (refatorar o writer para
//     exportar seria fora de escopo). Upload em pool paralelo (16 em flight,
//     mesma concorrencia dos tiles); falhas de PUT acumulam e o drain ABORTA
//     com a lista de keys — nunca versao publicada com shard faltando.
//     `--out <dir>` grava os MESMOS bytes brotli no disco, sem S3 (testes
//     reais e inspecao).
//
//  7. CRITERIO #6 (< 400 KB comprimido por shard): medido no relatorio
//     (min/max/media). Shard acima do limite LOG ALTO e nunca e cortado —
//     se um shard realista passar, REDESENHAR o shape, nao maquiar.
//
//  8. RELATORIO COM TODAS AS CONTAGENS (regra 6): devs lidos, in_universe
//     excluidos, shards escritos/vazios, devs por shard min/max/media, bytes
//     cru/brotli min/max/media.
//
//  9. A FONTE DOS PLANETAS E `repos` (ja sincronizada por sync-repos +
//     sync-moons): orbit_radius/speed/eccentricity sao os valores
//     deterministicos de GU-304; issues_open/prs_open sao as luas de GU-701.
//     Repo sem linha em repos nao existe para o dev (o sync-repos resolve o
//     owner; orfao e auditado la, nunca inventado aqui).

import { PutObjectCommand, S3Client, type S3ClientConfig } from '@aws-sdk/client-s3';
import type { Pool } from 'pg';
import { brotliCompressSync, constants as zlibConstants } from 'node:zlib';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import {
  TILE_CACHE_CONTROL,
  assertValidVersion,
  type TileWriterS3Options,
} from '../tile/writer.js';

/** Quantidade de shards (riskNote: particao uniforme por modulo). */
export const DEV_SHARDS_COUNT = 4096;

/** Prefixo dos shards no bucket: `devs/` (GU-701 aceite #1). */
export const DEV_SHARDS_PREFIX = 'devs/';

/** Cache-Control dos shards: path versionado, imutavel — mesmo padrao dos tiles. */
export const DEV_SHARDS_CACHE_CONTROL = TILE_CACHE_CONTROL;

/** Content-Type dos shards JSON. */
export const DEV_SHARDS_CONTENT_TYPE = 'application/json; charset=utf-8';

/** Quality do brotli: 11 (maximo). Medido no teste do criterio #6 (GU-701):
 * 7300 devs realistas (distribuicao log-normal de commits com ~35% de meses
 * zerados, stars/forks de cauda pesada) dao ~358 KB comprimidos com q11 contra
 * ~470-650 KB com q5 — o teto de 400 KB e o motivo. O build e offline e o custo
 * extra (~0,3 s por shard de 4 MB) e desprezivel frente ao octree. */
export const DEV_SHARDS_BROTLI_QUALITY = 11;

/** Criterio de aceite #6: shard comprimido deve ficar abaixo de 400 KB. */
export const DEV_SHARDS_MAX_COMPRESSED_BYTES = 400 * 1024;

/** Tamanho da pagina do keyset de devs (memoria bounded por pagina). */
export const DEV_SHARDS_PAGE_SIZE = 50_000;

/** Retries por upload APOS a 1a tentativa (mesmo padrao do writer de tiles). */
export const DEV_SHARDS_UPLOAD_RETRIES = 3;

/** Base do backoff exponencial (mesma forma do writer de tiles). */
export const DEV_SHARDS_BACKOFF_BASE_MS = 1000;

/** Teto do backoff. */
export const DEV_SHARDS_MAX_BACKOFF_MS = 30_000;

/** Concorrencia default do pool de upload. */
export const DEV_SHARDS_UPLOAD_CONCURRENCY = 16;

// ---------------------------------------------------------------------------
// Contrato Zod da fronteira (decisao 5) — ordem de chaves FIXA e obrigatoria
// ---------------------------------------------------------------------------

const metricsSchema = z.object({
  commits_total: z.number().int().nonnegative(),
  commits_12m: z.number().int().nonnegative(),
  repos_count: z.number().int().nonnegative(),
  stars_received: z.number().int().nonnegative(),
  followers: z.number().int().nonnegative(),
});

const orgEntrySchema = z.object({
  org_id: z.number().int().positive(),
  login: z.string(),
  name: z.string().nullable(),
});

/**
 * Um ponto do historico: [YYYYMM, commits] — o mes como inteiro YYYYMM
 * (ex.: 202508). Medido no criterio #6 (GU-701): par compacto ~35% menor que
 * o objeto {month, commits} com o MESMO contrato (mes explicito — o cliente
 * nunca deriva mes de posicao no array nem do version do build).
 */
const historyEntrySchema = z.tuple([
  z.number().int().min(201_102).max(209_912),
  z.number().int().nonnegative(),
]);

const planetEntrySchema = z.object({
  repo_id: z.number().int().positive(),
  name: z.string(),
  language: z.string().nullable(),
  stars: z.number().int().nonnegative(),
  forks: z.number().int().nonnegative(),
  orbit_radius: z.number().positive(),
  orbit_speed: z.number().positive(),
  orbit_eccentricity: z.number().positive(),
  issues_open: z.number().int().nonnegative(),
  prs_open: z.number().int().nonnegative(),
});

/** Uma entrada de dev dentro do shard (aceites #2/#3 — ordem de chaves fixa). */
export const devShardEntrySchema = z.object({
  dev_id: z.number().int().positive(),
  login: z.string(),
  name: z.string().nullable(),
  avatar_url: z.string().nullable(),
  galaxy_id: z.string().nullable(),
  color_class: z.string().nullable(),
  brightness_class: z.string().nullable(),
  metrics: metricsSchema,
  languages_percentages: z.record(z.string(), z.number()).nullable(),
  orgs: z.array(orgEntrySchema),
  history: z.array(historyEntrySchema),
  planets: z.array(planetEntrySchema),
});

/** O shard inteiro e um array de entradas (aceite #1: "cada entrada traz"). */
export const devShardSchema = z.array(devShardEntrySchema);

export type DevShardEntry = z.infer<typeof devShardEntrySchema>;
export type DevShard = z.infer<typeof devShardSchema>;

// ---------------------------------------------------------------------------
// Tipos de leitura (pg serializa bigint/integer como string)
// ---------------------------------------------------------------------------

/** Linha crua de devs (fatia limpa — decisao 3). */
export interface DevRowRaw {
  dev_id: string | number;
  login: string;
  name: string | null;
  avatar_url: string | null;
  galaxy_id: string | null;
  color_class: string | null;
  brightness_class: string | null;
  commits_total: string | number;
  commits_12m: string | number;
  repos_count: string | number;
  stars_received: string | number;
  followers: string | number;
  languages_percentages: Record<string, number> | null;
}

/** Linha crua de repos do dev (planetas + luas). */
export interface DevRepoRowRaw {
  repo_id: string | number;
  name: string;
  language: string | null;
  stars: string | number;
  forks: string | number;
  orbit_radius: number;
  orbit_speed: number;
  orbit_eccentricity: number;
  issues_open: string | number;
  prs_open: string | number;
  /** Dono do repo (agrupamento por dev no shard). */
  owner_dev_id: string | number;
}

/** Linha crua do join org_members x orgs (orgs do dev). */
export interface DevOrgRowRaw {
  /** Dev membro da org (agrupamento por dev no shard). */
  dev_id: string | number;
  org_id: string | number;
  login: string;
  name: string | null;
}

/** Linha crua de dev_metrics_monthly (historico). */
export interface DevHistoryRowRaw {
  dev_id: string | number;
  /** DATE do Postgres: 'YYYY-MM-DD'. */
  month: string;
  commits: string | number;
}

/** Entrada acumulada por shard durante a leitura (decisao 2). */
interface DevAccumulator {
  devId: number;
  entry: Omit<DevShardEntry, 'orgs' | 'history' | 'planets'>;
}

// ---------------------------------------------------------------------------
// Pure: shard mapping e normalizacao (fronteira do builder)
// ---------------------------------------------------------------------------

/** Shard de um dev: devId mod shardsCount (particao uniforme, riskNote). */
export function devShardOf(devId: number, shardsCount: number = DEV_SHARDS_COUNT): number {
  if (!Number.isInteger(devId) || devId < 0) {
    throw new RangeError(`dev_id invalido para shard: ${devId}`);
  }
  if (!Number.isInteger(shardsCount) || shardsCount < 1) {
    throw new RangeError(`shardsCount invalido: ${shardsCount}`);
  }
  return devId % shardsCount;
}

/** Key do shard no bucket: `devs/{version}/{shardIndex}.json` (sem padding). */
export function devShardKey(version: string, shardIndex: number): string {
  assertValidVersion(version);
  if (!Number.isInteger(shardIndex) || shardIndex < 0 || shardIndex >= DEV_SHARDS_COUNT) {
    throw new RangeError(`shardIndex fora de 0..${DEV_SHARDS_COUNT - 1}: ${shardIndex}`);
  }
  return `${DEV_SHARDS_PREFIX}${version}/${shardIndex}.json`;
}

function toNonNegativeInteger(value: string | number, field: string): number {
  const number = typeof value === 'string' ? Number(value) : value;
  if (!Number.isSafeInteger(number) || number < 0) {
    throw new TypeError(
      `valor corrompido em ${field}: ${JSON.stringify(value)} ` +
        '(esperado inteiro seguro >= 0) — build abortado, nunca metrica inventada',
    );
  }
  return number;
}

/** Normaliza a linha crua de devs para o acumulador (validacao na fronteira). */
export function normalizeDevRow(raw: DevRowRaw): DevAccumulator {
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
  return {
    devId,
    entry: {
      dev_id: devId,
      login: raw.login,
      name: raw.name,
      avatar_url: raw.avatar_url,
      galaxy_id: raw.galaxy_id,
      color_class: raw.color_class,
      brightness_class: raw.brightness_class,
      metrics: {
        commits_total: toNonNegativeInteger(raw.commits_total, `commits_total do dev ${devId}`),
        commits_12m: toNonNegativeInteger(raw.commits_12m, `commits_12m do dev ${devId}`),
        repos_count: toNonNegativeInteger(raw.repos_count, `repos_count do dev ${devId}`),
        stars_received: toNonNegativeInteger(raw.stars_received, `stars_received do dev ${devId}`),
        followers: toNonNegativeInteger(raw.followers, `followers do dev ${devId}`),
      },
      languages_percentages: raw.languages_percentages,
    },
  };
}

// ---------------------------------------------------------------------------
// SQL (constantes testaveis)
// ---------------------------------------------------------------------------

/** Pagina do keyset sobre devs (fatia limpa: in_universe=true, decisao 3). */
export const DEVS_PAGE_SQL = `
SELECT dev_id, login, name, avatar_url, galaxy_id, color_class, brightness_class,
       commits_total, commits_12m, repos_count, stars_received, followers,
       languages_percentages
FROM devs
WHERE in_universe = true
  AND dev_id > $1
ORDER BY dev_id
LIMIT $2`;

/** Excluidos do universo, CONTADOS para o relatorio (regra 6 — nunca silencio). */
export const EXCLUDED_DEVS_COUNT_SQL = `
SELECT count(*) AS n FROM devs WHERE in_universe = false`;

/** Planetas dos devs do shard (luas inclusas — migration 015 + sync-moons). */
export const SHARD_REPOS_SQL = `
SELECT repo_id, name, language, stars, forks,
       orbit_radius, orbit_speed, orbit_eccentricity, issues_open, prs_open,
       owner_dev_id
FROM repos
WHERE owner_dev_id = ANY($1::bigint[])
ORDER BY repo_id`;

/** Orgs dos devs do shard (join com orgs; org sem nome -> name null honesto). */
export const SHARD_ORGS_SQL = `
SELECT m.dev_id, o.org_id, o.login, o.name
FROM org_members m
JOIN orgs o ON o.org_id = m.org_id
WHERE m.dev_id = ANY($1::bigint[])
ORDER BY o.org_id`;

/** Historico mensal dos devs do shard (a janela que a tabela tem, ordenado). */
export const SHARD_HISTORY_SQL = `
SELECT dev_id, month, commits
FROM dev_metrics_monthly
WHERE dev_id = ANY($1::bigint[])
ORDER BY dev_id, month`;

// ---------------------------------------------------------------------------
// Upload (decisao 6): PUT com retry explicito, sem HEAD — mesmo padrao do
// writer de tiles, reimplementado localmente (sem refatorar writer.ts).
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
          ContentType: DEV_SHARDS_CONTENT_TYPE,
          ContentEncoding: 'br',
          CacheControl: DEV_SHARDS_CACHE_CONTROL,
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
        await sleep(backoffDelay(attempts, DEV_SHARDS_BACKOFF_BASE_MS, DEV_SHARDS_MAX_BACKOFF_MS));
        continue;
      }
      throw error;
    }
  }
}

/**
 * Pool de upload com N PUTs em flight (mesma mecanica do writer de tiles):
 * falhas sao acumuladas por key — o drain continua os demais PUTs e, ao fim,
 * lanca com a lista completa (nunca versao publicada com shard faltando, e o
 * erro nunca e engolido: regra #6).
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

export interface BuildDevShardsResult {
  version: string;
  shardsCount: number;
  /** Devs lidos da fatia (in_universe=true). */
  devsRead: number;
  /** Devs fora do universo (in_universe=false) — CONTADOS, nunca silenciosos. */
  devsExcludedNotInUniverse: number;
  /** Shards com pelo menos 1 dev, escritos/upados. */
  shardsWritten: number;
  /** Indices dos shards vazios (ok — esperado com 30M devs e mod uniforme). */
  emptyShards: readonly number[];
  devsPerShard: { min: number; max: number; avg: number };
  bytesRaw: { min: number; max: number; avg: number };
  bytesCompressed: { min: number; max: number; avg: number };
  /** Shards acima de DEV_SHARDS_MAX_COMPRESSED_BYTES — log ALTO, nunca corte. */
  overLimitShards: readonly { shard: number; bytes: number }[];
  /** Shards subidos ao S3 (0 no modo local --out). */
  uploaded: number;
  /** Shards gravados no disco no modo local. */
  writtenToDisk: number;
  elapsedMs: number;
}

/** Relatorio consolidado — impresso SEMPRE (sucesso e falha parcial). */
export function formatDevShardsReport(result: BuildDevShardsResult): string {
  const lines = [
    `build-dev-shards ${result.version}: ${result.devsRead} devs em ${result.shardsCount} shards ` +
      `(${result.elapsedMs}ms)`,
    `  excluidos do universo (in_universe=false): ${result.devsExcludedNotInUniverse} — contados, nunca silenciosos`,
    `  shards escritos: ${result.shardsWritten} (vazios: ${result.emptyShards.length} — ok)`,
    `  devs por shard: min ${result.devsPerShard.min}, max ${result.devsPerShard.max}, ` +
      `media ${result.devsPerShard.avg.toFixed(1)}`,
    `  bytes por shard: cru min ${result.bytesRaw.min} / max ${result.bytesRaw.max} / ` +
      `media ${result.bytesRaw.avg.toFixed(0)}; brotli min ${result.bytesCompressed.min} / ` +
      `max ${result.bytesCompressed.max} / media ${result.bytesCompressed.avg.toFixed(0)} ` +
      `(criterio #6: < ${DEV_SHARDS_MAX_COMPRESSED_BYTES} B)`,
  ];
  if (result.overLimitShards.length > 0) {
    lines.push(
      `  ALERTA ALTO: ${result.overLimitShards.length} shard(s) acima do limite — ` +
        result.overLimitShards.map((entry) => `#${entry.shard} (${entry.bytes} B)`).join(', ') +
        ' — REDESENHAR o shape, nunca cortar',
    );
  }
  if (result.uploaded > 0) {
    lines.push(`  upload: ${result.uploaded} shards no S3 (brotli, immutable)`);
  } else if (result.writtenToDisk > 0) {
    lines.push(`  modo local: ${result.writtenToDisk} shards gravados em disco (brotli)`);
  }
  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// Fluxo principal
// ---------------------------------------------------------------------------

export interface BuildDevShardsOptions {
  pool: Pool;
  /** S3 do upload. Obrigatorio quando `outDir` nao e informado. */
  s3?: TileWriterS3Options;
  /** Grava os MESMOS bytes brotli em disco, sem S3 (testes/inspecao). */
  outDir?: string;
  /** Versao do path. Default resolvido pelo chamador (instante do build). */
  version: string;
  /** Quantidade de shards (default 4096; < 4096 so para dev/teste). */
  shardsCount?: number;
  log?: (message: string) => void;
}

/**
 * Constroi e sobe (ou grava localmente) os shards de detalhe. Leitura de devs
 * por keyset acumulada em RAM O(universe) (decisao 2); cada shard e processado
 * e descartado em seguida. Valida cada shard com Zod ANTES do PUT (decisao 5).
 */
export async function buildDevShards(options: BuildDevShardsOptions): Promise<BuildDevShardsResult> {
  const log = options.log ?? ((message: string) => console.log(`[dev-shards] ${message}`));
  const shardsCount = options.shardsCount ?? DEV_SHARDS_COUNT;
  if (!Number.isInteger(shardsCount) || shardsCount < 1 || shardsCount > DEV_SHARDS_COUNT) {
    throw new RangeError(
      `shardsCount deve ser inteiro em 1..${DEV_SHARDS_COUNT} (acima de 4096 so para dev/teste), recebido: ${shardsCount}`,
    );
  }
  assertValidVersion(options.version);
  const useS3 = options.outDir === undefined;
  if (useS3 && options.s3 === undefined) {
    throw new RangeError('s3 e obrigatorio quando outDir nao e informado');
  }
  const startedAt = Date.now();

  // 1) Leitura da fatia por keyset, acumulando por shard (decisao 2).
  const byShard = new Map<number, DevAccumulator[]>();
  let devsRead = 0;
  let cursor = 0;
  for (;;) {
    const pageResult = await options.pool.query<DevRowRaw>(DEVS_PAGE_SQL, [cursor, DEV_SHARDS_PAGE_SIZE]);
    const rows = pageResult.rows;
    if (rows.length === 0) {
      break;
    }
    for (const raw of rows) {
      const accumulated = normalizeDevRow(raw);
      const shard = devShardOf(accumulated.devId, shardsCount);
      const bucket = byShard.get(shard) ?? [];
      bucket.push(accumulated);
      byShard.set(shard, bucket);
      devsRead += 1;
      cursor = Math.max(cursor, accumulated.devId);
    }
    log(`pagina de devs completa (${devsRead} acumulados, cursor ${cursor})`);
  }

  // 2) Excluidos do universo, contados para o relatorio (regra 6).
  const excludedResult = await options.pool.query<{ n: string }>(EXCLUDED_DEVS_COUNT_SQL);
  const devsExcludedNotInUniverse = Number(excludedResult.rows[0]?.n ?? 0);
  log(
    `devs lidos: ${devsRead}; fora do universo (in_universe=false): ` +
      `${devsExcludedNotInUniverse} — contados, nunca silenciosos`,
  );

  // 3) Cada shard: 3 queries, montagem, validacao Zod, compressao, escrita.
  const emptyShards: number[] = [];
  const overLimitShards: { shard: number; bytes: number }[] = [];
  const devsPerShard: number[] = [];
  const bytesRaw: number[] = [];
  const bytesCompressed: number[] = [];
  let uploaded = 0;
  let writtenToDisk = 0;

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
    uploadPool = new UploadPool(DEV_SHARDS_UPLOAD_CONCURRENCY);
  }

  try {
    for (let shard = 0; shard < shardsCount; shard += 1) {
      const accumulated = byShard.get(shard);
      if (accumulated === undefined || accumulated.length === 0) {
        emptyShards.push(shard);
        continue;
      }
      const devIds = accumulated.map((item) => item.devId);

      // Planetas por dev: repos.owner_dev_id agrupa (um repo tem um dono).
      const reposResult = await options.pool.query<DevRepoRowRaw>(SHARD_REPOS_SQL, [devIds]);
      const planetsByDev = new Map<number, DevShardEntry['planets']>();
      for (const raw of reposResult.rows) {
        const ownerDevId = toNonNegativeInteger(raw.owner_dev_id, `owner_dev_id do repo ${raw.repo_id}`);
        const planets = planetsByDev.get(ownerDevId) ?? [];
        planets.push({
          repo_id: toNonNegativeInteger(raw.repo_id, `repo_id de ${raw.name}`),
          name: raw.name,
          language: raw.language,
          stars: toNonNegativeInteger(raw.stars, `stars de ${raw.name}`),
          forks: toNonNegativeInteger(raw.forks, `forks de ${raw.name}`),
          orbit_radius: raw.orbit_radius,
          orbit_speed: raw.orbit_speed,
          orbit_eccentricity: raw.orbit_eccentricity,
          issues_open: toNonNegativeInteger(raw.issues_open, `issues_open de ${raw.name}`),
          prs_open: toNonNegativeInteger(raw.prs_open, `prs_open de ${raw.name}`),
        });
        planetsByDev.set(ownerDevId, planets);
      }

      const orgsResult = await options.pool.query<DevOrgRowRaw>(SHARD_ORGS_SQL, [devIds]);
      const historyResult = await options.pool.query<DevHistoryRowRaw>(SHARD_HISTORY_SQL, [devIds]);

      // Historico por dev ('YYYY-MM-DD' do DATE -> par [YYYYMM, commits]).
      const historyByDev = new Map<number, DevShardEntry['history']>();
      for (const raw of historyResult.rows) {
        const devId = toNonNegativeInteger(raw.dev_id, `dev_id do historico ${raw.month}`);
        const months = historyByDev.get(devId) ?? [];
        const month = Number(raw.month.slice(0, 7).replace('-', ''));
        if (!Number.isInteger(month) || month < 201_102 || month > 209_912) {
          throw new TypeError(
            `valor corrompido em month do dev ${devId}: ${JSON.stringify(raw.month)} ` +
              '(esperado DATE YYYY-MM-DD) — build abortado, nunca mes inventado',
          );
        }
        months.push([month, toNonNegativeInteger(raw.commits, `commits de (${devId}, ${raw.month})`)]);
        historyByDev.set(devId, months);
      }

      // Orgs por dev (join ja ordenado por org_id — ordem deterministica).
      const orgsByDev = new Map<number, DevShardEntry['orgs']>();
      for (const raw of orgsResult.rows) {
        const memberDevId = toNonNegativeInteger(raw.dev_id, `dev_id da org ${raw.org_id}`);
        const orgs = orgsByDev.get(memberDevId) ?? [];
        orgs.push({
          org_id: toNonNegativeInteger(raw.org_id, `org_id de ${raw.login}`),
          login: raw.login,
          name: raw.name,
        });
        orgsByDev.set(memberDevId, orgs);
      }

      // Monta o shard completo (entradas ordenadas por dev_id — determinismo).
      const shardEntries: DevShardEntry[] = [];
      for (const item of accumulated) {
        shardEntries.push({
          ...item.entry,
          orgs: orgsByDev.get(item.devId) ?? [],
          history: historyByDev.get(item.devId) ?? [],
          planets: planetsByDev.get(item.devId) ?? [],
        });
      }
      shardEntries.sort((a, b) => a.dev_id - b.dev_id);

      const parsed = devShardSchema.safeParse(shardEntries);
      if (!parsed.success) {
        const issues = parsed.error.issues
          .slice(0, 5)
          .map((issue) => `${issue.path.join('.') || '(raiz)'}: ${issue.message}`)
          .join('; ');
        throw new TypeError(
          `shard ${shard} invalido na fronteira Zod (${parsed.error.issues.length} problema(s)): ${issues}`,
        );
      }

      const rawBytes = new TextEncoder().encode(JSON.stringify(parsed.data));
      const compressed = brotliCompressSync(rawBytes, {
        params: { [zlibConstants.BROTLI_PARAM_QUALITY]: DEV_SHARDS_BROTLI_QUALITY },
      });

      devsPerShard.push(shardEntries.length);
      bytesRaw.push(rawBytes.byteLength);
      bytesCompressed.push(compressed.byteLength);
      if (compressed.byteLength > DEV_SHARDS_MAX_COMPRESSED_BYTES) {
        overLimitShards.push({ shard, bytes: compressed.byteLength });
        log(
          `ALERTA ALTO: shard ${shard} com ${compressed.byteLength} B comprimido ` +
            `(limite ${DEV_SHARDS_MAX_COMPRESSED_BYTES} B) — nunca cortar; redesenhar o shape`,
        );
      }

      const key = devShardKey(options.version, shard);
      if (useS3) {
        // Enfileira o PUT (pool paralelo); o drain no fim aborta com as keys
        // que esgotaram os retries — nunca publicar com shard faltando.
        uploadPool!.push(key, () =>
          putShardWithRetry(s3Client!, options.s3!, key, compressed, DEV_SHARDS_UPLOAD_RETRIES, log),
        );
        uploaded += 1;
      } else {
        await mkdir(options.outDir!, { recursive: true });
        await writeFile(join(options.outDir!, `${shard}.json`), compressed);
        writtenToDisk += 1;
      }
      log(`shard ${shard}: ${shardEntries.length} devs, ${rawBytes.byteLength} B cru / ${compressed.byteLength} B brotli`);
    }
  } finally {
    if (uploadPool !== null) {
      // Drain ANTES do destroy: PUTs em flight precisam do client vivo; falha
      // acumulada aqui aborta o build com a lista de keys (regra #6).
      await uploadPool.drain();
    }
    s3Client?.destroy();
  }

  const avg = (values: number[]): number =>
    values.length === 0 ? 0 : values.reduce((sum, value) => sum + value, 0) / values.length;
  const result: BuildDevShardsResult = {
    version: options.version,
    shardsCount,
    devsRead,
    devsExcludedNotInUniverse,
    shardsWritten: devsPerShard.length,
    emptyShards,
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
    writtenToDisk,
    elapsedMs: Date.now() - startedAt,
  };
  log(formatDevShardsReport(result));
  return result;
}