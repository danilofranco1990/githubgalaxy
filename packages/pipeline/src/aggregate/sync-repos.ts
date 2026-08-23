// Sync de repos (ClickHouse -> Postgres) — GU-304 (L3): planetas (SDD Secao 2)
// a partir de mv_repo_stars (stars/forks), com nome, linguagem (cache
// repo_languages) e owner_dev_id resolvido, e parametros de orbita
// deterministicos (SDD Secao 14).
//
// DECISOES CENTRAIS:
//
//  1. FONTE: mv_repo_stars (GU-106) — TODO repo que ja recebeu Watch/ForkEvent
//     desde 2011-02-12 (~50M). Leitura por keyset cursor na PK (repo_id),
//     mesma mecanica do sync de devs (GU-303): pagina bounded de 50k, nada
//     acumula 50M linhas em memoria.
//
//  2. NOME via mv_repo_commits_monthly (GU-201): argMaxMerge(repo_name_state)
//     por repo — o mesmo padrao do login de devs (repos renomeiam; sempre
//     chavear por repo_id). Repos SEM PushEvent (starrados, nunca commitados)
//     nao tem linha la: o nome cai no cache repo_languages como fallback.
//     Repos sem nome de nenhuma fonte viram repos_sync_unresolved
//     ('sem_nome') — repos.name e NOT NULL, nada de nome inventado.
//
//  3. OWNER pelo LOGIN do prefixo do full_name "owner/repo" (o GH Archive nao
//     carrega coluna de owner; o prefixo E o login do dono): lookup por pagina
//     em devs.login_uidx. Orgs sao 'usuarios' no modelo do GitHub — o sync de
//     orgs (sync-orgs.ts) roda ANTES deste e garante que o owner de repos de
//     organizacao existe em devs (migration 004). Owner ausente nao e
//     adivinhado: vira repos_sync_unresolved ('owner_ausente') com auditoria —
//     repos.owner_dev_id e NOT NULL, nunca preenchido com chute.
//
//  4. PARAMETROS DE ORBITA DETERMINISTICOS (aceite #2/#3): pura funcao de
//     repo_id (identidade estavel) via FNV-1a de 64 bits sobre o decimal do
//     id — o MESMO repo_id gera a MESMA orbita entre builds. Nunca derivar de
//     stars/forks (metricas mudam a cada snapshot: os planetas saltariam):
//       * eccentricity = 0.05 + hash_alto * 0.15 — SDD Secao 14 literal, com o
//         hash no lugar do random() (0.05..0.20);
//       * radius = 10 + hash_baixo * 40 (10..50 UA, deterministico);
//       * speed = 1.5 / sqrt(radius) — Kepler simplificada do SDD Secao 14
//         ("velocidade inversamente proporcional ao raio"): com radius 25,
//         speed 0.3 — o exemplo do proprio SDD.
//
//  5. ESCRITA EM DUAS FASES SOBRE STAGE PERSISTENTE (mesmas decisoes do
//     GU-303): paginas acumulam em repos_sync_stage chaveado por scan_id; o
//     upsert em repos so roda no commit do scan COMPLETO (pagina vazia = fim
//     da fonte). Crash entre paginas retoma do cursor no MESMO scan
//     (sync_cursors stage 'sync-repos') — a fatia ja lida nao se perde e repos
//     nunca fica meio-atualizada (upsert por pagina deixaria metade dos
//     planetas novos e metade defasado apos um crash, permanentemente).
//     Orfaos de scans abortados sao purgados no commit de scans seguintes.
//     Concorrencia single-writer (pipeline roda local, um processo por vez).
//
//  6. NAO HA MARK: a fonte e cumulativa — repo nao some de mv_repo_stars
//     (Watch/ForkEvents nao decrescem; nota honesta do GU-106). marcados fica
//     0 no pipeline_runs; repos deletados no GitHub permanecem como planetas
//     (o universo e um historico, coerente com o ADR-escala-github-completo).
//
//  7. VALIDACAO DE DOMINIO NA FRONTEIRA (padrao GU-303): stars/forks sao
//     inteiros >= 0 dentro de INT32; valor corrompido LANCA com o repo_id —
//     nunca planeta gigante inventado em silencio.
//
//  8. CONTAGENS EM pipeline_runs (stage 'sync-repos', target 'repos'):
//     lidos/inseridos/atualizados como no GU-303, unresolved = repos sem
//     owner/nome resolvidos, marcados/sem_login = 0 (nao se aplicam).

