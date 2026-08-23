// Sync de orgs e org_members a partir de MemberEvent (ClickHouse) -> Postgres
// — GU-304 (L3): constelacoes (SDD Secao 2), a partir do par (org, membro)
// registrado no GH Archive.
//
// DECISOES CENTRAIS:
//
//  1. FONTE E O SLICE MemberEvent de events_raw, em UMA query que ja agrega:
//       * org_id — a chave estavel do org (orgs podem ser renomeados; a mesma
//         regra do actor_id vale aqui, migration 004: `orgs_login_uidx` existe
//         para consulta, nunca como chave);
//       * login — argMax(splitByChar('/', repo_name)[1], created_at): o GH
//         Archive nao tem coluna org_login (schema.sql GU-101); o repo_name
//         SEMPRE carrega o full_name "owner/repo" e, em MemberEvent, o owner e
//         o proprio org — o prefixo e o login corrente (argMax pega o mais
//         recente, cobrindo renames);
//       * members — groupUniqArray(actor_id): os membros vistos em MemberEvent.
//     O filtro event_type = 'MemberEvent' e o prefixo da ordering key de
//     events_raw (event_type, repo_name, created_at) — o slice e barato de
//     varrer e a agregacao e exatamente o trabalho do ClickHouse.
//
//  2. STREAM DE RESULTADO, NAO PAGINACAO POR KEYSET: o GROUP BY org_id sobre o
//     slice inteiro nao tem chave de pagina util (org_id nao participa da
//     ordering key; paginar WHERE org_id > cursor RE-varreria o slice inteiro
//     por pagina — ~centenas de milhoes de MemberEvents x dezenas de paginas).
//     Uma query com stream() le o slice UMA vez, com backpressure do client
//     (@clickhouse/client: stream() resolve chunks de linhas ja decodificadas)
//     e memoria bounded por batch (50k por default). Sem cursor: o sync inteiro
//     e idempotente por construcao (ver #4), entao um crash no meio re-executa
//     do zero sem perda de exatidao.
//
//  3. ORGS SAO 'USUARIOS' NO MODELO DO GITHUB — E DEVEM EXISTIR EM devs
//     (migration 004, GU-301): repos.owner_dev_id (NOT NULL, FK devs) aponta
//     para o id do org nos repos de organizacao — "a sync (GU-304) garante que
//     todo owner existe em devs, senao os maiores planetas (repos de org)
//     ficariam sem estrela dona". Este sync entao INSERE o org em devs
//     (dev_id = org_id, login, metricas nos defaults 0 — org nao tem commits
//     proprios; inventar metrica por org seria desonesto). ON CONFLICT (dev_id)
//     DO NOTHING: se o org ja existe em devs (ex.: aparece como actor em
//     CreateEvent e foi sincronizado pelo sync de devs, GU-303), a linha real
//     com metricas reais NAO e sobrescrita. O mark do sync de devs
//     (MARK_MISSING_SQL) pode zerar commits_12m de orgs — valor honesto (org
//     nao commita) e aditivo, nada a corrigir aqui.
//
//  4. ORG_MEMBERS CRESCE POR UPSERT, NUNCA DECAI: INSERT ... ON CONFLICT DO
//     NOTHING por par (org_id, dev_id). Nada e deletado neste sync — um
//     MemberEvent com action 'removed' nao filtra (events_raw nao tem coluna de
//     action, mesma nota honesta do GU-106 para unstar), entao ex-membros podem
//     permanecer no mapeamento; remocoes NAO sao distinguiveis de ausencia de
//     eventos na fonte. Consequencias:
//       * a re-execucao e IDEMPOTENTE (mesmo par re-inserido e no-op) — por
//         isso nao ha stage persistente/scan_id aqui, ao contrario do sync de
//         repos (que precisa de upsert atomico com owner resolvido). Run
//         interrompido = re-execucao, e converge;
//       * membro fora de devs NAO e inserido: org_members.dev_id tem FK para
//         devs e o par precisa de dev_id estavel. O membro sem registro e
//         contado em unresolved + logado (regra 6 — nunca descartado em
//         silencio). Converge no run seguinte: membros ativos tem eventos e
//         entram em devs pelo sync de devs, que roda antes.
//
//  5. CONTAGENS EM pipeline_runs (padrao GU-303): stage 'sync-orgs', target
//     'orgs'. lidos = orgs lidas do ClickHouse; inseridos = orgs novas;
//     atualizados = orgs ja existentes (login tocado ou reafirmado); marcados
//     e sem_login ficam 0 (nao se aplicam, colunas compartilhadas da 006):
//     unresolved = membros sem dev em devs; rows = lidos. Duracao por
//     started_at/finished_at.
//
//  6. ORG SEM LOGIN RESOLVIDO (repo_name sem '/', impossivel na pratica mas nao
//     provado): nao vira linha com login vazio — contado em unresolved, logado.
//
//  7. Nenhuma estrutura acumula o slice inteiro: o ClickHouse agrupa e o
//     client entrega batches; o trabalho por batch e 3 queries Postgres
//     (upsert orgs, upsert orgs->devs, contagem+insert de membros) + 1
//     contagem de existentes.

