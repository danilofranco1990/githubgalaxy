// Sync mv_dev_totals (ClickHouse) -> devs (Postgres) — GU-303.
//
// O passo L3 que curva a fatia curada do Postgres: le a tabela materializada
// do ClickHouse (mv_dev_totals, GU-107) e faz UPSERT em devs. Escopo desta
// task: so DEVES. Repos, orgs e dev_metrics_monthly sao GU-304.
//
// DECISOES CENTRAIS:
//
//  1. Leitura por keyset cursor, nao por stream do client. mv_dev_totals e
//     MergeTree ORDER BY actor_id; cada pagina e
//     `WHERE actor_id > {cursor} ORDER BY actor_id LIMIT {p}` — o filtro usa a
//     chave primaria e o resultado por pagina e limitado. Nenhuma estrutura
//     acumula 30M linhas em memoria: memoria por pagina (50k por default).
//
//  2. Login vem de mv_dev_commits_monthly, nao de mv_dev_totals (que so tem
//     metricas). A MV irma guarda argMaxState(actor_login, created_at) por
//     (actor_id, month) — GU-105: "guarda actor_login mais recente por
//     actor_id". Uma query por pagina le argMaxMerge(last_login) para os ids
//     da pagina (IN sobre a chave (actor_id, month), barato). Sem isso nao ha
//     login honesto: events_raw nao pode ser varrido por pagina (9B linhas).
//
//  3. Escrita em duas fases sobre um STAGE PERSISTENTE (migration 006), nao
//     uma TEMP table por run: cada pagina faz INSERT ... ON CONFLICT DO
//     NOTHING em devs_sync_stage chaveado por scan_id, e o scan so vira o
//     UNICO INSERT ... SELECT ... ON CONFLICT DO UPDATE em devs quando
//     COMPLETA (proxima pagina vazia = fim da fonte). Alternativa de upsert
//     por pagina foi rejeitada: devs pararia meio-atualizada se o run morresse
//     no meio; com a fase unica, ou o scan inteiro atualiza, ou nada (mesmo
//     principio do EXCHANGE TABLES do refresh, GU-107).
//
//  4. Retomada por cursor + scan id persistidos em sync_cursors. Um scan
//     (uuid) acumula paginas de runs seguidos: TEMP table morreria com a
//     sessao e a fatia lida antes de um crash seria perdida — o run seguinte
//     retomaria do cursor com o stage vazio e os devs da fatia anterior
//     ficariam defasados para sempre (corte silencioso, regra 6). Regra de
//     ciclo: run anterior 'done' => NOVO scan do zero (dados do dia podem ter
//     mudado); status 'running'/'error' => retoma o scan aberto do cursor.
//     Upsert/mark correm so no commit do scan completo; orfaos de scans
//     abortados sao purgados no commit de qualquer scan seguinte. Concorrencia
//     assumida single-writer (o pipeline roda local, um processo por vez).
//
//  5. Devs que sumiram do ClickHouse nao sao deletados (aceite #4): o UPDATE
//     final marca commits_12m = 0 e atualiza updated_at. No commit do scan
//     completo o stage E a fonte inteira, entao "ausente do stage" == "nao
//     existe mais na fonte" — o mark e exato por construcao (paginas de runs
//     interrompidos acumulam no mesmo scan). A leitura honesta de "marcado"
//     sem coluna nova: commits_12m de um dev sem evento em >12 meses E 0 — o
//     UPDATE corrige a fatia para o valor verdadeiro e o registro em
//     pipeline_runs.marcados audita quantos foram tocados. O dev permanece em
//     devs (perfil preservado para o universo).
//
//  6. Validao de dominio na fronteira (follow-ups MEDIO de GU-003 e BAIXO de
//     GU-006): cada metrica do ClickHouse e validada como inteiro >= 0 antes
//     de entrar na fatia. NaN/negativo/float PRA LANCA com o dev_id no erro —
//     valor corrompido aborta o build alto (nunca uma estrela supergiante a
//     mais no silencio). A classificacao (GU-401) confia nesta fronteira.
//
//  7. Dev sem login (criou repo mas nunca deu push: base de mv_dev_totals e
//     pushers UNION DISTINCT criadores) NAO e inventada — contado em
//     sem_login, logado e os dev_ids vão para devs_sync_unresolved do scan
//     para o UPDATE de marcados nao confundi-los com sumidos.
//
//  8. Contagens em pipeline_runs (aceite #5): lidos = linhas lidas do
//     ClickHouse; inseridos = linhas novas em devs; atualizados = lidos -
//     inseridos - sem_login; marcados; sem_login; duracao = finished_at -
//     started_at. Stage 'sync-devs', target 'devs', unico no pipeline_runs.
//
//  9. login nao e chave estavel (usuarios renomeiam; riskNote GU-105): devs
//     NAO usa login como PK em nenhuma query — o ON CONFLICT e sempre por
//     dev_id. UPDATE de login no conflito e correto (a fatia reflete o login
//     corrente), e uma colisao no indice unico de login dentro do lote e a
//     excecao honesta: relanca com erro claro (GitHub nao permite dois
//     logins ativos iguais; a fatia de um dev json do lote anterior).