import { randomUUID } from 'node:crypto';
import type { ClickHouseClient } from '@clickhouse/client';
import type { PoolClient } from 'pg';
import { MV_REPO_COMMITS_MONTHLY, MV_REPO_STARS } from './mv.js';
import { getLastRunStatus, getSyncCursor, setSyncCursor } from './sync-devs.js';

/** Stage + target do run em pipeline_runs (padrao GU-303). */
export const SYNC_REPOS_STAGE = 'sync-repos';
export const SYNC_REPOS_TARGET = 'repos';

/** Tamanho da pagina de leitura (memoria por pagina fica bounded). */
export const SYNC_REPOS_PAGE_SIZE = 50_000;

/** Nomes das tabelas do stage persistente (migration 007). */
export const REPOS_STAGE_TABLE = 'repos_sync_stage';
export const REPOS_UNRESOLVED_TABLE = 'repos_sync_unresolved';

/** Linha raw do ClickHouse (JSONEachRow: UInt64/32 serializam como string). */
export interface RepoStarsRowRaw {
  repo_id: string | number;
  stars: string | number;
  forks: string | number;
}

/** Linha normalizada pronta para a tabela do stage do Postgres. */
export interface RepoSyncRow {
  repo_id: number;
  name: string;
  owner_dev_id: number;
  language: string | null;
  stars: number;
  forks: number;
  orbit_radius: number;
  orbit_speed: number;
  orbit_eccentricity: number;
}

/** Linha sem resolucao (owner/nome) — auditada, nunca descartada em silencio. */
export interface RepoUnresolvedRow {
  repo_id: number;
  name: string;
  reason: 'owner_ausente' | 'sem_nome';
}

/** Contagens do run (persistidas em pipeline_runs). */
export interface SyncReposResult {
  lidos: number;
  inseridos: number;
  atualizados: number;
  marcados: number;
  semLogin: number;
  unresolved: number;
  /** ultimo repo_id processado (retomada futura). */
  lastCursor: number;
  /** cursor no inicio do run (0 = scan completo do zero). */
  resumedFrom: number;
  elapsedMs: number;
}

export interface SyncReposOptions {
  clickhouse: ClickHouseClient;
  pool: {
    connect(): Promise<PoolClient>;
  };
  pageSize?: number;
  log?: (message: string) => void;
}

// ---------------------------------------------------------------------------
// Orbita deterministica (aceites #2/#3 — SDD Secao 14)
// ---------------------------------------------------------------------------

/** FNV-1a de 64 bits sobre o decimal do repo_id: estavel entre builds. */
export function fnv1a64(input: string): bigint {
  const OFFSET = 0xcbf29ce484222325n;
  const PRIME = 0x100000001b3n;
  const MASK = 0xffffffffffffffffn;
  let hash = OFFSET;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= BigInt(input.charCodeAt(i));
    hash = (hash * PRIME) & MASK;
  }
  return hash;
}

/** Dois decimais em [0,1) derivados do hash (metade alta e metade baixa). */
export interface OrbitHashFractions {
  low: number;
  high: number;
}

export function orbitHashFractions(repoId: number): OrbitHashFractions {
  const hash = fnv1a64(String(repoId));
  const low = Number(hash & 0xffffffffn) / 0x1_0000_0000;
  const high = Number((hash >> 32n) & 0xffffffffn) / 0x1_0000_0000;
  return { low, high };
}

/**
 * Parametros de orbita do planeta — pura funcao de repo_id (decisao 4):
 * mesmo id, mesma orbita, entre builds e entre repos torcidas.
 */
