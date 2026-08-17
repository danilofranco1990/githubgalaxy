// Publicacao atomica de versao do universo (GU-604, L6-04).
//
//   tiles/{version}/...        (escritos por GU-603 via uploadTiles)
//   universe/{version}/manifest.json
//   universe/{version}/tile_index.bin
//   universe/latest.json       (PONTEIRO — trocado POR ULTIMO)
//
// Ordem obrigatoria (aceite #3):
//   1. tiles (GU-603, com HEAD/retry/retomada proprios);
//   2. tile_index.bin (referenciado pelo manifest);
//   3. manifest.json — validado por UniverseManifestSchema ANTES de qualquer
//      upload (aceite #1: manifest invalido ABORTA o build, com zero PUTs);
//   4. latest.json — so depois que tudo subiu (aceite #6: falha no meio do
//      upload de tiles nao move o ponteiro). O PUT de objeto S3 e atomico:
//      o leitor ve a versao antiga ou a nova, nunca metade.
//
// Retencao (aceite #5): depois da troca do ponteiro, lista os diretorios de
// versao em `universe/` (ListObjectsV2 com Delimiter), mantem as N mais
// recentes (default 7) e apaga as demais — manifest, tile_index E os tiles da
// versao expirada (`tiles/{version}/`). Falha de delecao NAO falha a
// publicacao (e manutencao, nao correcao), mas e logada — corte nunca e
// silencioso (regra inviolavel #6). latest.json nunca entra na lista (nao e
// um diretorio).
//
// Honestidade (regras #6/#7 e ADR-20260802):
//   * Nebulosa/constelacao com posicao NULL (build fresco: L4 roda antes do
//     L5 preencher devs.pos_*) NAO entra no manifest — NULL nunca vira
//     posicao inventada (decisao documentada nas migrations 012/013). O
//     recorte aparece no meta (`total_nebulas`/`nebulas_included`), nunca
//     silencioso.
//   * Constelacao sem no central (central_dev_id NULL, GU-406) tambem fica de
//     fora — o contrato exige `central_dev_id`, e omitir seria mentira.
//   * Sem cobertura de linguagem medida (language_coverage_history vazia ou
//     coverage_pct NULL) o manifest NAO e publicado: nao ha numero honesto a
//     declarar. Mesma regra para janela de ingestao vazia
//     (commitCoverageFromRuns devolve window_start '' — manifest.ts).
//   * language_coverage_pct e a ULTIMA medicao persistida pelo GU-205 — o
//     manifest declara o que foi medido, nao o que seria.

import { brotliCompressSync, constants as zlibConstants } from 'node:zlib';
import {
  DeleteObjectsCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
  type ObjectIdentifier,
} from '@aws-sdk/client-s3';
import type { Pool } from 'pg';
import {
  GALAXY_COLORS,
  TILE_SCHEMA_VERSION,
  UniverseManifestSchema,
  type UniverseManifest,
} from '@gu/schema';
import { commitCoverageFromRuns } from '../aggregate/coverage.js';
import {
  TILE_CACHE_CONTROL,
  assertValidVersion,
  uploadTiles,
  type TileToUpload,
  type TileUploadResult,
  type TileWriterOptions,
  type TileWriterS3Options,
} from './writer.js';

/** Diretorio raiz dos artefatos de versao no bucket. */
export const UNIVERSE_PREFIX = 'universe/';

/** O ponteiro atomico que o cliente consulta no boot. */
export const LATEST_KEY = `${UNIVERSE_PREFIX}latest.json`;

/** Nome do manifest dentro do diretorio da versao. */
export const MANIFEST_FILE = 'manifest.json';

/** Nome do indice do octree dentro do diretorio da versao. */
export const TILE_INDEX_FILE = 'tile_index.bin';

/** Quantas versoes manter (as demais sao apagadas pela retencao). */
export const RETENTION_DEFAULT = 7;

/** JSON do manifest (aceite #3): mesma politica do tile — path versionado, imutavel. */
const VERSIONED_CACHE_CONTROL = TILE_CACHE_CONTROL;

/** O ponteiro muda a cada publicacao: cache curto, nunca immutable. */
const LATEST_CACHE_CONTROL = 'public, max-age=300';

/** Content-Type dos artefatos JSON (manifest e ponteiro). */
const JSON_CONTENT_TYPE = 'application/json; charset=utf-8';

/** Content-Type do tile_index.bin (binario, como os tiles). */
const INDEX_CONTENT_TYPE = 'application/octet-stream';

