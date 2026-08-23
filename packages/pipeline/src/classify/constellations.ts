// Agregacao de constelacoes (organizacoes) com recorte por relevancia — GU-406 (L4-06).
//
// Constelacao = organizacao, dimensionada por numero de membros e intersecao
// de commits (SDD Secao 2). A agregacao le org_members + devs.commits_total,
// calcula por org: total de membros, soma de commits dos membros, centro
// (centroide das posicoes dos membros) e no central (membro com mais commits
// nos repos da org) e persiste as top N orgs por soma de commits em
// `constellations` (migration 013). O writer do manifest (GU-604) le esta
// tabela; o schema do manifest (meta.total_orgs vs
// meta.constellations_included) torna o recorte visivel (regra inviolavel #6).
//
// DECISOES CENTRAIS (brief GU-406; evidencia em GU-406/summary.md):
//
//  1. RECORTE EXPLICITO (aceite #3): apenas as top N orgs por soma de commits
//     (default 2000) entram no manifest — renderizar ~5M constelacoes
//     simultaneamente e impossivel e ilegivel. Orgs fora do top N continuam
//     no Postgres (orgs/org_members/devs) e sao carregadas sob demanda quando
//     o usuario seleciona um membro delas. O corte nunca e silencioso: todas
//     as contagens (orgs totais, com/sem membros, cortadas) vao para o log e o
//     relatorio, e o contrato do manifest valida o recorte (regra 6).
//
//  2. RANKING POR devs.commits_total (regra inviolavel #7): soma dos commits
//     publicos dos membros desde 2011-02-12. Na janela do formato novo do GH
//     Archive (ADR-20260802) commits_total e 0 para todos — o desempate
//     deterministico (memberCount DESC, orgId ASC) decide; nunca inventar
//     metrica.
//
//  3. KEYSET COMPOSTO (org_id, dev_id) no pass 1 (licao do GU-402): keyset de
//     coluna unica LOOPA quando uma org tem membros suficientes para encher a
//     pagina. O ranking acumula so Map<orgId, {memberCount, totalCommits}>
//     (~24 bytes/org — 5M orgs cabem em memoria). NENHUM limiar no SQL (regra
//     inviolavel #2).
//
//  4. PASS 2 SO SOBRE OS TOP N: logins (1 query), membros+posicoes+galaxias
//     (chunks de CONSTELLATION_DETAIL_CHUNK orgs), repos das orgs do chunk
//     (owner_dev_id = org_id — orgs sao 'usuarios' no modelo do GitHub,
//     sync-orgs GU-304) e commits por (actor, repo) no ClickHouse
//     (mv_dev_language_monthly) para o no central. Divergencia de contagem de
//     membros vs pass 1 LANCA (premissa single-writer; mismatch e bug).
//
//  5. NO CENTRAL (aceite #2): membro com MAIOR soma de commits nos repos da
//     SUA org (mapa repo->org; commits em repos de OUTRA org nao contam).
//     Desempate: menor dev_id — iteracao ascendente com comparacao estrita
//     `>` (primeira vence). Central NULL quando NENHUM membro tem commits > 0
//     nos repos da org (dev: MV vazia -> NULL honesto, contado em
//     withoutCentral).
//
//  6. CENTROIDE (aceite #2): media das posicoes (devs.pos_*) dos membros
//     COMPLETAMENTE posicionados; NULL se nenhum (regra 7 — nunca fabricar
//     posicao; a espacializacao L5 roda depois da L4).
//
//  7. GALAXIA DA CONSTELACAO = galaxia do no central (a estrela central e
//     para onde as linhas da constelacao apontam). NULL quando central
//     ausente ou central sem galaxia — "melhor omitir do que adivinhar"
//     (contrato do manifest: galaxy_id e OPCIONAL de proposito).
//
//  8. SUBSTITUICAO ATOMICA (padrao nebulas GU-405): DELETE + INSERT em
//     transacao, na ordem do ranking (deterministico), chunk de 1000 linhas
//     (10 params/linha, folgado contra o teto de 65535 do pg). Idempotente
//     por construcao: o mesmo banco produz o mesmo conteudo. pipeline_runs
//     (stage 'classify-constellations', target 'constellations') registra
//     running/done com rows = constelacoes emitidas — mesmo contrato dos
//     demais classificadores.
//
//  Concorrencia: single-writer (pipeline local, um processo por vez — mesma
//  premissa de todos os classificadores).