export function orbitParams(repoId: number): {
  orbitRadius: number;
  orbitSpeed: number;
  orbitEccentricity: number;
} {
  const { low, high } = orbitHashFractions(repoId);
  const orbitRadius = 10 + low * 40;
  const orbitSpeed = 1.5 / Math.sqrt(orbitRadius);
  const orbitEccentricity = 0.05 + high * 0.15;
  return { orbitRadius, orbitSpeed, orbitEccentricity };
}

// ---------------------------------------------------------------------------
// Pure: normalizacao e validacao (fronteira do agregador — padrao GU-303)
// ---------------------------------------------------------------------------

function toNonNegativeInteger(value: string | number, field: string): number {
  const number = typeof value === 'string' ? Number(value) : value;
  if (!Number.isInteger(number) || number < 0) {
    throw new TypeError(
      `valor corrompido em ${field}: ${JSON.stringify(value)} ` +
        `(esperado inteiro >= 0) — build abortado, nunca metrica inventada`,
    );
  }
  return number;
}

/**
 * Valida e normaliza uma linha de mv_repo_stars. stars/forks sao contagens de
 * eventos: inteiro >= 0 no dominio INT32 da tabela repos (migration 004).
 */
export function normalizeRepoRow(
  raw: RepoStarsRowRaw,
  name: string | null,
  ownerDevId: number | null,
  language: string | null,
): RepoSyncRow | RepoUnresolvedRow {
  const repoId = toNonNegativeInteger(raw.repo_id, 'repo_id');
  if (!Number.isInteger(repoId) || repoId < 1 || repoId > 4_294_967_295) {
    throw new TypeError(
      `valor corrompido em repo_id: ${JSON.stringify(raw.repo_id)} ` +
        `(esperado u32 em 1..4294967295) — build abortado, nunca repo inventado`,
    );
  }
  const stars = toNonNegativeInteger(raw.stars, `stars do repo ${repoId}`);
  const forks = toNonNegativeInteger(raw.forks, `forks do repo ${repoId}`);
  if (stars > 2_147_483_647 || forks > 2_147_483_647) {
    throw new TypeError(
      `valor fora do dominio INT32 de repos em repo ${repoId}: ` +
        `stars=${JSON.stringify(raw.stars)} forks=${JSON.stringify(raw.forks)} ` +
        `— build abortado, nunca planeta de tamanho inventado`,
    );
  }
  if (name === null || name.length === 0) {
    return { repo_id: repoId, name: '', reason: 'sem_nome' };
  }
  if (ownerDevId === null || !Number.isInteger(ownerDevId) || ownerDevId < 1) {
    return { repo_id: repoId, name, reason: 'owner_ausente' };
  }
  const orbit = orbitParams(repoId);
  return {
    repo_id: repoId,
    name,
    owner_dev_id: ownerDevId,
    language,
    stars,
    forks,
    orbit_radius: orbit.orbitRadius,
    orbit_speed: orbit.orbitSpeed,
    orbit_eccentricity: orbit.orbitEccentricity,
  };
}

/** Primeiro segmento do full_name: o login do dono (sem '/' retorna o todo). */
export function firstPathSegment(name: string): string {
  const slash = name.indexOf('/');
  return slash === -1 ? name : name.slice(0, slash);
}
// ---------------------------------------------------------------------------
// SQL (constantes testaveis)
// ---------------------------------------------------------------------------

/** Pagina do keyset over mv_repo_stars — filtro na chave primaria. */
export const REPOS_PAGE_SQL =
  `SELECT repo_id, stars, forks ` +
  `FROM ${MV_REPO_STARS} ` +
  `WHERE repo_id > {cursor:UInt32} ` +
  `ORDER BY repo_id ` +
  `LIMIT {pageSize:UInt32}`;

/** Nome corrente dos repos da pagina (argMaxMerge == maior created_at). */
export const REPO_NAMES_SQL =
  `SELECT repo_id, argMaxMerge(repo_name_state) AS name ` +
  `FROM ${MV_REPO_COMMITS_MONTHLY} ` +
  `WHERE repo_id IN ({ids:Array(UInt32)}) ` +
  `GROUP BY repo_id`;