/** Brotli do index/manifest/latest — mesmo criterio dos tiles (GU-603). */
const BROTLI_QUALITY = 5;

/**
 * Cor de uma galaxia a partir do id bruto (nome Linguist, 'unknown' ou
 * 'mixed' — GU-402/GU-501). Contrato com entities.ts: a cor e resolvida aqui,
 * nunca na classificacao nem no SQL. `mixed` (zona mista do centro) e
 * linguagens fora das 12 chaves da paleta usam `other` — nao existe cor
 * dedicada, e inventar uma hex fora de GALAXY_COLORS criaria segunda fonte.
 */
export function galaxyColor(id: string): string {
  if (id in GALAXY_COLORS) return GALAXY_COLORS[id as keyof typeof GALAXY_COLORS];
  return GALAXY_COLORS.other;
}

/** Semver do formato do universo: major = TILE_SCHEMA_VERSION (GU-005). */
export const MANIFEST_SCHEMA_VERSION = `${TILE_SCHEMA_VERSION}.0.0`;

/** Erro nomeado: manifest invalido ABORTA o build antes de qualquer upload. */
export class PublishManifestError extends Error {
  override readonly name = 'PublishManifestError';

  constructor(
    readonly issues: readonly string[],
    message: string,
  ) {
    super(message);
  }
}

/** Erro nomeado: faltou dado honesto para montar o manifest (cobertura/ingestao). */
export class PublishDataUnavailableError extends Error {
  override readonly name = 'PublishDataUnavailableError';
}

/** Dados de versao que o chamador (GU-605) ja produziu antes de publicar. */
export interface PublishManifestInput {
  /** Instante do build, ISO-8601 UTC — tambem o diretorio da versao. */
  readonly version: string;
  /** Bounds do universo (mesmo espaco do octree e do bbox dos tiles). */
  readonly bounds: { readonly min: [number, number, number]; readonly max: [number, number, number] };
  /** Parametros do octree publicados no manifest (GU-601). */
  readonly octree: {
    readonly max_depth: number;
    /** `"{depth}/{x}/{y}/{z}"` — validado pelo schema do manifest. */
    readonly root_tile: string;
    readonly tile_capacity: number;
  };
  /** Bytes do `tile_index.bin` ja encodados (encodeOctreeIndex, GU-601). */
  readonly tileIndex: ArrayBuffer;
  /** Tiles encodados (GU-605 itera result.nodes em BFS). Subidos ANTES do manifest. */
  readonly tiles: Iterable<TileToUpload>;
}

export interface PublishOptions {
  readonly pool: Pool;
  readonly s3: TileWriterS3Options;
  /** Versoes a manter apos a publicacao. Default: 7. */
  readonly retention?: number;
  /** Repassados ao upload de tiles (GU-603): retries (default 3), backoff, concorrencia. */
  readonly concurrency?: number;
  readonly retries?: number;
  readonly backoffBaseMs?: number;
  readonly maxBackoffMs?: number;
  readonly brotliQuality?: number;
  readonly log?: (message: string) => void;
}

export interface PublishResult {
  readonly version: string;
  readonly tileUpload: TileUploadResult;
  readonly manifestKey: string;
  readonly latestKey: string;
  /** Galaxias no manifest (todas — nao ha recorte de galaxias). */
  readonly galaxiesIncluded: number;
  /** Nebulosas com posicao (as sem posicao ficam de fora, contadas abaixo). */
  readonly nebulasIncluded: number;
  readonly nebulasSkippedNoPosition: number;
  readonly constellationsIncluded: number;
  readonly constellationsSkippedNoPosition: number;
  readonly constellationsSkippedNoCentral: number;
  /** Versoes mantidas apos a retencao (inclui a publicada). */
  readonly versionsRetained: number;
  /** Diretorios de versao apagados pela retencao. */
  readonly versionsDeleted: readonly string[];
}

// ---------------------------------------------------------------------------
// Leitura do Postgres (fonte do manifest)
// ---------------------------------------------------------------------------

interface GalaxyRow {
  id: string;
  name: string;
  pos_x: number;
  pos_y: number;
  pos_z: number;
  radius: number;
  dev_count: string;
  total_commits: string;
}

interface NebulaRow {
  id: string;
  name: string;
  tags: string[];
  galaxy_id: string;
  pos_x: number | null;
  pos_y: number | null;
  pos_z: number | null;
  radius: number;
  density: number;
}