import { randomUUID } from 'node:crypto';
import type { ClickHouseClient } from '@clickhouse/client';
import type { PoolClient } from 'pg';
import { MV_DEV_COMMITS_MONTHLY } from './mv.js';
import { MV_DEV_TOTALS } from './totals.js';

/** Stage + target do run em pipeline_runs (e chave do cursor). */
export const SYNC_DEVS_STAGE = 'sync-devs';
export const SYNC_DEVS_TARGET = 'devs';

/** Tamanho da pagina de leitura (memoria por pagina fica bounded). */
export const SYNC_DEVS_PAGE_SIZE = 50_000;

/** Nomes das tabelas do stage persistente (migration 006). */
export const STAGE_TABLE = 'devs_sync_stage';
export const UNRESOLVED_TABLE = 'devs_sync_unresolved';

/** Linha raw do ClickHouse (JSONEachRow: UInt64/32 serializam como string). */
export interface DevTotalsRowRaw {
  actor_id: string | number;
  commits_total: string | number;
  commits_12m: string | number;
  repos_count: string | number;
  stars_received: string | number;
}

/** Linha normalizada pronta para a tabela do stage do Postgres. */
export interface DevSyncRow {
  dev_id: number;
  login: string;
  commits_total: number;
  commits_12m: number;
  repos_count: number;
  stars_received: number;
}

/** Contagens do run (persistidas em pipeline_runs, aceite #5). */
export interface SyncDevsResult {
  lidos: number;
  inseridos: number;
  atualizados: number;
  marcados: number;
  semLogin: number;
  /** ultimo actor_id processado (retomada futura). */
  lastCursor: number;
  /** cursor no inicio do run (0 = scan completo do zero). */
  resumedFrom: number;
  elapsedMs: number;
}

export interface SyncDevsOptions {
  clickhouse: ClickHouseClient;
  pool: {
    connect(): Promise<PoolClient>;
  };
  pageSize?: number;
  log?: (message: string) => void;
}

// ---------------------------------------------------------------------------
// Pure: normalizacao e validacao (fronteira do agregador — follow-up GU-003/GU-006)
// ---------------------------------------------------------------------------

/**
 * Valida e normaliza uma linha de mv_dev_totals. As metricas sao contagens de
 * eventos: qualquer valor que nao seja inteiro >= 0 (NaN, negativo, float,
 * string vazia) indica corrupcao — lanca com o dev_id para o build abortar
 * alto, nunca silencia (colorClass(NaN) viraria uma supergigante, GU-003).
 */
export function normalizeDevTotalsRow(raw: DevTotalsRowRaw, login: string): DevSyncRow {
  // dev_id segue o dominio u32 do contrato (devs_dev_id_u32_check: 1..4294967295)
  // — validar aqui e nao deixar o CHECK do banco pegar sem contexto.
  const devId = toNonNegativeInteger(raw.actor_id, 'actor_id');
  if (!Number.isInteger(devId) || devId < 1 || devId > 4_294_967_295) {
    throw new TypeError(
      `valor corrompido em actor_id: ${JSON.stringify(raw.actor_id)} ` +
        `(esperado u32 em 1..4294967295) — build abortado, nunca metrica inventada`,
    );
  }
  const commitsTotal = toNonNegativeInteger(raw.commits_total, `commits_total do dev ${devId}`);
  const commits12m = toNonNegativeInteger(raw.commits_12m, `commits_12m do dev ${devId}`);
  const reposCount = toNonNegativeInteger(raw.repos_count, `repos_count do dev ${devId}`);
  const starsReceived = toNonNegativeInteger(raw.stars_received, `stars_received do dev ${devId}`);
  return {
    dev_id: devId,
    login,
    commits_total: commitsTotal,
    commits_12m: commits12m,
    repos_count: reposCount,
    stars_received: starsReceived,
  };
}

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

// ---------------------------------------------------------------------------
// Cursor persistido (retomada — aceite #6)
// ---------------------------------------------------------------------------