/** Linguagem do cache permanente (cache por repo_id, FK 1:1 com o star). */
export const LANGUAGES_SQL =
  `SELECT repo_id, language FROM repo_languages WHERE repo_id = ANY($1::bigint[])`;

/** Owner dos repos da pagina, pelo login (prefixo do full_name) — devs.login_uidx. */
export const OWNERS_SQL =
  `SELECT dev_id, login FROM devs WHERE login = ANY($1::text[])`;

/** Pagina -> stage persistente. ON CONFLICT DO NOTHING: pagina relida apos
 *  crash entre paginas e idempotente (unnest impede ON CONFLICT via VALUES;
 *  os arrays sao zipados por indice — tamanhos iguais por pagina). */
export const INSERT_REPOS_STAGE_SQL = `
INSERT INTO ${REPOS_STAGE_TABLE}
  (scan_id, repo_id, name, owner_dev_id, language, stars, forks,
   orbit_radius, orbit_speed, orbit_eccentricity)
SELECT $1, unnest($2::bigint[]), unnest($3::text[]), unnest($4::bigint[]),
       unnest($5::text[]), unnest($6::int[]), unnest($7::int[]),
       unnest($8::real[]), unnest($9::real[]), unnest($10::real[])
ON CONFLICT (scan_id, repo_id) DO NOTHING`;

/** Sem resolucao do scan (para a auditoria nunca os perder de vista). */
export const INSERT_REPOS_UNRESOLVED_SQL = `
INSERT INTO ${REPOS_UNRESOLVED_TABLE} (scan_id, repo_id, name, reason)
SELECT $1, unnest($2::bigint[]), unnest($3::text[]), unnest($4::text[])
ON CONFLICT (scan_id, repo_id) DO NOTHING`;

/** Upsert final do scan completo (uma fase atomica — decisao 5). */
export const UPSERT_REPOS_SQL = `
INSERT INTO repos
  (repo_id, name, owner_dev_id, language, stars, forks,
   orbit_radius, orbit_speed, orbit_eccentricity)
SELECT repo_id, name, owner_dev_id, language, stars, forks,
       orbit_radius, orbit_speed, orbit_eccentricity
FROM ${REPOS_STAGE_TABLE}
WHERE scan_id = $1
ON CONFLICT (repo_id) DO UPDATE SET
  name = EXCLUDED.name,
  owner_dev_id = EXCLUDED.owner_dev_id,
  language = EXCLUDED.language,
  stars = EXCLUDED.stars,
  forks = EXCLUDED.forks,
  orbit_radius = EXCLUDED.orbit_radius,
  orbit_speed = EXCLUDED.orbit_speed,
  orbit_eccentricity = EXCLUDED.orbit_eccentricity`;

/** Pre-contagem de inseridos: linhas do scan sem repo correspondente ainda. */
export const COUNT_REPOS_INSERIDOS_SQL = `
SELECT count(*)::text AS n
FROM ${REPOS_STAGE_TABLE} s
LEFT JOIN repos r ON r.repo_id = s.repo_id
WHERE s.scan_id = $1 AND r.repo_id IS NULL`;

// ---------------------------------------------------------------------------
// Fluxo principal
// ---------------------------------------------------------------------------