import type { ClickHouseClient } from '@clickhouse/client';
import type { PoolClient } from 'pg';

/** Stage + target do run em pipeline_runs (padrao GU-303). */
export const SYNC_ORGS_STAGE = 'sync-orgs';
export const SYNC_ORGS_TARGET = 'orgs';

/** Tamanho do batch de leitura (memoria por batch fica bounded). */
export const SYNC_ORGS_BATCH_SIZE = 50_000;

/** Linha raw do ClickHouse (JSONEachRow; UInt32 serializa como number). */
export interface OrgRowRaw {
  org_id: number | string;
  login: string;
  members: Array<number | string>;
}

/** Linha normalizada pronta para upsert no Postgres. */
export interface OrgBatchRow {
  orgId: number;
  login: string;
  members: number[];
}

/** Contagens do run (persistidas em pipeline_runs). */
export interface SyncOrgsResult {
  lidos: number;
  inseridos: number;
  atualizados: number;
  marcados: number;
  semLogin: number;
  unresolved: number;
  membrosInseridos: number;
  elapsedMs: number;
}

export interface SyncOrgsOptions {
  clickhouse: ClickHouseClient;
  pool: {
    connect(): Promise<PoolClient>;
  };
  batchSize?: number;
  log?: (message: string) => void;
}

// ---------------------------------------------------------------------------
// Pure: normalizacao e validacao (fronteira do agregador — mesmas regras do GU-303)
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
 * Valida e normaliza uma linha do GROUP BY de MemberEvents. Organizacoes com
 * login irresoluvel sao rejeitadas aqui e viram unresolved (nunca login vazio).
 */
export function normalizeOrgRow(raw: OrgRowRaw): OrgBatchRow | null {
  const orgId = toNonNegativeInteger(raw.org_id, 'org_id');
  if (orgId < 1 || orgId > 4_294_967_295) {
    throw new TypeError(
      `valor corrompido em org_id: ${JSON.stringify(raw.org_id)} ` +
        `(esperado u32 em 1..4294967295) — build abortado`,
    );
  }
  const login = typeof raw.login === 'string' ? raw.login : '';
  if (login.length === 0) {
    return null; // org sem login: unresolved (decisao 6)
  }
  const members: number[] = [];
  for (const member of raw.members) {
    const devId = toNonNegativeInteger(member, `member de org ${orgId}`);
    if (devId < 1 || devId > 4_294_967_295) {
      throw new TypeError(
        `valor corrompido em member de org ${orgId}: ${JSON.stringify(member)} ` +
          `(esperado u32 em 1..4294967295) — build abortado`,
      );
    }
    members.push(devId);
  }
  return { orgId, login, members };
}

// ---------------------------------------------------------------------------
// SQL (constantes testaveis)
// ---------------------------------------------------------------------------