import type { ClickHouseClient } from '@clickhouse/client';
import type { PoolClient } from 'pg';
import { MV_DEV_LANGUAGE_MONTHLY } from '../aggregate/mv.js';
import { INSERT_RUN_DONE_SQL, INSERT_RUN_RUNNING_SQL } from './stars.js';

export { INSERT_RUN_DONE_SQL, INSERT_RUN_RUNNING_SQL };

/** Stage + target do run em pipeline_runs (chave de auditoria). */
export const CLASSIFY_CONSTELLATIONS_STAGE = 'classify-constellations';
export const CLASSIFY_CONSTELLATIONS_TARGET = 'constellations';

/** Tamanho da pagina da varredura de org_members (memoria bounded). */
export const CLASSIFY_CONSTELLATIONS_PAGE_SIZE = 50_000;

/**
 * Top N orgs por soma de commits que entram no manifest (aceite #3 — renderizar
 * ~5M constelacoes simultaneamente e impossivel e ilegivel). Moram AQUI, nunca
 * no SQL (regra inviolavel #2).
 */
export const CONSTELLATION_TOP_N_DEFAULT = 2000;

/** Orgs por chunk nos lookups do pass 2 (logins/membros/repos/central). */
export const CONSTELLATION_DETAIL_CHUNK = 500;

// ---------------------------------------------------------------------------
// Pure: ranking (decisoes 1-3) + derivacao (decisoes 6-7)
// ---------------------------------------------------------------------------

/** Acumulador de uma org durante o pass 1 (so o que o ranking precisa). */
export interface OrgAggregate {
  /** Membros vistos em org_members. */
  memberCount: number;
  /** Soma dos commits publicos dos membros (decisao 2). */
  totalCommits: number;
}

/** Org rankeada (ordem do resultado do pass 1). */
export interface RankedOrg {
  orgId: number;
  memberCount: number;
  totalCommits: number;
}

/**
 * Ranking deterministico (decisoes 1-3): totalCommits DESC, memberCount DESC,
 * orgId ASC — em dev todos os commits sao 0 (ADR-20260802) e o desempate
 * decide. Recorte nos top N; cut = visto - incluido (regra 6 — nada sai em
 * silencio).
 */
export function rankOrgs(
  orgs: ReadonlyMap<number, OrgAggregate>,
  topN: number,
): { ranked: RankedOrg[]; stats: { seen: number; cut: number } } {
  if (!Number.isInteger(topN) || topN < 1) {
    throw new RangeError(`topN invalido: ${topN}`);
  }
  const ranked = [...orgs.entries()]
    .map(([orgId, aggregate]) => ({ orgId, ...aggregate }))
    .sort(
      (a, b) =>
        b.totalCommits - a.totalCommits ||
        b.memberCount - a.memberCount ||
        a.orgId - b.orgId,
    )
    .slice(0, topN);
  return { ranked, stats: { seen: orgs.size, cut: orgs.size - ranked.length } };
}

/** Membro de uma org no pass 2 (galaxia + posicao para o centroide). */
export interface ConstellationMember {
  devId: number;
  galaxyId: string | null;
  posX: number | null;
  posY: number | null;
  posZ: number | null;
}

/** Tudo que a derivacao de UMA constelacao precisa (montado no pass 2). */
export interface ConstellationDetails {
  orgId: number;
  name: string;
  memberCount: number;
  totalCommits: number;
  centralDevId: number | null;
  centralCommits: number;
  members: ConstellationMember[];
}

/** Constelacao derivada (persistida em `constellations` — contrato GU-604). */
export interface DerivedConstellation {
  /** `con_<org_id>` — estavel entre builds (org_id e a chave estavel). */
  id: string;
  /** Login da org (nome de exibicao, bruto). */
  name: string;
  orgId: number;
  /** Galaxia dominante = galaxia do no central (decisao 7). */
  galaxyId: string | null;
  /** Centroide das posicoes dos membros; NULL quando indisponivel. */
  position: [number, number, number] | null;
  memberCount: number;
  totalCommits: number;
  centralDevId: number | null;
  centralCommits: number;
}

