// Lista de opt-out aplicada na classificacao — GU-404 (L4-06).
//
// Toda pessoa em `opt_outs` (migration 011) pediu para NAO estar no universo.
// Este modulo aplica a lista apos a classificacao (L4) e ANTES da
// espacializacao (L5, GU-501): removidos de devs, de repos e de qualquer
// artefato derivado (tiles L6, shards L7, indice de busca) — quem nao tem
// linha em devs/repos nao tem como aparecer em nada construido a partir da
// fatia.
//
// O QUE ESTE MODULO FAZ (aceite #2, #3, #6):
//  1. Le TODOS os logins de opt_outs.
//  2. Resolve-os para dev_id (devs) e org_id (orgs) com lower(login) dos dois
//     lados — logins do GitHub nao distinguem caixa e o pedido pode chegar
//     com outra capitalizacao; match case-sensitive deixaria o dev PUBLICO
//     (o pior tipo de falha: a pessoa acha que saiu).
//  3. Exclui em ordem FK-safe: repos do dev -> vinculos org_members do dev E
//     da org -> central das orgs -> a org -> o dev. FKs sao NO ACTION por
//     decisao do GU-301 ("opt-out por delecao explicita, em ordem, regra 8").
//  4. Re-inclusao: remover o login de opt_outs e re-sincronizar devolve o dev
//     (o sync-devs GU-303 rele o ClickHouse inteiro). Nada aqui bloqueia isso.
//
// HONESTIDADE (regra 6): nada sai em silencio. Logins de opt_outs sem linha em
// devs OU orgs (nunca sincronizado, ja excluido em run anterior, renomeado)
// sao contados em `unmatched` e logados com o login. O corte nunca e silencioso.
//
// Uso no build-universe (guia, nao implementado aqui — o build e o GU-1201):
//   classify-stars -> classify-galaxies -> classify-black-holes -> apply-opt-out
//   -> (L5 spatialize) -> (L6 tiles)
//
// Concorrencia: single-writer (pipeline local, um processo por vez — mesma
// premissa dos syncs e dos classificadores).

import type { PoolClient } from 'pg';
import { INSERT_RUN_DONE_SQL, INSERT_RUN_RUNNING_SQL } from './stars.js';

export { INSERT_RUN_DONE_SQL, INSERT_RUN_RUNNING_SQL };

/** Stage + target do run em pipeline_runs (chave de auditoria). */
export const APPLY_OPT_OUT_STAGE = 'apply-opt-out';
export const APPLY_OPT_OUT_TARGET = 'devs';

// ---------------------------------------------------------------------------
// SQL (constantes testaveis) — FK-safe por construcao
// ---------------------------------------------------------------------------

/**
 * Lista de opt_outs. Ordenada por login para reconhecibilidade; o tamanho da
 * lista e o da tabela (pedidos humanos — milhares no pior caso, nao 30M).
 */
export const LIST_OPT_OUTS_SQL =
  `SELECT login FROM opt_outs ORDER BY login`;

/**
 * Resolucao dev: lower(login) dos dois lados — capitalizacao do pedido nunca
 * causa match perdido (aceite #2; decisao no header). login::text devolve o
 * login CANONICO (o do devs) para o report de match.
 */
export const RESOLVE_DEVS_SQL =
  `SELECT dev_id::text, login FROM devs ` +
  `WHERE lower(login) = ANY($1::text[])`;

/**
 * Resolucao org: mesma regra para orgs (orgs sao constelacoes no modelo).
 * `login` canônico separado: a ORG e uma entidade propria no Postgres, com
 * org_members proprio e sem linha em devs (a org vira 'dev' apenas na fatia
 * agregada — sync-orgs insere DO NOTHING em devs; aqui o alvo e a CLAVE da
 * org, que a remocao da linha de devs nao alcança).
 */
export const RESOLVE_ORGS_SQL =
  `SELECT org_id::text, login FROM orgs ` +
  `WHERE lower(login) = ANY($1::text[])`;

/**
 * 1o DELETE — repos do dev. owner_dev_id e FK NO ACTION para devs: os planetas
 * do dev precisam sair ANTES do dev (ordem FK-safe, decisao GU-301).
 */
export const DELETE_REPOS_SQL =
  `DELETE FROM repos WHERE owner_dev_id = ANY($1::bigint[])`;

/**
 * 2o DELETE — vinculos de membros: do dev (`dev_id`) E de orgs excluidas
 * (`org_id`). Sem isso, o DELETE da org abaixo esbarra na FK org_members.
 */
export const DELETE_ORG_MEMBERS_SQL =
  `DELETE FROM org_members ` +
  `WHERE dev_id = ANY($1::bigint[]) OR org_id = ANY($2::bigint[])`;

/**
 * 3o passo — destaca o reposicionamento: central_dev_id de orgs que apontavam
 * para o dev excluido vira NULL (FK NO ACTION; coluna nullable, GU-301).
 */