/** O slice MemberEvent agregado por org, em ordem de org_id (estavel). */
export const ORGS_SQL = `
SELECT
    org_id,
    argMax(splitByChar('/', repo_name)[1], created_at) AS login,
    groupUniqArray(actor_id) AS members
FROM events_raw
WHERE event_type = 'MemberEvent' AND org_id IS NOT NULL
GROUP BY org_id
ORDER BY org_id`;

/** Upsert da identidade do org (login corrente; name/central_dev_id caem em GU-406). */
export const UPSERT_ORGS_SQL = `
INSERT INTO orgs (org_id, login)
SELECT org_id, login
FROM unnest($1::bigint[], $2::text[]) AS o(org_id, login)
ON CONFLICT (org_id) DO UPDATE SET login = EXCLUDED.login`;

/** Org vira 'dev' (estrela dona de planetas) sem inventar metrica: defaults 0,
 *  DO NOTHING se o org ja existe em devs (ex.: com metricas reais do GU-303). */
export const UPSERT_ORGS_AS_DEVS_SQL = `
INSERT INTO devs (dev_id, login)
SELECT org_id, login
FROM unnest($1::bigint[], $2::text[]) AS o(org_id, login)
ON CONFLICT (dev_id) DO NOTHING`;

/** Membro fora de devs fica contado (nunca descartado em silencio). */
export const COUNT_UNRESOLVED_MEMBERS_SQL = `
SELECT count(*) FILTER (WHERE d.dev_id IS NULL)::text AS unresolved
FROM unnest($1::bigint[], $2::bigint[]) AS m(org_id, dev_id)
LEFT JOIN devs d ON d.dev_id = m.dev_id`;

/** Pares (org, membro) validos -> org_members. Nunca decai (decisao 4). */
export const INSERT_MEMBERS_SQL = `
INSERT INTO org_members (org_id, dev_id)
SELECT m.org_id, m.dev_id
FROM unnest($1::bigint[], $2::bigint[]) AS m(org_id, dev_id)
JOIN devs d ON d.dev_id = m.dev_id
ON CONFLICT (org_id, dev_id) DO NOTHING`;

/** Contagem de orgs ja existentes no batch (distingue inserido de atualizado). */
export const COUNT_EXISTING_ORGS_SQL = `
SELECT count(*)::text AS existing
FROM orgs
WHERE org_id = ANY($1::bigint[])`;

// ---------------------------------------------------------------------------
// Fluxo principal
// ---------------------------------------------------------------------------