export async function syncRepos(options: SyncReposOptions): Promise<SyncReposResult> {
  const pageSize = options.pageSize ?? SYNC_REPOS_PAGE_SIZE;
  if (!Number.isInteger(pageSize) || pageSize < 1) {
    throw new RangeError(`pageSize invalido: ${pageSize}`);
  }
  const log = options.log ?? (() => {});
  const startedAt = Date.now();
  const runStartedAt = new Date();

  const client = await options.pool.connect();
  try {
    const cursorRow = await getSyncCursor(client, SYNC_REPOS_STAGE);
    const lastRunStatus = await getLastRunStatus(client, SYNC_REPOS_STAGE, SYNC_REPOS_TARGET);

    // Ciclo do scan (padrao GU-303): run anterior concluido => scan novo do
    // zero (dados do dia mudaram); interrompido => retoma o scan aberto do
    // cursor (a fatia lida fica no stage persistente, nunca se perde).
    let scanId: string;
    let resumedFrom: number;
    if (lastRunStatus === 'done' || cursorRow === null) {
      scanId = randomUUID();
      resumedFrom = 0;
      log(
        `scan novo ${scanId} (${lastRunStatus === 'done' ? 'run anterior concluido' : 'primeiro run'})`,
      );
    } else {
      scanId = cursorRow.scanId;
      resumedFrom = cursorRow.cursorValue;
      log(`retomando scan ${scanId} do cursor ${resumedFrom} (run anterior interrompido)`);
    }

    await client.query(
      `INSERT INTO pipeline_runs (stage, target, status, rows, started_at)
       VALUES ($1, $2, 'running', 0, $3)
       ON CONFLICT (stage, target) DO UPDATE SET
         status = 'running', rows = 0, error = NULL, finished_at = NULL,
         started_at = EXCLUDED.started_at`,
      [SYNC_REPOS_STAGE, SYNC_REPOS_TARGET, runStartedAt],
    );

    let lastCursor = resumedFrom;
    let lidos = 0;
    let unresolved = 0;

    for (;;) {
      const pageResult = await options.clickhouse.query({
        query: REPOS_PAGE_SQL,
        query_params: { cursor: lastCursor, pageSize },
        format: 'JSONEachRow',
      });
      const rows = await pageResult.json<RepoStarsRowRaw>();
      if (rows.length === 0) {
        break;
      }

      const ids = rows.map((row) => Number(row.repo_id));
      const namesResult = await options.clickhouse.query({
        query: REPO_NAMES_SQL,
        query_params: { ids },
        format: 'JSONEachRow',
      });
      const namesById = new Map<number, string>();
      for (const row of await namesResult.json<{ repo_id: string | number; name?: string }>()) {
        const name = row.name;
        if (typeof name === 'string' && name.length > 0) {
          namesById.set(Number(row.repo_id), name);
        }
      }

      const languagesResult = await client.query<{ repo_id: string; language: string | null }>(
        LANGUAGES_SQL,
        [ids],
      );
      const languageById = new Map<number, string | null>();
      for (const row of languagesResult.rows) {
        languageById.set(Number(row.repo_id), row.language);
      }

      const ownersResult = await client.query<{ dev_id: string; login: string }>(OWNERS_SQL, [
        rows.map((row) => firstPathSegment(namesById.get(Number(row.repo_id)) ?? '')),
      ]);
      const devIdByLogin = new Map<string, number>();
      for (const row of ownersResult.rows) {
        devIdByLogin.set(row.login, Number(row.dev_id));
      }

      let pageLidos = 0;
      let pageMaxId = lastCursor;
      const stageRows: RepoSyncRow[] = [];
      const unresolvedRows: RepoUnresolvedRow[] = [];
      for (const raw of rows) {
        const repoId = Number(raw.repo_id);
        pageLidos += 1;
        pageMaxId = Math.max(pageMaxId, repoId);
        const name = namesById.get(repoId) ?? null;
        const ownerLogin = name === null ? null : firstPathSegment(name);
        const ownerDevId =
          ownerLogin === null ? null : (devIdByLogin.get(ownerLogin) ?? null);
        const normalized = normalizeRepoRow(raw, name, ownerDevId, languageById.get(repoId) ?? null);
        if ('reason' in normalized) {
          unresolved += 1;
          unresolvedRows.push(normalized);
          log(
            `repo ${repoId} sem resolucao (${normalized.reason}) — linha nao sincronizada, ` +
              `contada em unresolved (nunca owner ou nome inventado)`,
          );
          continue;
        }
        stageRows.push(normalized);
      }

      if (stageRows.length > 0) {
        await insertPageRows(client, scanId, stageRows);
      }
      if (unresolvedRows.length > 0) {
        await client.query(INSERT_REPOS_UNRESOLVED_SQL, [
          scanId,
          unresolvedRows.map((row) => row.repo_id),
          unresolvedRows.map((row) => row.name),
          unresolvedRows.map((row) => row.reason),
        ]);
      }

      lidos += pageLidos;
      lastCursor = pageMaxId;
      await setSyncCursor(client, SYNC_REPOS_STAGE, lastCursor, scanId);
      log(`pagina completa: ${pageLidos} lidos (${lidos} acumulados), cursor ${lastCursor}`);
    }

    const result = await commitReposUpsert(client, log, {
      scanId,
      resumedFrom,
      lastCursor,
      lidos,
      unresolved,
      runStartedAt,
    });
    return { ...result, elapsedMs: Date.now() - startedAt };
  } finally {
    client.release();
  }
}