export const DETACH_ORG_CENTRAL_SQL =
  `UPDATE orgs SET central_dev_id = NULL ` +
  `WHERE central_dev_id = ANY($1::bigint[])`;

/**
 * 4o DELETE — a organizacao que pediu opt-out sai como constelacao inteira.
 */
export const DELETE_ORGS_SQL =
  `DELETE FROM orgs WHERE org_id = ANY($1::bigint[])`;

/**
 * 5o DELETE — o dev. Ultimo porque tudo que o referencia ja saiu
 * (repos, org_members, orgs.central_dev_id).
 */
export const DELETE_DEVS_SQL =
  `DELETE FROM devs WHERE dev_id = ANY($1::bigint[])`;

// ---------------------------------------------------------------------------
// Relatorio
// ---------------------------------------------------------------------------

export interface ApplyOptOutResult {
  /** Logins lidos de opt_outs (uma linha = um pedido). */
  optOutLogins: number;
  /** Logins resolvidos para pelo menos uma linha em devs/orgs. */
  matchedLogins: number;
  /** Pessoas removidas (linhas de devs deletadas). */
  deletedDevs: number;
  /** Organizacoes removidas (linhas de orgs deletadas). */
  deletedOrgs: number;
  /** Repos do dev removidos (planetas — ficariam orfaos sem owner). */
  deletedRepos: number;
  /** Vinculos de org_members removidos (do dev e/ou da org). */
  deletedMemberships: number;
  /** Orgs cujo central_dev_id apontava para o dev excluido (NULLed). */
  detachedCentrals: number;
  /** Logins de opt_outs sem linha em devs nem orgs — logados, nunca silenciosos. */
  unmatchedLogins: number;
  elapsedMs: number;
}

/** Relatorio legivel para o CLI (contagens SEMPRE no log — regra 6). */
export function formatOptOutReport(result: ApplyOptOutResult): string {
  const lines = [
    `apply-opt-out ok (${result.elapsedMs}ms)`,
    `  opt_outs: ${result.optOutLogins} logins (${result.matchedLogins} resolvidos)`,
    `  excluidos: ${result.deletedDevs} devs, ${result.deletedOrgs} orgs, ` +
      `${result.deletedRepos} repos, ${result.deletedMemberships} vinculos; ` +
      `${result.detachedCentrals} centrais desligados`,
    `  re-inclusao: remover o login de opt_outs e rodar o proximo sync`,
  ];
  if (result.unmatchedLogins > 0) {
    lines.push(
      `  aviso: ${result.unmatchedLogins} logins sem linha em devs/orgs ` +
        '(nunca sincronizados, ja excluidos ou renomeados — contados, nunca silenciosos)',
    );
  }
  return lines.join('\n');
}

/**
 * Fronteira de dominio do dev_id (u32 — mesmo contrato do toU32 do GU-402).
 */
function toSafeU32(value: string | number, field: string): number {
  const number = typeof value === 'string' ? Number(value) : value;
  if (!Number.isInteger(number) || number < 1 || number > 4_294_967_295) {
    throw new TypeError(
      `valor corrompido em ${field}: ${JSON.stringify(value)} ` +
        '(esperado u32 em 1..4294967295) — build abortado, nunca remocao cega',
    );
  }
  return number;
}

// ---------------------------------------------------------------------------
// Fluxo principal
// ---------------------------------------------------------------------------

export interface ApplyOptOutOptions {
  pool: {
    connect(): Promise<PoolClient>;
  };
  log?: (message: string) => void;
}

/**
 * Aplica a lista de opt-out inteira (aceites #2/#3/#6): resolve logins,
 * exclui em ordem FK-safe e registra o run em pipeline_runs. Idempotente:
 * logins ja excluidos (sem linha em devs/orgs) viram unmatched contado, nunca
 * erro — rodar de novo nao quebra e nao exclui duas vezes.
 */