export interface SyncCursorRow {
  stage: string;
  cursorValue: number;
  /** scan em andamento — retomada acumula paginas no MESMO scan (decisao 4). */
  scanId: string;
  updatedAt: Date;
}

export async function getSyncCursor(
  client: PoolClient,
  stage: string,
): Promise<SyncCursorRow | null> {
  const result = await client.query<{
    stage: string;
    cursor_value: string;
    scan_id: string;
    updated_at: Date;
  }>(
    'SELECT stage, cursor_value::text, scan_id::text, updated_at FROM sync_cursors WHERE stage = $1',
    [stage],
  );
  const row = result.rows[0];
  return row === undefined
    ? null
    : {
        stage: row.stage,
        cursorValue: Number(row.cursor_value),
        scanId: row.scan_id,
        updatedAt: row.updated_at,
      };
}

export async function setSyncCursor(
  client: PoolClient,
  stage: string,
  cursorValue: number,
  scanId: string,
): Promise<void> {
  if (!Number.isInteger(cursorValue) || cursorValue < 0) {
    throw new RangeError(`cursor invalido: ${cursorValue}`);
  }
  if (scanId.length === 0) {
    throw new RangeError('scan_id vazio');
  }
  // ON CONFLICT para o mesmo stage (sync de GU-304 reusa a tabela).
  await client.query(
    `INSERT INTO sync_cursors (stage, cursor_value, scan_id, updated_at)
     VALUES ($1, $2, $3, now())
     ON CONFLICT (stage) DO UPDATE SET
       cursor_value = EXCLUDED.cursor_value,
       scan_id = EXCLUDED.scan_id,
       updated_at = now()`,
    [stage, cursorValue, scanId],
  );
}

/** Status do ultimo run do stage: decide scan novo vs retomada (decisao 4). */
export async function getLastRunStatus(
  client: PoolClient,
  stage: string,
  target: string,
): Promise<string | null> {
  const result = await client.query<{ status: string }>(
    'SELECT status FROM pipeline_runs WHERE stage = $1 AND target = $2',
    [stage, target],
  );
  return result.rows[0]?.status ?? null;
}

// ---------------------------------------------------------------------------
// SQL (constantes testaveis)
// ---------------------------------------------------------------------------

/** Pagina do keyset over mv_dev_totals — filtro na chave primaria. */
export const PAGE_SQL =
  `SELECT actor_id, commits_total, commits_12m, repos_count, stars_received ` +
  `FROM ${MV_DEV_TOTALS} ` +
  `WHERE actor_id > {cursor:UInt32} ` +
  `ORDER BY actor_id ` +
  `LIMIT {pageSize:UInt32}`;

/** Login corrente dos ids da pagina (argMaxMerge == maior created_at). */
export const LOGINS_SQL =
  `SELECT actor_id, argMaxMerge(last_login) AS login ` +
  `FROM ${MV_DEV_COMMITS_MONTHLY} ` +
  `WHERE actor_id IN ({ids:Array(UInt32)}) ` +
  `GROUP BY actor_id`;

/** Pagina -> stage persistente. ON CONFLICT DO NOTHING: uma pagina relida
 *  apos crash entre paginas e idempotente (unnest impede ON CONFLICT via
 *  VALUES; os arrays sao zipados por indice — tamanhos iguais por pagina). */
export const INSERT_STAGE_SQL = `
INSERT INTO ${STAGE_TABLE}
  (scan_id, dev_id, login, commits_total, commits_12m, repos_count, stars_received)
SELECT $1, unnest($2::bigint[]), unnest($3::text[]), unnest($4::bigint[]),
       unnest($5::bigint[]), unnest($6::bigint[]), unnest($7::bigint[])
ON CONFLICT (scan_id, dev_id) DO NOTHING`;

/** Sem-login do scan (para o mark nao confundi-los com sumidos). */
export const INSERT_UNRESOLVED_SQL = `
INSERT INTO ${UNRESOLVED_TABLE} (scan_id, dev_id)
SELECT $1, unnest($2::bigint[])
ON CONFLICT (scan_id, dev_id) DO NOTHING`;

/** Upsert final do scan completo (uma fase atomica — decisao 3 do header). */
export const UPSERT_SQL = `
INSERT INTO devs
  (dev_id, login, commits_total, commits_12m, repos_count, stars_received, updated_at)
SELECT dev_id, login, commits_total, commits_12m, repos_count, stars_received, now()
FROM ${STAGE_TABLE}
WHERE scan_id = $1
ON CONFLICT (dev_id) DO UPDATE SET
  login = EXCLUDED.login,
  commits_total = EXCLUDED.commits_total,
  commits_12m = EXCLUDED.commits_12m,
  repos_count = EXCLUDED.repos_count,
  stars_received = EXCLUDED.stars_received,
  updated_at = now()`;