interface ConstellationRow {
  id: string;
  name: string;
  galaxy_id: string | null;
  pos_x: number | null;
  pos_y: number | null;
  pos_z: number | null;
  member_count: string;
  total_commits: string;
  central_dev_id: string | null;
}

interface CountRow {
  total: string;
}

interface CoverageHistoryRow {
  coverage_pct: number | null;
}

/**
 * Ordem deterministica: id COLLATE "C" (mesma leitura do spatializer, GU-501).
 * Exportada (GU-605): o build-universe resolve o indice u16 das galaxias com a
 * MESMA query/ordem — duplicar o texto criaria segunda fonte de verdade.
 */
export const GALAXIES_SQL =
  `SELECT id, name, pos_x, pos_y, pos_z, radius, dev_count, total_commits ` +
  `FROM galaxies ORDER BY id COLLATE "C"`;

const NEBULAS_SQL =
  `SELECT id, name, tags, galaxy_id, pos_x, pos_y, pos_z, radius, density ` +
  `FROM nebulas ORDER BY id COLLATE "C"`;

const CONSTELLATIONS_SQL =
  `SELECT id, name, galaxy_id, pos_x, pos_y, pos_z, member_count, total_commits, ` +
  `central_dev_id FROM constellations ORDER BY id COLLATE "C"`;

/** ULTIMA medicao de cobertura (GU-205 grava um registro por execucao). */
const LATEST_COVERAGE_SQL =
  `SELECT coverage_pct FROM language_coverage_history ORDER BY id DESC LIMIT 1`;

/** Contagem de uma tabela — uma por meta.total_*. */
const COUNT_SQL = (table: 'devs' | 'repos' | 'orgs' | 'nebulas') =>
  `SELECT count(*) AS total FROM ${table}`;

function toCount(value: string, field: string): number {
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n < 0) {
    throw new PublishDataUnavailableError(`${field} invalida: ${JSON.stringify(value)}`);
  }
  return n;
}

function toVec3(x: number, y: number, z: number, id: string, field: string): [number, number, number] {
  if (![x, y, z].every((v) => Number.isFinite(v))) {
    throw new PublishDataUnavailableError(`${id}: ${field} nao finita (${x}, ${y}, ${z})`);
  }
  return [x, y, z];
}

// ---------------------------------------------------------------------------
// Upload dos artefatos pequenos (index/manifest/latest)
// ---------------------------------------------------------------------------

async function putBytes(
  client: S3Client,
  s3: TileWriterS3Options,
  key: string,
  body: Uint8Array,
  contentType: string,
  cacheControl: string,
  contentEncoding?: 'br',
): Promise<void> {
  await client.send(
    new PutObjectCommand({
      Bucket: s3.bucket,
      Key: key,
      Body: body,
      ContentType: contentType,
      CacheControl: cacheControl,
      ContentEncoding: contentEncoding,
    }),
  );
}

function compressBrotli(buffer: ArrayBuffer | Uint8Array): Uint8Array {
  const source = buffer instanceof ArrayBuffer ? Buffer.from(buffer) : Buffer.from(buffer.buffer, buffer.byteOffset, buffer.byteLength);
  const compressed = brotliCompressSync(source, {
    params: { [zlibConstants.BROTLI_PARAM_QUALITY]: BROTLI_QUALITY },
  });
  const out = new Uint8Array(compressed.byteLength);
  out.set(compressed);
  return out;
}