export async function applyOptOut(options: ApplyOptOutOptions): Promise<ApplyOptOutResult> {
  const log = options.log ?? (() => {});
  const startedAt = Date.now();
  const runStartedAt = new Date();

  const client = await options.pool.connect();
  try {
    await client.query(INSERT_RUN_RUNNING_SQL, [APPLY_OPT_OUT_STAGE, APPLY_OPT_OUT_TARGET, runStartedAt]);

    const listed = await client.query<{ login: string }>(LIST_OPT_OUTS_SQL);
    const logins = listed.rows.map((row) => row.login);
    if (logins.length === 0) {
      await client.query(INSERT_RUN_DONE_SQL, [APPLY_OPT_OUT_STAGE, APPLY_OPT_OUT_TARGET, 0, runStartedAt]);
      log('opt_outs vazio — nada a excluir; registro do run em pipeline_runs');
      return {
        optOutLogins: 0,
        matchedLogins: 0,
        deletedDevs: 0,
        deletedOrgs: 0,
        deletedRepos: 0,
        deletedMemberships: 0,
        detachedCentrals: 0,
        unmatchedLogins: 0,
        elapsedMs: Date.now() - startedAt,
      };
    }

    // Capitalizacao nao importa (header): dedupe + lower em memória.
    const lowered = [...new Set(logins.map((login) => login.trim().toLowerCase()))].filter(
      (login) => login.length > 0,
    );
    if (lowered.length === 0) {
      await client.query(INSERT_RUN_DONE_SQL, [APPLY_OPT_OUT_STAGE, APPLY_OPT_OUT_TARGET, 0, runStartedAt]);
      log(`opt_outs com ${logins.length} linhas, todas em branco — nada a excluir`);
      return {
        optOutLogins: logins.length,
        matchedLogins: 0,
        deletedDevs: 0,
        deletedOrgs: 0,
        deletedRepos: 0,
        deletedMemberships: 0,
        detachedCentrals: 0,
        unmatchedLogins: 0,
        elapsedMs: Date.now() - startedAt,
      };
    }

    const devRows = await client.query<{ dev_id: string; login: string }>(RESOLVE_DEVS_SQL, [lowered]);
    const orgRows = await client.query<{ org_id: string; login: string }>(RESOLVE_ORGS_SQL, [lowered]);
    const devIds = devRows.rows.map((row) => toSafeU32(row.dev_id, `dev_id do login ${row.login}`));
    const orgIds = orgRows.rows.map((row) => toSafeU32(row.org_id, `org_id do login ${row.login}`));

    const matched = new Set<string>([
      ...devRows.rows.map((row) => row.login.toLowerCase()),
      ...orgRows.rows.map((row) => row.login.toLowerCase()),
    ]);
    const unmatchedLogins = lowered.filter((login) => !matched.has(login)).length;

    let deletedRepos = 0;
    let deletedMemberships = 0;
    let detachedCentrals = 0;
    let deletedOrgs = 0;
    let deletedDevs = 0;

    if (devIds.length > 0) {
      // 1. Planetas do dev (FK owner_dev_id -> devs, NO ACTION).
      const repos = await client.query(DELETE_REPOS_SQL, [devIds]);
      deletedRepos = repos.rowCount ?? 0;

      // 2. Vinculos do dev E da org excluida (FK dev_id/org_id, NO ACTION).
      const memberships = await client.query(DELETE_ORG_MEMBERS_SQL, [devIds, orgIds]);
      deletedMemberships = memberships.rowCount ?? 0;

      // 3. Orgs que apontavam para o dev como central (FK central_dev_id).
      const centrals = await client.query(DETACH_ORG_CENTRAL_SQL, [devIds]);
      detachedCentrals = centrals.rowCount ?? 0;

      // 4. A org ela mesma (constelacao inteira, quando a sede pediu opt-out).
      if (orgIds.length > 0) {
        const orgs = await client.query(DELETE_ORGS_SQL, [orgIds]);
        deletedOrgs = orgs.rowCount ?? 0;
      }

      // 5. Por ultimo o dev — tudo que o referencia ja saiu.
      const devs = await client.query(DELETE_DEVS_SQL, [devIds]);
      deletedDevs = devs.rowCount ?? 0;
    } else if (orgIds.length > 0) {
      // Org excluida sem contraparte em devs: membros OUTROS devs com FK
      // para a org ainda existem — remova os vinculos antes da org.
      const memberships = await client.query(DELETE_ORG_MEMBERS_SQL, [devIds, orgIds]);
      deletedMemberships = memberships.rowCount ?? 0;
      const orgs = await client.query(DELETE_ORGS_SQL, [orgIds]);
      deletedOrgs = orgs.rowCount ?? 0;
    }

    await client.query(INSERT_RUN_DONE_SQL, [APPLY_OPT_OUT_STAGE, APPLY_OPT_OUT_TARGET, deletedDevs, runStartedAt]);
    log(
      `opt_outs aplicado: ${logins.length} logins (${matched.size} resolvidos, ` +
        `${unmatchedLogins} sem linha) — ${deletedDevs} devs, ${deletedOrgs} orgs, ` +
        `${deletedRepos} repos, ${deletedMemberships} vinculos, ` +
        `${detachedCentrals} centrais desligados (${Date.now() - startedAt}ms)`,
    );
    for (const login of lowered) {
      if (!matched.has(login)) {
        log(`  opt-out sem linha em devs/orgs: ${login} (ja excluido, nunca sincronizado ou renomeado)`);
      }
    }

    return {
      optOutLogins: logins.length,
      matchedLogins: matched.size,
      deletedDevs,
      deletedOrgs,
      deletedRepos,
      deletedMemberships,
      detachedCentrals,
      unmatchedLogins,
      elapsedMs: Date.now() - startedAt,
    };
  } finally {
    client.release();
  }
}