/** Pre-contagem de inseridos: linhas do scan sem dev correspondente ainda. */
export const COUNT_INSERIDOS_SQL = `
SELECT count(*)::text AS n
FROM ${STAGE_TABLE} s
LEFT JOIN devs d ON d.dev_id = s.dev_id
WHERE s.scan_id = $1 AND d.dev_id IS NULL`;

/** Marca sumidos: em devs, ausentes do scan E da lista de sem-login do scan. */
export const MARK_MISSING_SQL = `
UPDATE devs d
SET commits_12m = 0, updated_at = now()
WHERE NOT EXISTS (SELECT 1 FROM ${STAGE_TABLE} s
                  WHERE s.scan_id = $1 AND s.dev_id = d.dev_id)
  AND NOT EXISTS (SELECT 1 FROM ${UNRESOLVED_TABLE} u
                  WHERE u.scan_id = $1 AND u.dev_id = d.dev_id)`;

// ---------------------------------------------------------------------------
// Fluxo principal
// ---------------------------------------------------------------------------

export async function syncDevs(options: SyncDevsOptions): Promise<SyncDevsResult> {
  const pageSize = options.pageSize ?? SYNC_DEVS_PAGE_SIZE;
  if (!Number.isInteger(pageSize) || pageSize < 1) {
    throw new RangeError(`pageSize invalido: ${pageSize}`);
  }
  const log = options.log ?? (() => {});
  const startedAt = Date.now();
  const runStartedAt = new Date();

  const client = await options.pool.connect();
  try {
    const cursorRow = await getSyncCursor(client, SYNC_DEVS_STAGE);
    const lastRunStatus = await getLastRunStatus(client, SYNC_DEVS_STAGE, SYNC_DEVS_TARGET);

    // Ciclo do scan (decisao 4): run anterior concluido => scan novo do zero
    // (dados do dia mudaram); interrompido => retoma o scan aberto do cursor.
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
         -- sync e diario no MESMO (stage, target): started_at precisa ser o
         -- deste run (duracao honesta = finished_at - started_at), diferente
         -- do checkpoint por hora do ingest que preserva o primeiro run.
         started_at = EXCLUDED.started_at`,
      [SYNC_DEVS_STAGE, SYNC_DEVS_TARGET, runStartedAt],
    );

    let lastCursor = resumedFrom;
    let lidos = 0;
    let semLogin = 0;

    for (;;) {
      const pageResult = await options.clickhouse.query({
        query: PAGE_SQL,
        query_params: { cursor: lastCursor, pageSize },
        format: 'JSONEachRow',
      });
      const rows = await pageResult.json<DevTotalsRowRaw>();
      // Pagina vazia = fim da fonte de dados: o scan esta completo (paginas
      // de runs interrompidos ja acumulam no stage persistente).
      if (rows.length === 0) {
        break;
      }

      // Login da pagina: uma leitura sobre a chave (actor_id, month) da MV irma.
      // JSONEachRow de AggregateFunction argMaxMerge devolve a string ja fundida.
      const ids = rows.map((row) => Number(row.actor_id));
      const loginsResult = await options.clickhouse.query({
        query: LOGINS_SQL,
        query_params: { ids },
        format: 'JSONEachRow',
      });
      const loginRows = await loginsResult.json<{ actor_id: string | number; login?: string }>();
      const loginById = new Map<number, string>();
      for (const row of loginRows) {
        const login = row.login;
        if (typeof login === 'string' && login.length > 0) {
          loginById.set(Number(row.actor_id), login);
        }
      }

      let pageLidos = 0;
      let pageMaxId = lastCursor;
      const stageRows: DevSyncRow[] = [];
      const unresolvedIds: number[] = [];
      for (const raw of rows) {
        const devId = Number(raw.actor_id);
        pageLidos += 1;
        pageMaxId = Math.max(pageMaxId, devId);
        const login = loginById.get(devId);
        if (login === undefined) {
          semLogin += 1;
          unresolvedIds.push(devId);
          log(
            `dev ${devId} sem login (criador sem push) — linha nao sincronizada, ` +
              `contada em sem_login (nunca login inventado)`,
          );
          continue;
        }
        stageRows.push(normalizeDevTotalsRow(raw, login));
      }

      if (stageRows.length > 0) {
        await insertPageRows(client, scanId, stageRows);
      }
      if (unresolvedIds.length > 0) {
        await client.query(INSERT_UNRESOLVED_SQL, [scanId, unresolvedIds]);
      }

      lidos += pageLidos;
      // Cursor avanca para o MAX da pagina inteira (sem-login incluidas):
      // so o dev sem login na pagina nunca avançaria o cursor (loop infinito).
      lastCursor = pageMaxId;

      // Persistencia do cursor por pagina: interromper entre paginas retoma
      // daqui, acumulando no MESMO scan (decisao 4).
      await setSyncCursor(client, SYNC_DEVS_STAGE, lastCursor, scanId);
      log(
        `pagina completa: ${pageLidos} lidos (${lidos} acumulados), cursor ${lastCursor}`,
      );
    }

    const result = await commitUpsert(client, log, {
      scanId,
      resumedFrom,
      lastCursor,
      lidos,
      semLogin,
      runStartedAt,
    });
    return { ...result, elapsedMs: Date.now() - startedAt };
  } finally {
    client.release();
  }
}

interface CommitInput {
  scanId: string;
  resumedFrom: number;
  lastCursor: number;
  lidos: number;
  semLogin: number;
  runStartedAt: Date;
}

async function commitUpsert(
  client: PoolClient,
  log: (message: string) => void,
  input: CommitInput,
): Promise<Omit<SyncDevsResult, 'elapsedMs'>> {
  await client.query('BEGIN');
  try {
    // Orfaos de scans abortados: purgados no commit de qualquer scan seguinte
    // (o upsert/mark abaixo sao escopados por scan_id, nunca os leem).
    await client.query(
      `DELETE FROM ${STAGE_TABLE} WHERE scan_id <> $1`,
      [input.scanId],
    );
    await client.query(
      `DELETE FROM ${UNRESOLVED_TABLE} WHERE scan_id <> $1`,
      [input.scanId],
    );

    // Pre-contagem ANTES do upsert: distingue inserido de atualizado.
    const insertedResult = await client.query<{ n: string }>(COUNT_INSERIDOS_SQL, [
      input.scanId,
    ]);
    const inseridos = Number(insertedResult.rows[0]?.n ?? 0);

    await client.query(UPSERT_SQL, [input.scanId]);
    const markedResult = await client.query(MARK_MISSING_SQL, [input.scanId]);
    const marcados = markedResult.rowCount ?? 0;

    const atualizados = Math.max(0, input.lidos - inseridos - input.semLogin);

    await client.query(
      `INSERT INTO pipeline_runs
         (stage, target, status, rows, started_at, finished_at, error,
          lidos, inseridos, atualizados, marcados, sem_login)
       VALUES ($1, $2, 'done', $3, $4, now(), NULL, $5, $6, $7, $8, $9)
       ON CONFLICT (stage, target) DO UPDATE SET
         status = 'done',
         rows = EXCLUDED.rows,
         finished_at = now(),
         error = NULL,
         started_at = EXCLUDED.started_at,
         lidos = EXCLUDED.lidos,
         inseridos = EXCLUDED.inseridos,
         atualizados = EXCLUDED.atualizados,
         marcados = EXCLUDED.marcados,
         sem_login = EXCLUDED.sem_login`,
      [
        SYNC_DEVS_STAGE,
        SYNC_DEVS_TARGET,
        input.lidos,
        input.runStartedAt,
        input.lidos,
        inseridos,
        atualizados,
        marcados,
        input.semLogin,
      ],
    );
    await client.query('COMMIT');
    log(
      `scan ${input.scanId.slice(0, 8)} concluido: ${input.lidos} lidos, ` +
        `${inseridos} inseridos, ${atualizados} atualizados, ${marcados} marcados, ` +
        `${input.semLogin} sem login`,
    );
    return {
      lidos: input.lidos,
      inseridos,
      atualizados,
      marcados,
      semLogin: input.semLogin,
      lastCursor: input.lastCursor,
      resumedFrom: input.resumedFrom,
    };
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  }
}

/** Pagina -> stage persistente (INSERT zipped via unnest, idempotente). */
async function insertPageRows(
  client: PoolClient,
  scanId: string,
  rows: DevSyncRow[],
): Promise<void> {
  await client.query(INSERT_STAGE_SQL, [
    scanId,
    rows.map((row) => row.dev_id),
    rows.map((row) => row.login),
    rows.map((row) => row.commits_total),
    rows.map((row) => row.commits_12m),
    rows.map((row) => row.repos_count),
    rows.map((row) => row.stars_received),
  ]);
}