/** Estatisticas de corte da derivacao (regra 6 — nada sai em silencio). */
export interface AssembleStats {
  /** Constelacoes sem no central (nenhum membro com commits > 0 na org). */
  withoutCentral: number;
  /** Constelacoes sem centroide (nenhum membro posicionado). */
  unpositioned: number;
  /** Constelacoes sem galaxia dominante (central ausente ou sem galaxia). */
  withoutGalaxy: number;
}

function isFullyPositioned(
  member: ConstellationMember,
): member is ConstellationMember & { posX: number; posY: number; posZ: number } {
  return member.posX !== null && member.posY !== null && member.posZ !== null;
}

/**
 * Deriva UMA constelacao (PURA — nenhuma I/O). Centroide = media dos membros
 * COMPLETAMENTE posicionados (posicao parcial seria dado corrompido); NULL se
 * nenhum (decisao 6, regra 7). Galaxia = galaxia do no central (decisao 7).
 */
export function assembleConstellation(details: ConstellationDetails): DerivedConstellation {
  const positioned = details.members.filter(isFullyPositioned);
  const position: [number, number, number] | null =
    positioned.length > 0
      ? [
          positioned.reduce((sum, member) => sum + member.posX, 0) / positioned.length,
          positioned.reduce((sum, member) => sum + member.posY, 0) / positioned.length,
          positioned.reduce((sum, member) => sum + member.posZ, 0) / positioned.length,
        ]
      : null;

  const central = details.members.find((member) => member.devId === details.centralDevId);

  return {
    id: `con_${details.orgId}`,
    name: details.name,
    orgId: details.orgId,
    galaxyId: central?.galaxyId ?? null,
    position,
    memberCount: details.memberCount,
    totalCommits: details.totalCommits,
    centralDevId: details.centralDevId,
    centralCommits: details.centralCommits,
  };
}

/** Deriva a lista (na ordem recebida — ranking) e conta os cortes (regra 6). */
export function assembleConstellations(
  list: readonly ConstellationDetails[],
): { constellations: DerivedConstellation[]; stats: AssembleStats } {
  const stats: AssembleStats = { withoutCentral: 0, unpositioned: 0, withoutGalaxy: 0 };
  const constellations = list.map((details) => {
    const constellation = assembleConstellation(details);
    if (constellation.centralDevId === null) {
      stats.withoutCentral += 1;
    }
    if (constellation.position === null) {
      stats.unpositioned += 1;
    }
    if (constellation.galaxyId === null) {
      stats.withoutGalaxy += 1;
    }
    return constellation;
  });
  return { constellations, stats };
}

// ---------------------------------------------------------------------------
// SQL (constantes testaveis) — NENHUM limiar de classificacao aqui (decisao 8)
// ---------------------------------------------------------------------------

/**
 * Pagina da varredura do pass 1: keyset COMPOSTO (org_id, dev_id) — licao do
 * GU-402: keyset de coluna unica LOOPA em org com membros suficientes para
 * encher a pagina. O cursor so anda para frente em ambas as colunas.
 */
export const CONSTELLATION_PAGE_SQL =
  `SELECT m.org_id, m.dev_id, d.commits_total ` +
  `FROM org_members m JOIN devs d ON d.dev_id = m.dev_id ` +
  `WHERE (m.org_id, m.dev_id) > ($1::bigint, $2::bigint) ` +
  `ORDER BY m.org_id, m.dev_id LIMIT $3`;

/** Total de orgs — denominador do recorte (orgs sem membros = total - vistas). */
export const CONSTELLATION_ORGS_TOTAL_SQL =
  `SELECT count(*) AS total FROM orgs`;

/** Logins dos top N (1 query; org faltando = corrupcao, lancar). */
export const CONSTELLATION_ORG_LOGINS_SQL =
  `SELECT org_id, login FROM orgs WHERE org_id = ANY($1::bigint[])`;