export async function syncOrgs(options: SyncOrgsOptions): Promise<SyncOrgsResult> {
  const batchSize = options.batchSize ?? SYNC_ORGS_BATCH_SIZE;
  if (!Number.isInteger(batchSize) || batchSize < 1) {
    throw new RangeError(`batchSize invalido: ${batchSize}`);
  }
  const log = options.log ?? (() => {});
  const startedAt = Date.now();
  const runStartedAt = new Date();
  const result = await options.clickhouse.query({ query: ORGS_SQL, format: 'JSONEachRow' });
  // Stream do client: chunks de linhas ja decodificadas (JSONEachRow), com
  // backpressure — o ClickHouse agrega o slice UMA vez (decisao 2).
  const stream = result.stream<OrgRowRaw>();

  const client = await options.pool.connect();
  try {
    await client.query(
      `INSERT INTO pipeline_runs (stage, target, status, rows, started_at)
       VALUES ($1, $2, 'running', 0, $3)
       ON CONFLICT (stage, target) DO UPDATE SET
         status = 'running', rows = 0, error = NULL, finished_at = NULL,
         started_at = EXCLUDED.started_at`,
      [SYNC_ORGS_STAGE, SYNC_ORGS_TARGET, runStartedAt],
    );

    let lidos = 0;
    let inseridos = 0;
    let atualizados = 0;
    let unresolved = 0;
    let membrosInseridos = 0;
    let batch: OrgBatchRow[] = [];

    for await (const chunk of stream) {
      for (const item of chunk) {
        const raw = item.json<OrgRowRaw>();
        const row = normalizeOrgRow(raw);
        if (row === null) {
          unresolved += 1;
          log(
            `org ${String(raw.org_id)} sem login resolvido (repo_name sem owner) — ` +
              `contado em unresolved, nunca login vazio`,
          );
          continue;
        }
        batch.push(row);
        lidos += 1;
        if (batch.length >= batchSize) {
          const counts = await flushBatch(client, batch, log);
          inseridos += counts.inseridos;
          atualizados += counts.atualizados;
          unresolved += counts.unresolved;
          membrosInseridos += counts.membrosInseridos;
          batch = [];
          log(
            `batch concluido: ${lidos} orgs lidas, ${inseridos} inseridas, ` +
              `${atualizados} atualizadas, ${unresolved} unresolved`,
          );
        }
      }
    }
    if (batch.length > 0) {
      const counts = await flushBatch(client, batch, log);
      inseridos += counts.inseridos;
      atualizados += counts.atualizados;
      unresolved += counts.unresolved;
      membrosInseridos += counts.membrosInseridos;
    }
    if (lidos === 0) {
      log('nenhuma MemberEvent no slice — orgs/org_members nao tocados');
    }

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
        SYNC_ORGS_STAGE,
        SYNC_ORGS_TARGET,
        lidos,
        runStartedAt,
        lidos,
        inseridos,
        atualizados,
        unresolved,
      ],
    );
    log(
      `sync de orgs concluido: ${lidos} lidas, ${inseridos} inseridas, ` +
        `${atualizados} atualizadas, ${membrosInseridos} membros inseridos, ` +
        `${unresolved} unresolved`,
    );
    return {
      lidos,
      inseridos,
      atualizados,
      marcados: 0,
      semLogin: 0,
      unresolved,
      membrosInseridos,
      elapsedMs: Date.now() - startedAt,
    };
  } finally {
    stream.destroy();
    client.release();
  }
}

interface BatchCounts {
  inseridos: number;
  atualizados: number;
  unresolved: number;
  membrosInseridos: number;
}

/** Um batch de orgs -> orgs, devs, org_members (upserts idempotentes). */
async function flushBatch(
  client: PoolClient,
  batch: OrgBatchRow[],
  log: (message: string) => void,
): Promise<BatchCounts> {
  const orgIds = batch.map((row) => row.orgId);
  const logins = batch.map((row) => row.login);

  const existingResult = await client.query<{ existing: string }>(COUNT_EXISTING_ORGS_SQL, [
    orgIds,
  ]);
  const existing = Number(existingResult.rows[0]?.existing ?? 0);
  const inseridos = Math.max(0, batch.length - existing);
  const atualizados = Math.min(existing, batch.length);

  await client.query(UPSERT_ORGS_SQL, [orgIds, logins]);
  await client.query(UPSERT_ORGS_AS_DEVS_SQL, [orgIds, logins]);

  const memberOrgIds: number[] = [];
  const memberDevIds: number[] = [];
  for (const row of batch) {
    for (const member of row.members) {
      memberOrgIds.push(row.orgId);
      memberDevIds.push(member);
    }
  }

  let unresolved = 0;
  let membrosInseridos = 0;
  if (memberOrgIds.length > 0) {
    const unresolvedResult = await client.query<{ unresolved: string }>(
      COUNT_UNRESOLVED_MEMBERS_SQL,
      [memberOrgIds, memberDevIds],
    );
    unresolved = Number(unresolvedResult.rows[0]?.unresolved ?? 0);
    const inserted = await client.query(INSERT_MEMBERS_SQL, [memberOrgIds, memberDevIds]);
    membrosInseridos = inserted.rowCount ?? 0;
    if (unresolved > 0) {
      log(`${unresolved} membros sem dev em devs — nao inseridos, convergem no proximo run`);
    }
  }
  return { inseridos, atualizados, unresolved, membrosInseridos };
}