function encodeUtf8(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

/** Chave do manifest de uma versao. Exportada para o cliente montar URLs. */
export function manifestKey(version: string): string {
  return `${UNIVERSE_PREFIX}${version}/${MANIFEST_FILE}`;
}

/** Chave do tile_index de uma versao. */
export function tileIndexKey(version: string): string {
  return `${UNIVERSE_PREFIX}${version}/${TILE_INDEX_FILE}`;
}

/** Conteudo do ponteiro: so o suficiente para o cliente montar o resto das URLs. */
export interface LatestPointer {
  readonly version: string;
  readonly schema_version: string;
}

// ---------------------------------------------------------------------------
// Retencao
// ---------------------------------------------------------------------------

/** Lista os diretorios `universe/<version>/` (Delimiter '/' — latest.json fica de fora). */
async function listVersionPrefixes(client: S3Client, s3: TileWriterS3Options): Promise<string[]> {
  const prefixes: string[] = [];
  let token: string | undefined;
  for (;;) {
    const response = await client.send(
      new ListObjectsV2Command({
        Bucket: s3.bucket,
        Prefix: UNIVERSE_PREFIX,
        Delimiter: '/',
        ContinuationToken: token,
      }),
    );
    for (const common of response.CommonPrefixes ?? []) {
      const prefix = common.Prefix ?? '';
      // `universe/<version>/` -> `<version>` (strip prefix e o separador final).
      const version = prefix.slice(UNIVERSE_PREFIX.length, -1);
      if (version !== '') prefixes.push(version);
    }
    if (response.IsTruncated !== true || response.NextContinuationToken === undefined) break;
    token = response.NextContinuationToken;
  }
  return prefixes;
}

/** Apaga TODOS os objetos sob um prefixo, em lotes de 1000 (limite do DeleteObjects). */
async function deletePrefix(client: S3Client, s3: TileWriterS3Options, prefix: string): Promise<number> {
  let deleted = 0;
  let token: string | undefined;
  for (;;) {
    const listed = await client.send(
      new ListObjectsV2Command({
        Bucket: s3.bucket,
        Prefix: prefix,
        ContinuationToken: token,
      }),
    );
    const keys = (listed.Contents ?? [])
      .map((entry) => entry.Key)
      .filter((key): key is string => typeof key === 'string');
    if (keys.length > 0) {
      const identifiers: ObjectIdentifier[] = keys.map((key) => ({ Key: key }));
      for (let offset = 0; offset < identifiers.length; offset += 1000) {
        const batch = identifiers.slice(offset, offset + 1000);
        await client.send(new DeleteObjectsCommand({ Bucket: s3.bucket, Delete: { Objects: batch } }));
        deleted += batch.length;
      }
    }
    if (listed.IsTruncated !== true || listed.NextContinuationToken === undefined) break;
    token = listed.NextContinuationToken;
  }
  return deleted;
}

// ---------------------------------------------------------------------------
// Publicacao
// ---------------------------------------------------------------------------

/**
 * Publica uma versao atomica do universo: valida o manifest ANTES de subir
 * qualquer coisa, sobe tiles -> tile_index -> manifest -> ponteiro, e aplica a
 * retencao depois da troca. Nenhuma falha no meio deixa o `latest.json`
 * apontando para uma versao incompleta.
 */
export async function publishVersion(
  input: PublishManifestInput,
  options: PublishOptions,
): Promise<PublishResult> {
  const log = options.log ?? (() => {});
  const retention = options.retention ?? RETENTION_DEFAULT;
  if (!Number.isInteger(retention) || retention < 1) {
    throw new RangeError(`retention deve ser inteiro >= 1, recebido: ${String(retention)}`);
  }
  assertValidVersion(input.version);

  const { manifest, recorte } = await buildManifest(input, options);

  log(`manifest valido: ${manifest.galaxies.length} galaxias, ${manifest.nebulas.length} nebulosas, ` +
    `${manifest.constellations.length} constelacoes, coverage ${manifest.meta.language_coverage_pct}%`);

  const s3ClientConfig = {
    region: options.s3.region ?? 'us-east-1',
    endpoint: options.s3.endpoint,
    forcePathStyle: options.s3.forcePathStyle ?? true,
    maxAttempts: 1,
    credentials:
      options.s3.accessKeyId !== undefined && options.s3.secretAccessKey !== undefined
        ? { accessKeyId: options.s3.accessKeyId, secretAccessKey: options.s3.secretAccessKey }
        : undefined,
  };
  const client = new S3Client(s3ClientConfig);

  try {
    // 1) Tiles primeiro: falha aqui nao toca nem o manifest nem o ponteiro.
    const tileUpload = await uploadTiles(input.version, input.tiles, {
      s3: options.s3,
      concurrency: options.concurrency,
      retries: options.retries,
      backoffBaseMs: options.backoffBaseMs,
      maxBackoffMs: options.maxBackoffMs,
      brotliQuality: options.brotliQuality,
      log,
    } satisfies TileWriterOptions);

    // 2) Indice do octree — o manifest referencia a URL dele.
    const indexKey = tileIndexKey(input.version);
    await putBytes(
      client,
      options.s3,
      indexKey,
      compressBrotli(input.tileIndex),
      INDEX_CONTENT_TYPE,
      VERSIONED_CACHE_CONTROL,
      'br',
    );
    log(`tile_index.bin subiu (${input.tileIndex.byteLength} bytes cru, brotli)`);

    // 3) Manifest da versao — imutavel pelo path versionado.
    const manifestKeyValue = manifestKey(input.version);
    await putBytes(
      client,
      options.s3,
      manifestKeyValue,
      compressBrotli(new TextEncoder().encode(JSON.stringify(manifest))),
      JSON_CONTENT_TYPE,
      VERSIONED_CACHE_CONTROL,
      'br',
    );
    log(`manifest.json subiu (${JSON.stringify(manifest).length} bytes cru, brotli)`);

    // 4) PONTEIRO POR ULTIMO: o PUT de objeto S3 e atomico — quem le agora ve
    //    a versao anterior, quem le depois ve esta. Nunca metade.
    const pointer: LatestPointer = {
      version: input.version,
      schema_version: manifest.schema_version,
    };
    await putBytes(
      client,
      options.s3,
      LATEST_KEY,
      compressBrotli(encodeUtf8(JSON.stringify(pointer))),
      JSON_CONTENT_TYPE,
      LATEST_CACHE_CONTROL,
      'br',
    );
    log(`latest.json aponta para ${input.version}`);

    // 5) Retencao apos a troca: manter N, apagar as demais. Falha aqui e
    //    logada, nunca falha a publicacao (a versao nova ja esta no ar).
    const versions = (await listVersionPrefixes(client, options.s3))
      .sort((a, b) => (a < b ? 1 : a > b ? -1 : 0));
    const expired = versions.slice(retention);
    const versionsDeleted: string[] = [];
    for (const version of expired) {
      if (version === input.version) continue; // nunca apagar a versao publicada
      try {
        const deletedManifest = await deletePrefix(client, options.s3, `${UNIVERSE_PREFIX}${version}/`);
        const deletedTiles = await deletePrefix(client, options.s3, `tiles/${version}/`);
        versionsDeleted.push(version);
        log(`retencao: apagada versao ${version} (${deletedManifest} objetos de universo, ${deletedTiles} tiles)`);
      } catch (error) {
        log(`retencao: FALHA ao apagar versao ${version}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }

    return {
      version: input.version,
      tileUpload,
      manifestKey: manifestKeyValue,
      latestKey: LATEST_KEY,
      galaxiesIncluded: manifest.galaxies.length,
      nebulasIncluded: recorte.nebulasIncluded,
      nebulasSkippedNoPosition: recorte.nebulasSkippedNoPosition,
      constellationsIncluded: recorte.constellationsIncluded,
      constellationsSkippedNoPosition: recorte.constellationsSkippedNoPosition,
      constellationsSkippedNoCentral: recorte.constellationsSkippedNoCentral,
      versionsRetained: versions.length - versionsDeleted.length,
      versionsDeleted,
    };
  } finally {
    client.destroy();
  }
}

/** Recorte honesto computado no buildManifest (regra #6 — numeros, nao silencio). */
export interface ManifestRecorteCounts {
  readonly nebulasIncluded: number;
  readonly nebulasSkippedNoPosition: number;
  readonly constellationsIncluded: number;
  readonly constellationsSkippedNoPosition: number;
  readonly constellationsSkippedNoCentral: number;
}

/**
 * Monta o manifest a partir do Postgres e VALIDA com UniverseManifestSchema.
 * Manifest invalido => PublishManifestError ANTES de qualquer upload (aceite #1).
 */
export async function buildManifest(
  input: PublishManifestInput,
  options: Pick<PublishOptions, 'pool'>,
): Promise<{ manifest: UniverseManifest; recorte: ManifestRecorteCounts }> {
  const { pool } = options;

  const [
    galaxiesResult,
    nebulasResult,
    constellationsResult,
    devsCount,
    reposCount,
    orgsCount,
    nebulasCount,
    coverageResult,
  ] = await Promise.all([
    pool.query<GalaxyRow>(GALAXIES_SQL),
    pool.query<NebulaRow>(NEBULAS_SQL),
    pool.query<ConstellationRow>(CONSTELLATIONS_SQL),
    pool.query<CountRow>(COUNT_SQL('devs')),
    pool.query<CountRow>(COUNT_SQL('repos')),
    pool.query<CountRow>(COUNT_SQL('orgs')),
    pool.query<CountRow>(COUNT_SQL('nebulas')),
    pool.query<CoverageHistoryRow>(LATEST_COVERAGE_SQL),
  ]);

  // Dados que o schema exige mas que so existem honestamente se medidos.
  const coverageRow = coverageResult.rows[0];
  if (coverageRow === undefined || coverageRow.coverage_pct === null) {
    throw new PublishDataUnavailableError(
      'nenhuma cobertura de linguagem medida (language_coverage_history vazia ou coverage_pct NULL) — ' +
        'rode `pnpm pipeline coverage` antes de publicar',
    );
  }
  const commitCoverage = await commitCoverageFromRuns(pool);
  if (commitCoverage.window_start === '') {
    throw new PublishDataUnavailableError(
      'nenhuma ingestao concluida (janela de commit_coverage vazia) — nada a declarar com honestidade',
    );
  }

  const totalDevs = toCount(devsCount.rows[0]?.total ?? '0', 'total_devs');
  const totalRepos = toCount(reposCount.rows[0]?.total ?? '0', 'total_repos');
  const totalOrgs = toCount(orgsCount.rows[0]?.total ?? '0', 'total_orgs');
  const totalNebulas = toCount(nebulasCount.rows[0]?.total ?? '0', 'total_nebulas');

  const galaxies = galaxiesResult.rows.map((row) => ({
    id: row.id,
    name: row.name,
    color: galaxyColor(row.id),
    position: toVec3(row.pos_x, row.pos_y, row.pos_z, row.id, 'posicao'),
    radius: row.radius,
    stats: {
      dev_count: toCount(row.dev_count, `dev_count de ${row.id}`),
      total_commits: toCount(row.total_commits, `total_commits de ${row.id}`),
    },
  }));

  // Recorte honesto (regra #6): posicao NULL nunca vira posicao inventada.
  // A contagem do recorte viaja no meta (total_nebulas vs nebulas_included).
  const nebulas = [];
  let nebulasSkippedNoPosition = 0;
  for (const row of nebulasResult.rows) {
    if (row.pos_x === null || row.pos_y === null || row.pos_z === null) {
      nebulasSkippedNoPosition += 1;
      continue;
    }
    nebulas.push({
      id: row.id,
      name: row.name,
      tags: row.tags,
      galaxy_id: row.galaxy_id,
      position: toVec3(row.pos_x, row.pos_y, row.pos_z, row.id, 'posicao'),
      radius: row.radius,
      density: row.density,
    });
  }

  const constellations = [];
  let constellationsSkippedNoPosition = 0;
  let constellationsSkippedNoCentral = 0;
  for (const row of constellationsResult.rows) {
    if (row.pos_x === null || row.pos_y === null || row.pos_z === null) {
      constellationsSkippedNoPosition += 1;
      continue;
    }
    if (row.central_dev_id === null) {
      constellationsSkippedNoCentral += 1;
      continue;
    }
    constellations.push({
      id: row.id,
      name: row.name,
      ...(row.galaxy_id !== null ? { galaxy_id: row.galaxy_id } : {}),
      position: toVec3(row.pos_x, row.pos_y, row.pos_z, row.id, 'posicao'),
      member_count: toCount(row.member_count, `member_count de ${row.id}`),
      total_commits: toCount(row.total_commits, `total_commits de ${row.id}`),
      central_dev_id: toCount(row.central_dev_id, `central_dev_id de ${row.id}`),
    });
  }

  const manifest: UniverseManifest = {
    version: input.version,
    schema_version: MANIFEST_SCHEMA_VERSION,
    bounds: input.bounds,
    meta: {
      total_devs: totalDevs,
      total_repos: totalRepos,
      total_orgs: totalOrgs,
      total_nebulas: totalNebulas,
      constellations_included: constellations.length,
      nebulas_included: nebulas.length,
      language_coverage_pct: coverageRow.coverage_pct,
      commit_coverage: commitCoverage,
    },
    galaxies,
    nebulas,
    constellations,
    octree: input.octree,
    tile_index_url: `${UNIVERSE_PREFIX}${input.version}/${TILE_INDEX_FILE}`,
  };

  const parsed = UniverseManifestSchema.safeParse(manifest);
  if (!parsed.success) {
    const issues = parsed.error.issues.map(
      (issue) => `${issue.path.join('.') || '(raiz)'}: ${issue.message}`,
    );
    throw new PublishManifestError(
      issues,
      `manifest invalido (${issues.length} problema(s)) — build abortado antes de qualquer upload`,
    );
  }

  return {
    manifest: parsed.data,
    recorte: {
      nebulasIncluded: nebulas.length,
      nebulasSkippedNoPosition,
      constellationsIncluded: constellations.length,
      constellationsSkippedNoPosition,
      constellationsSkippedNoCentral,
    },
  };
}