/** Membros + galaxias + posicoes das orgs do chunk (decisoes 4, 6 e 7). */
export const CONSTELLATION_TOP_MEMBERS_SQL =
  `SELECT m.org_id, m.dev_id, d.galaxy_id, d.pos_x, d.pos_y, d.pos_z ` +
  `FROM org_members m JOIN devs d ON d.dev_id = m.dev_id ` +
  `WHERE m.org_id = ANY($1::bigint[])`;

/**
 * Repos das orgs do chunk (decisao 4): owner_dev_id = org_id — orgs sao
 * 'usuarios' no modelo do GitHub (migration 004, sync-orgs GU-304). Mapa
 * repoId -> orgId: e o que atribui commits ao no central da org CERTA.
 */
export const CONSTELLATION_ORG_REPOS_SQL =
  `SELECT repo_id, owner_dev_id FROM repos ` +
  `WHERE owner_dev_id = ANY($1::bigint[])`;

/**
 * Commits por (actor, repo) dos repos do chunk (decisao 5): a mesma fonte da
 * atribuicao de linguagem (GU-201). sum(commits) sem filtro de mes = commits
 * publicos desde 2011-02-12 (regra inviolavel #7).
 */
export const CONSTELLATION_CENTRAL_COMMITS_SQL =
  `SELECT actor_id, repo_id, sum(commits) AS commits ` +
  `FROM ${MV_DEV_LANGUAGE_MONTHLY} ` +
  `WHERE repo_id IN ({ids:Array(UInt32)}) ` +
  `GROUP BY actor_id, repo_id`;

/** Substituicao atomica (decisao 8): DELETE + INSERT na mesma transacao. */
export const DELETE_CONSTELLATIONS_SQL = `DELETE FROM constellations`;

/**
 * INSERT multi-row (chunk de ate 1000 por statement — pg limita a 65535
 * parametros; 10 colunas x 1000 = 10000, folgado). `updated_at` cai no
 * default now().
 */
export const INSERT_CONSTELLATIONS_SQL =
  `INSERT INTO constellations (id, name, org_id, galaxy_id, pos_x, pos_y, pos_z, ` +
  `member_count, total_commits, central_dev_id) VALUES `;

// ---------------------------------------------------------------------------
// Relatorio
// ---------------------------------------------------------------------------

export interface ClassifyConstellationsResult {
  pages: number;
  /** Memberships (org, dev) varridos no pass 1. */
  memberships: number;
  /** Orgs com pelo menos um membro (o denominador do recorte). */
  orgsWithMembers: number;
  /** Orgs sem nenhum membro (existem em orgs, fora do recorte). */
  orgsWithoutMembers: number;
  /** Orgs que ENTRARAM (top N efetivo). */
  topNOrgs: number;
  /** Orgs CORTADAS (fora do top N) — regra 6, nunca silencioso. */
  cutOrgs: number;
  withCentral: number;
  withoutCentral: number;
  /** Constelacoes com centroide (membro posicionado). */
  positioned: number;
  unpositioned: number;
  withGalaxy: number;
  withoutGalaxy: number;
  /** Constelacoes emitidas (persistidas). */
  constellations: number;
  elapsedMs: number;
}