/** Pagina -> stage persistente (INSERT zipped via unnest, idempotente). */
async function insertPageRows(
  client: PoolClient,
  scanId: string,
  rows: RepoSyncRow[],
): Promise<void> {
  await client.query(INSERT_REPOS_STAGE_SQL, [
    scanId,
    rows.map((row) => row.repo_id),
    rows.map((row) => row.name),
    rows.map((row) => row.owner_dev_id),
    rows.map((row) => row.language),
    rows.map((row) => row.stars),
    rows.map((row) => row.forks),
    rows.map((row) => row.orbit_radius),
    rows.map((row) => row.orbit_speed),
    rows.map((row) => row.orbit_eccentricity),
  ]);
}

interface CommitReposInput {
  scanId: string;
  resumedFrom: number;
  lastCursor: number;
  lidos: number;
  unresolved: number;
  runStartedAt: Date;
}

async function commitReposUpsert(
  client: PoolClient,
  log: (message: string) => void,
  input: CommitReposInput,
): Promise<Omit<SyncReposResult, 'elapsedMs'>> {
  await client.query('BEGIN');
  try {
    // Orfaos de scans abortados: purgados no commit de qualquer scan seguinte
    // (o upsert abaixo e escopado por scan_id, nunca os le).
    await client.query(`DELETE FROM ${REPOS_STAGE_TABLE} WHERE scan_id <> $1`, [input.scanId]);
    await client.query(`DELETE FROM ${REPOS_UNRESOLVED_TABLE} WHERE scan_id <> $1`, [
      input.scanId,
    ]);

    // Pre-contagem ANTES do upsert: distingue inserido de atualizado.
    const insertedResult = await client.query<{ n: string }>(COUNT_REPOS_INSERIDOS_SQL, [
      input.scanId,
    ]);
    const inseridos = Number(insertedResult.rows[0]?.n ?? 0);

    await client.query(UPSERT_REPOS_SQL, [input.scanId]);
    const atualizados = Math.max(0, input.lidos - inseridos - input.unresolved);

    await client.query(
      `INSERT INTO pipeline_runs
         (stage, target, status, rows, started_at, finished_at, error,
          lidos, inseridos, atualizados, marcados, sem_login, unresolved)
       VALUES ($1, $2, 'done', $3, $4, now(), NULL, $5, $6, $7, 0, 0, $8)
       ON CONFLICT (stage, target) DO UPDATE SET
         status = 'done',
         rows = EXCLUDED.rows,
         finished_at = now(),
         error = NULL,
         started_at = EXCLUDED.started_at,
         lidos = EXCLUDED.lidos,
         inseridos = EXCLUDED.inseridos,
         atualizados = EXCLUDED.atualizados,
         marcados = 0,
         sem_login = 0,
         unresolved = EXCLUDED.unresolved`,
      [
        SYNC_REPOS_STAGE,
        SYNC_REPOS_TARGET,
        input.lidos,
        input.runStartedAt,
        input.lidos,
        inseridos,
        atualizados,
        input.unresolved,
      ],
    );
    await client.query('COMMIT');
    log(
      `scan ${input.scanId.slice(0, 8)} concluido: ${input.lidos} lidos, ` +
        `${inseridos} inseridos, ${atualizados} atualizados, ` +
        `${input.unresolved} unresolved`,
    );
    return {
      lidos: input.lidos,
      inseridos,
      atualizados,
      marcados: 0,
      semLogin: 0,
      unresolved: input.unresolved,
      lastCursor: input.lastCursor,
      resumedFrom: input.resumedFrom,
    };
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  }
}