/** Relatorio legivel para o CLI (contagens SEMPRE no log — regra 6). */
export function formatConstellationReport(result: ClassifyConstellationsResult): string {
  const lines = [
    `classify-constellations ok (${result.pages} paginas, ${result.elapsedMs}ms)`,
    `  memberships varridos: ${result.memberships}`,
    `  orgs: ${result.orgsWithMembers} com membros, ${result.orgsWithoutMembers} sem membros ` +
      `(total ${result.orgsWithMembers + result.orgsWithoutMembers})`,
    `  top ${result.topNOrgs} de ${result.orgsWithMembers} (cortadas: ${result.cutOrgs})`,
    `  com central: ${result.withCentral}, sem central: ${result.withoutCentral}`,
    `  posicionadas: ${result.positioned}, sem centroide: ${result.unpositioned}`,
    `  com galaxia: ${result.withGalaxy}, sem galaxia: ${result.withoutGalaxy}`,
    `  constelacoes emitidas: ${result.constellations}`,
  ];
  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// Fluxo principal
// ---------------------------------------------------------------------------

export interface ClassifyConstellationsOptions {
  clickhouse: ClickHouseClient;
  pool: {
    connect(): Promise<PoolClient>;
  };
  pageSize?: number;
  topN?: number;
  log?: (message: string) => void;
}

/** Linha raw da pagina (JSONEachRow do pg: bigint serializa como string). */
interface ConstellationsPageRowRaw {
  org_id: string | number;
  dev_id: string | number;
  commits_total: string | number;
}

/** Linha raw do pass 2 (membros; REAL serializa como number, bigint como string). */
interface ConstellationMemberRowRaw {
  org_id: string | number;
  dev_id: string | number;
  galaxy_id: string | null;
  pos_x: number | null;
  pos_y: number | null;
  pos_z: number | null;
}

/** Linha raw da MV de commits (UInt64 serializa como string no CH). */
interface ConstellationCentralRowRaw {
  actor_id: string | number;
  repo_id: string | number;
  commits: string | number;
}

function toPositiveInt(value: string | number, field: string): number {
  const number = typeof value === 'string' ? Number(value) : value;
  if (!Number.isSafeInteger(number) || number < 0) {
    throw new TypeError(
      `valor corrompido em ${field}: ${JSON.stringify(value)} ` +
        '(esperado inteiro seguro >= 0) — build abortado, nunca metrica inventada',
    );
  }
  return number;
}

/**
 * Agrega e persiste as constelacoes (decisoes 1-8). Idempotente e
 * deterministico: repete o ranking inteiro e substitui a tabela em transacao
 * a cada run.
 */
export async function classifyConstellations(
  options: ClassifyConstellationsOptions,
): Promise<ClassifyConstellationsResult> {
  const pageSize = options.pageSize ?? CLASSIFY_CONSTELLATIONS_PAGE_SIZE;
  if (!Number.isInteger(pageSize) || pageSize < 1) {
    throw new RangeError(`pageSize invalido: ${pageSize}`);
  }
  const topN = options.topN ?? CONSTELLATION_TOP_N_DEFAULT;
  if (!Number.isInteger(topN) || topN < 1) {
    throw new RangeError(`topN invalido: ${topN}`);
  }
  const log = options.log ?? (() => {});
  const startedAt = Date.now();
  const runStartedAt = new Date();

  const client = await options.pool.connect();
  try {
    await client.query(INSERT_RUN_RUNNING_SQL, [
      CLASSIFY_CONSTELLATIONS_STAGE,
      CLASSIFY_CONSTELLATIONS_TARGET,
      runStartedAt,
    ]);

    // Pass 1 — ranking (keyset composto; decisao 3). Acumula so o agregado
    // por org — ~24 bytes/org, 5M orgs cabem em memoria.
    const aggregates = new Map<number, OrgAggregate>();
    let pages = 0;
    let memberships = 0;
    let cursorOrg = 0;
    let cursorDev = 0;
    for (;;) {
      const pageResult = await client.query<ConstellationsPageRowRaw>(CONSTELLATION_PAGE_SQL, [
        cursorOrg,
        cursorDev,
        pageSize,
      ]);
      const rows = pageResult.rows;
      if (rows.length === 0) {
        break;
      }
      pages += 1;
      memberships += rows.length;
      const last = rows[rows.length - 1]!;
      cursorOrg = Number(last.org_id);
      cursorDev = Number(last.dev_id);
      for (const row of rows) {
        const orgId = Number(row.org_id);
        const aggregate = aggregates.get(orgId) ?? { memberCount: 0, totalCommits: 0 };
        aggregate.memberCount += 1;
        aggregate.totalCommits += toPositiveInt(
          row.commits_total,
          `commits_total do membro ${row.dev_id} da org ${row.org_id}`,
        );
        aggregates.set(orgId, aggregate);
      }
      log(`pagina ${pages}: ${rows.length} memberships (cursor (${cursorOrg}, ${cursorDev}))`);
    }

    // Totais: FK garante membros ⊆ orgs — total negativo e corrupcao.
    const totalsResult = await client.query<{ total: string }>(CONSTELLATION_ORGS_TOTAL_SQL);
    const totalOrgs = toPositiveInt(totalsResult.rows[0]?.total ?? '0', 'total de orgs');
    const orgsWithMembers = aggregates.size;
    const orgsWithoutMembers = totalOrgs - orgsWithMembers;
    if (orgsWithoutMembers < 0) {
      throw new Error(
        `corrupcao detectada: ${orgsWithMembers} orgs com membros em org_members, ` +
          `mas apenas ${totalOrgs} orgs em orgs (FK garante membros ⊆ orgs)`,
      );
    }

    // Ranking deterministico + recorte explicito (aceite #3, decisoes 1-2).
    const { ranked, stats: rankStats } = rankOrgs(aggregates, topN);
    log(
      `ranking: ${orgsWithMembers} orgs com membros (${orgsWithoutMembers} sem), ` +
        `top ${ranked.length} de ${orgsWithMembers} (cortadas: ${rankStats.cut})`,
    );

    // Pass 2 — detalhes dos top N apenas (decisao 4). Logins em 1 query.
    const loginsResult = await client.query<{ org_id: string; login: string }>(
      CONSTELLATION_ORG_LOGINS_SQL,
      [ranked.map((org) => org.orgId)],
    );
    const loginByOrg = new Map<number, string>();
    for (const row of loginsResult.rows) {
      loginByOrg.set(Number(row.org_id), row.login);
    }
    for (const org of ranked) {
      if (!loginByOrg.has(org.orgId)) {
        throw new Error(
          `corrupcao detectada: org ${org.orgId} do ranking sem linha em orgs ` +
            '(FK org_members->orgs garante existencia)',
        );
      }
    }

    const detailsList: ConstellationDetails[] = [];
    for (let offset = 0; offset < ranked.length; offset += CONSTELLATION_DETAIL_CHUNK) {
      const chunk = ranked.slice(offset, offset + CONSTELLATION_DETAIL_CHUNK);
      const orgIds = chunk.map((org) => org.orgId);

      // Membros + galaxias + posicoes das orgs do chunk (decisoes 6-7).
      const membersResult = await client.query<ConstellationMemberRowRaw>(
        CONSTELLATION_TOP_MEMBERS_SQL,
        [orgIds],
      );
      const membersByOrg = new Map<number, ConstellationMember[]>();
      for (const row of membersResult.rows) {
        const orgId = Number(row.org_id);
        const members = membersByOrg.get(orgId) ?? [];
        members.push({
          devId: Number(row.dev_id),
          galaxyId: row.galaxy_id,
          posX: row.pos_x,
          posY: row.pos_y,
          posZ: row.pos_z,
        });
        membersByOrg.set(orgId, members);
      }
      for (const org of chunk) {
        const expected = org.memberCount;
        const actual = membersByOrg.get(org.orgId)?.length ?? 0;
        if (actual !== expected) {
          throw new Error(
            `corrupcao detectada: org ${org.orgId} tem ${expected} membros no pass 1, ` +
              `mas ${actual} no pass 2 (single-writer: mismatch e bug)`,
          );
        }
      }

      // Repos das orgs do chunk (decisao 4) — mapa repoId -> orgId.
      const reposResult = await client.query<{ repo_id: string; owner_dev_id: string }>(
        CONSTELLATION_ORG_REPOS_SQL,
        [orgIds],
      );
      const repoIdsByOrg = new Map<number, number[]>();
      for (const row of reposResult.rows) {
        const repoId = Number(row.repo_id);
        const orgId = Number(row.owner_dev_id);
        const repos = repoIdsByOrg.get(orgId) ?? [];
        repos.push(repoId);
        repoIdsByOrg.set(orgId, repos);
      }

      // Commits por (actor, repo) dos repos do chunk — o no central (decisao 5).
      const repoIds = reposResult.rows.map((row) => Number(row.repo_id));
      const commitsResult = await options.clickhouse.query({
        query: CONSTELLATION_CENTRAL_COMMITS_SQL,
        query_params: { ids: repoIds },
        format: 'JSONEachRow',
      });
      const commitRows = await commitsResult.json<ConstellationCentralRowRaw>();
      const commitsByRepoActor = new Map<number, Map<number, number>>();
      for (const row of commitRows) {
        const repoId = Number(row.repo_id);
        const actorId = Number(row.actor_id);
        const byActor = commitsByRepoActor.get(repoId) ?? new Map<number, number>();
        byActor.set(
          actorId,
          toPositiveInt(row.commits, `commits do ator ${row.actor_id} no repo ${row.repo_id}`),
        );
        commitsByRepoActor.set(repoId, byActor);
      }

      for (const org of chunk) {
        const members = membersByOrg.get(org.orgId)!;
        // Iteracao ASCENDENTE por dev_id: empate de soma vai para o MENOR
        // dev_id (comparacao estrita `>`, primeira vence — decisao 5).
        const sortedMembers = [...members].sort((a, b) => a.devId - b.devId);
        let centralDevId: number | null = null;
        let centralCommits = 0;
        for (const member of sortedMembers) {
          let commits = 0;
          for (const repoId of repoIdsByOrg.get(org.orgId) ?? []) {
            commits += commitsByRepoActor.get(repoId)?.get(member.devId) ?? 0;
          }
          if (commits > centralCommits) {
            centralDevId = member.devId;
            centralCommits = commits;
          }
        }
        detailsList.push({
          orgId: org.orgId,
          name: loginByOrg.get(org.orgId)!,
          memberCount: org.memberCount,
          totalCommits: org.totalCommits,
          centralDevId,
          centralCommits,
          members,
        });
      }
    }

    const { constellations, stats: assembleStats } = assembleConstellations(detailsList);

    // Substituicao atomica (decisao 8): DELETE + INSERT na mesma transacao,
    // na ordem do ranking (deterministico).
    await client.query('BEGIN');
    try {
      await client.query(DELETE_CONSTELLATIONS_SQL);
      for (let offset = 0; offset < constellations.length; offset += 1000) {
        const chunk = constellations.slice(offset, offset + 1000);
        const values = chunk.map(
          (constellation, index) =>
            `($${index * 10 + 1}, $${index * 10 + 2}, $${index * 10 + 3}, ` +
            `$${index * 10 + 4}, $${index * 10 + 5}, $${index * 10 + 6}, $${index * 10 + 7}, ` +
            `$${index * 10 + 8}, $${index * 10 + 9}, $${index * 10 + 10})`,
        );
        const params: unknown[] = [];
        for (const constellation of chunk) {
          params.push(
            constellation.id,
            constellation.name,
            constellation.orgId,
            constellation.galaxyId,
            constellation.position === null ? null : constellation.position[0],
            constellation.position === null ? null : constellation.position[1],
            constellation.position === null ? null : constellation.position[2],
            constellation.memberCount,
            constellation.totalCommits,
            constellation.centralDevId,
          );
        }
        await client.query(INSERT_CONSTELLATIONS_SQL + values.join(', '), params);
      }
      await client.query(INSERT_RUN_DONE_SQL, [
        CLASSIFY_CONSTELLATIONS_STAGE,
        CLASSIFY_CONSTELLATIONS_TARGET,
        constellations.length,
        runStartedAt,
      ]);
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    }

    const withCentral = constellations.length - assembleStats.withoutCentral;
    const positioned = constellations.length - assembleStats.unpositioned;
    const withGalaxy = constellations.length - assembleStats.withoutGalaxy;

    log(
      `run concluido: ${constellations.length} constelacoes de ${orgsWithMembers} orgs ` +
        `(cortadas: ${rankStats.cut}), ${withCentral} com central, ` +
        `${positioned} posicionadas, ${withGalaxy} com galaxia (${Date.now() - startedAt}ms)`,
    );

    return {
      pages,
      memberships,
      orgsWithMembers,
      orgsWithoutMembers,
      topNOrgs: ranked.length,
      cutOrgs: rankStats.cut,
      withCentral,
      withoutCentral: assembleStats.withoutCentral,
      positioned,
      unpositioned: assembleStats.unpositioned,
      withGalaxy,
      withoutGalaxy: assembleStats.withoutGalaxy,
      constellations: constellations.length,
      elapsedMs: Date.now() - startedAt,
    };
  } finally {
    client.release();
  }
}
