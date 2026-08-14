// Derivacao de nebulosas a partir de topics de repositorio — GU-405 (L4-05).
//
// Nebulosa = trending topic / framework dentro de uma galaxia, dimensionada por
// volume de repos com a tag (SDD Secao 2). A derivacao agrupa repos por topic
// (repo_languages.topics, coletado em GU-204), conta repos e commits por topic
// DENTRO de cada galaxia e persiste as top N por galaxia em `nebulas`
// (migration 012). O writer do manifest (GU-604) le esta tabela.
//
// DECISOES CENTRAIS (brief GU-405; evidencia em GU-405/summary.md):
//
//  1. GALAXIA DO REPO = repo_languages.language (D1): a resolucao de linguagem
//     (GU-204) e a fonte da linguagem PRIMARIA do repo — nao devs.galaxy_id
//     (que e a galaxia do DEV, GU-402). Um repo com topics e linguagem NULL
//     (resolvido-sem-linguagem: 404/451/403) NAO entra em galaxia nenhuma —
//     contado em reposWithoutLanguage, nunca silencioso (regra 6). O mesmo
//     topic em galaxias diferentes gera nebulosas DIFERENTES (react em
//     TypeScript != react em JavaScript) — "top N por galaxia" so faz sentido
//     com pares (galaxy, topic), e assim o id e construido.
//
//  2. COMMITS POR TOPIC (D2): soma de commits dos repos com a tag vinda de
//     mv_repo_commits_monthly (pre-agregada mensal, SummingMergeTree) — a MESMA
//     fonte da fila de resolucao de linguagem (GU-201). sum(commits) sem filtro
//     de mes = commits publicos desde 2011-02-12 (regra inviolavel #7). Repo
//     sem linha na MV vale 0 commits (mesma convencao de mv_repo_stars).
//
//  3. CENTROIDE (D3): media das posicoes (devs.pos_*) dos devs DONOS dos repos
//     com a tag — cada repo contribui UMA vez com a posicao do owner. Um dev
//     com N repos da tag pesa N (centroide pesado por repos, igual ao volume
//     da nebulosa; deduplicar por dev exigiria memoria O(pares x devs) — fora
//     do escopo, documentado). Repos sem owner (nao sincronizado, GU-304) ou
//     com owner sem posicao (devs.pos_* NULL ate a espacializacao GU-501 rodar)
//     CONTAM na massa e nos commits, mas nao no centroide — contados em
//     reposWithoutOwner/reposUnpositioned. Centroide NULL quando nenhum repo da
//     tag tem owner posicionado — NUNCA fabricar posicao (regra 7). A
//     espacializacao (L5) roda DEPOIS da classificacao (L4): num build fresco o
//     centroide fica NULL e o writer do manifest (GU-604) decide o que fazer
//     com NULL; nos builds seguintes devs.pos_* existe do spatialize anterior.
//
//  4. RAIO E DENSIDADE (D4): raio = NEBULA_RADIUS_SCALE * cbrt(repoCount)
//     (dimensionada por VOLUME de repos com a tag — cresce sublinearmente,
//     cabe dentro da galaxia cujo raio vai com sqrt(dev_count), GU-501).
//     densidade = repoCount / repos totais da galaxia em [0,1] — a fracao da
//     galaxia que carrega a tag ("area densa dentro da galaxia", SDD Secao 2).
//     Total da galaxia = count de repo_languages.language (a mesma fonte da
//     contagem); total 0/ausente => densidade 0 (nunca dividido por zero).
//
//  5. BLOCKLIST (aceite #5): topics genericos que nao descrevem tecnologia
//     (hacktoberfest, awesome, ...) sao filtrados ANTES da contagem do top N.
//     Lista default neste arquivo (configuravel no CLI via --blocklist, que
//     SUBSTITUI a default). Comparacao case-insensitive (topics do GitHub sao
//     lowercase por convencao, mas o banco nao garante).
//
//  6. TOP N E MASSA MINIMA (aceite #3 e #6): por galaxia, topics ordenados por
//     (repoCount DESC, commitCount DESC, name ASC — tiebreak deterministico),
//     cortados nos top N (default 20; 200 galaxias x 20 = ~4000 nebulosas, o
//     volume que cabe no manifest). Topic com menos de minRepos repos (default
//     500) nao vira nebulosa. Tudo contado: topicsSeen/topicsBlocked/
//     topicsBelowMin vao para o log e o report — corte nunca silencioso.
//
//  7. SEM CURSOR (D5): varredura INTEGRA de repo_languages a cada run (keyset
//     por repo_id), resultado pequeno (~4000 linhas) substituido em transacao
//     (DELETE + INSERT atomico). Idempotente por construcao: o mesmo banco
//     produz o mesmo conteudo. pipeline_runs (stage 'classify-nebulas', target
//     'nebulas') registra running/done com rows = nebulosas emitidas — mesmo
//     contrato dos demais classificadores.
//
//  8. REGRA INVIOLAVEL #2: nenhum limiar (topN, minRepos, scale, blocklist)
//     vaza para as SQLs — elas so leem/gravam colunas. Os parametros
//     configurados chegam das opcoes do TS, nunca do SQL.
//
//  Concorrencia: single-writer (pipeline local, um processo por vez — mesma
//  premissa de todos os classificadores).

import type { ClickHouseClient } from '@clickhouse/client';
import type { PoolClient } from 'pg';
import { MV_REPO_COMMITS_MONTHLY } from '../aggregate/mv.js';
import { INSERT_RUN_DONE_SQL, INSERT_RUN_RUNNING_SQL } from './stars.js';

export { INSERT_RUN_DONE_SQL, INSERT_RUN_RUNNING_SQL };

/** Stage + target do run em pipeline_runs (chave de auditoria). */
export const CLASSIFY_NEBULAS_STAGE = 'classify-nebulas';
export const CLASSIFY_NEBULAS_TARGET = 'nebulas';

/** Tamanho da pagina da varredura de repo_languages (memoria bounded). */
export const CLASSIFY_NEBULAS_PAGE_SIZE = 50_000;

// ---------------------------------------------------------------------------
// Parametros da derivacao (decisoes 4, 5 e 6 — moram AQUI, nunca no SQL)
// ---------------------------------------------------------------------------

/** Top N topics por galaxia (aceite #3 — 200 galaxias x 20 = ~4000 nebulosas). */
export const NEBULA_TOP_N_DEFAULT = 20;
/** Massa minima de repos para uma nebulosa existir (aceite #6). */
export const NEBULA_MIN_REPOS_DEFAULT = 500;
/** Raio = scale * cbrt(repoCount) — dimensao por volume, sublinear (decisao 4). */
export const NEBULA_RADIUS_SCALE = 1.5;

/**
 * Blocklist default (aceite #5): topics que nao descrevem tecnologia. O CLI
 * pode SUBSTITUIR esta lista via --blocklist a,b,c. Comparacao sem case.
 */
export const NEBULA_BLOCKLIST_DEFAULT: readonly string[] = [
  'hacktoberfest',
  'awesome',
  'awesome-list',
  'beginner-friendly',
  'good-first-issue',
  'help-wanted',
  'documentation',
  'example',
  'examples',
  'demo',
  'tutorial',
  'learning',
  'sample',
  'samples',
];

// ---------------------------------------------------------------------------
// Pure: agregado por (galaxy, topic) + derivacao das nebulosas (decisoes 1-6)
// ---------------------------------------------------------------------------

/** Acumulador de um par (galaxy, topic) durante a varredura. */
export interface TopicAggregate {
  /** Repos com a tag na galaxia (aceite #2 — a MASSA da nebulosa). */
  repoCount: number;
  /** Soma dos commits dos repos com a tag (decisao 2). */
  commitCount: number;
  /** Soma das posicoes dos owners posicionados (decisao 3). */
  posSumX: number;
  posSumY: number;
  posSumZ: number;
  /** Repos com owner posicionado (denominador do centroide). */
  positionedRepos: number;
}

/** Nebulosa derivada (persistida em `nebulas` — contrato com o GU-604). */
export interface DerivedNebula {
  /** Slug deterministico `neb_<galaxia>_<topic>` (mesma id entre builds). */
  id: string;
  /** O topic (nome bruto). */
  name: string;
  /** O contrato do manifest exige lista; uma nebulosa = um topic. */
  tags: string[];
  /** A galaxia (linguagem) que contem o centroide. */
  galaxyId: string;
  /** Centroide das estrelas dos repos com a tag; NULL quando indisponivel. */
  position: [number, number, number] | null;
  radius: number;
  density: number;
  repoCount: number;
  commitCount: number;
}

/** Estatisticas de corte da derivacao (regra 6 — nada sai em silencio). */
export interface DeriveNebulasStats {
  /** Pares (galaxy, topic) distintos vistos ANTES de qualquer filtro. */
  topicsSeen: number;
  /** Pares barrados pela blocklist (decisao 5). */
  topicsBlocked: number;
  /** Pares com repoCount < minRepos (decisao 6). */
  topicsBelowMin: number;
}

export interface DeriveNebulasOptions {
  topN: number;
  minRepos: number;
  blocklist: ReadonlySet<string>;
}

/** Slug do id: lowercase, nao-alfanumerico vira '-', sequencias colapsadas. */
export function slugify(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
}

/**
 * Deriva as nebulosas a partir dos agregados (PURA — nenhuma I/O). Por
 * galaxia: filtra blocklist e massa minima, ordena por (repoCount DESC,
 * commitCount DESC, name ASC) e corta nos top N. O resultado e deterministico:
 * os mesmos agregados produzem as mesmas nebulosas na mesma ordem.
 */
export function deriveNebulas(
  aggregates: ReadonlyMap<string, ReadonlyMap<string, TopicAggregate>>,
  galaxyRepoTotals: ReadonlyMap<string, number>,
  options: DeriveNebulasOptions,
): { nebulas: DerivedNebula[]; stats: DeriveNebulasStats } {
  const stats: DeriveNebulasStats = { topicsSeen: 0, topicsBlocked: 0, topicsBelowMin: 0 };
  const nebulas: DerivedNebula[] = [];
  const usedIds = new Set<string>();

  for (const galaxyId of [...aggregates.keys()].sort()) {
    const topics = aggregates.get(galaxyId)!;
    const candidates: Array<{ name: string; aggregate: TopicAggregate }> = [];
    for (const [name, aggregate] of topics) {
      stats.topicsSeen += 1;
      if (options.blocklist.has(name.toLowerCase())) {
        stats.topicsBlocked += 1;
        continue;
      }
      if (aggregate.repoCount < options.minRepos) {
        stats.topicsBelowMin += 1;
        continue;
      }
      candidates.push({ name, aggregate });
    }
    candidates.sort(
      (a, b) =>
        b.aggregate.repoCount - a.aggregate.repoCount ||
        b.aggregate.commitCount - a.aggregate.commitCount ||
        a.name.localeCompare(b.name),
    );
    const galaxyTotal = galaxyRepoTotals.get(galaxyId) ?? 0;
    for (const candidate of candidates.slice(0, options.topN)) {
      const { aggregate } = candidate;
      const position: [number, number, number] | null =
        aggregate.positionedRepos > 0
          ? [
              aggregate.posSumX / aggregate.positionedRepos,
              aggregate.posSumY / aggregate.positionedRepos,
              aggregate.posSumZ / aggregate.positionedRepos,
            ]
          : null;
      let id = `neb_${slugify(galaxyId)}_${slugify(candidate.name)}`;
      let suffix = 2;
      while (usedIds.has(id)) {
        id = `neb_${slugify(galaxyId)}_${slugify(candidate.name)}-${suffix}`;
        suffix += 1;
      }
      usedIds.add(id);
      nebulas.push({
        id,
        name: candidate.name,
        tags: [candidate.name],
        galaxyId,
        position,
        radius: NEBULA_RADIUS_SCALE * Math.cbrt(aggregate.repoCount),
        density: galaxyTotal > 0 ? aggregate.repoCount / galaxyTotal : 0,
        repoCount: aggregate.repoCount,
        commitCount: aggregate.commitCount,
      });
    }
  }
  return { nebulas, stats };
}

// ---------------------------------------------------------------------------
// SQL (constantes testaveis) — NENHUM limiar de classificacao aqui (decisao 8)
// ---------------------------------------------------------------------------

/**
 * Pagina da varredura: keyset por repo_id sobre repo_languages COM topics.
 * `cardinality(topics) > 0` evita arrays vazios; linguagem NULL (resolvido-sem-
 * linguagem) chega junto e e contada fora de qualquer galaxia no TS.
 */
export const NEBULA_PAGE_SQL =
  `SELECT repo_id, language, topics ` +
  `FROM repo_languages ` +
  `WHERE repo_id > $1 AND topics IS NOT NULL AND cardinality(topics) > 0 ` +
  `ORDER BY repo_id LIMIT $2`;

/** Commits dos repos da pagina (decisao 2 — soma da historia, sem filtro de mes). */
export const NEBULA_COMMITS_SQL =
  `SELECT repo_id, sum(commits) AS commits ` +
  `FROM ${MV_REPO_COMMITS_MONTHLY} ` +
  `WHERE repo_id IN ({ids:Array(UInt32)}) ` +
  `GROUP BY repo_id`;

/** Owners dos repos da pagina (repos.owner_dev_id — decisao 3). */
export const NEBULA_OWNERS_SQL =
  `SELECT repo_id, owner_dev_id FROM repos ` +
  `WHERE repo_id = ANY($1::bigint[])`;

/**
 * Posicoes dos owners (decisao 3): so owners COMPLETOS (devs.pos_* tem que
 * estar todo preenchido — posicao parcial seria dado corrompido). Sem os tres
 * campos, o owner nao contribui ao centroide (contado em reposUnpositioned).
 */
export const NEBULA_POSITIONS_SQL =
  `SELECT dev_id, pos_x, pos_y, pos_z FROM devs ` +
  `WHERE dev_id = ANY($1::bigint[]) ` +
  `  AND pos_x IS NOT NULL AND pos_y IS NOT NULL AND pos_z IS NOT NULL`;

/** Total de repos por galaxia (decisao 4 — denominador da densidade). */
export const NEBULA_GALAXY_TOTALS_SQL =
  `SELECT language, count(*) AS total FROM repo_languages ` +
  `WHERE language IS NOT NULL GROUP BY language`;

/** Substituicao atomica (decisao 7): DELETE + INSERT na mesma transacao. */
export const DELETE_NEBULAS_SQL = `DELETE FROM nebulas`;

/**
 * INSERT multi-row (chunk de ate 1000 por statement — pg limita a 65535
 * parametros; 11 colunas x 1000 = 11000, folgado). `updated_at` cai no
 * default now().
 */
export const INSERT_NEBULAS_SQL =
  `INSERT INTO nebulas (id, name, tags, galaxy_id, pos_x, pos_y, pos_z, ` +
  `radius, density, repo_count, commit_count) VALUES `;

// ---------------------------------------------------------------------------
// Relatorio
// ---------------------------------------------------------------------------

export interface ClassifyNebulasResult {
  pages: number;
  /** Repos com topics varridos (qualquer linguagem). */
  reposWithTopics: number;
  /** Repos com topics SEM linguagem resolvida (fora de qualquer galaxia). */
  reposWithoutLanguage: number;
  /** Repos com topics sem linha em repos (owner nunca sincronizado). */
  reposWithoutOwner: number;
  /** Repos com owner mas cujo owner NAO tem posicao (nao contribuem ao centroide). */
  reposUnpositioned: number;
  /** Pares (galaxy, topic) distintos vistos. */
  topicsSeen: number;
  /** Pares barrados pela blocklist. */
  topicsBlocked: number;
  /** Pares abaixo da massa minima. */
  topicsBelowMin: number;
  /** Galaxias com pelo menos uma nebulosa emitida. */
  galaxyCount: number;
  /** Nebulosas emitidas (soma das distribuicoes == este numero). */
  nebulas: number;
  /** Nebulosas sem centroide (nenhum owner posicionado) — decisoes 3 e 7. */
  unpositionedNebulas: number;
  /** Contagens de nebulosas por galaxy_id. */
  distribution: Record<string, number>;
  elapsedMs: number;
}

/** Relatorio legivel para o CLI (contagens SEMPRE no log — regra 6). */
export function formatNebulaReport(result: ClassifyNebulasResult): string {
  const lines = [
    `classify-nebulas ok (${result.pages} paginas, ${result.elapsedMs}ms)`,
    `  repos com topics: ${result.reposWithTopics}` +
      ` (sem linguagem: ${result.reposWithoutLanguage},` +
      ` sem owner: ${result.reposWithoutOwner},` +
      ` owner sem posicao: ${result.reposUnpositioned})`,
    `  topics: ${result.topicsSeen} vistos, ${result.topicsBlocked} bloqueados,` +
      ` ${result.topicsBelowMin} abaixo da massa minima`,
    `  nebulosas: ${result.nebulas} em ${result.galaxyCount} galaxias` +
      (result.unpositionedNebulas > 0
        ? ` (sem centroide: ${result.unpositionedNebulas})`
        : ''),
  ];
  const entries = Object.entries(result.distribution).sort(
    ([aGalaxy, aCount], [bGalaxy, bCount]) => bCount - aCount || aGalaxy.localeCompare(bGalaxy),
  );
  const total = entries.reduce((sum, [, count]) => sum + count, 0);
  lines.push(`  galaxias: ${entries.map(([galaxy, count]) => `${galaxy}=${count}`).join(', ')}`);
  lines.push(`  soma galaxias: ${total} (== nebulosas: ${total === result.nebulas})`);
  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// Fluxo principal
// ---------------------------------------------------------------------------

export interface ClassifyNebulasOptions {
  clickhouse: ClickHouseClient;
  pool: {
    connect(): Promise<PoolClient>;
  };
  pageSize?: number;
  topN?: number;
  minRepos?: number;
  blocklist?: ReadonlySet<string>;
  log?: (message: string) => void;
}

/** Linha raw da pagina (JSONEachRow do pg: bigint serializa como string). */
interface NebulaPageRowRaw {
  repo_id: string | number;
  language: string | null;
  topics: string[] | null;
}

/** Linha raw da MV de commits (UInt64 serializa como string no CH). */
interface NebulaCommitRowRaw {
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
 * Deriva e persiste as nebulosas (decisoes 1-7). Idempotente e deterministico:
 * repete a varredura inteira e substitui a tabela em transacao a cada run.
 */
export async function classifyNebulas(
  options: ClassifyNebulasOptions,
): Promise<ClassifyNebulasResult> {
  const pageSize = options.pageSize ?? CLASSIFY_NEBULAS_PAGE_SIZE;
  if (!Number.isInteger(pageSize) || pageSize < 1) {
    throw new RangeError(`pageSize invalido: ${pageSize}`);
  }
  const topN = options.topN ?? NEBULA_TOP_N_DEFAULT;
  const minRepos = options.minRepos ?? NEBULA_MIN_REPOS_DEFAULT;
  const blocklist = new Set(options.blocklist ?? NEBULA_BLOCKLIST_DEFAULT);
  if (!Number.isInteger(topN) || topN < 1) {
    throw new RangeError(`topN invalido: ${topN}`);
  }
  if (!Number.isInteger(minRepos) || minRepos < 1) {
    throw new RangeError(`minRepos invalido: ${minRepos}`);
  }
  const log = options.log ?? (() => {});
  const startedAt = Date.now();
  const runStartedAt = new Date();

  const client = await options.pool.connect();
  try {
    // Totais por galaxia (decisao 4) — consulta unica antes da varredura.
    const totalsResult = await client.query<{ language: string; total: string }>(
      NEBULA_GALAXY_TOTALS_SQL,
    );
    const galaxyRepoTotals = new Map<string, number>();
    for (const row of totalsResult.rows) {
      galaxyRepoTotals.set(row.language, toPositiveInt(row.total, `total da galaxia ${row.language}`));
    }

    await client.query(INSERT_RUN_RUNNING_SQL, [
      CLASSIFY_NEBULAS_STAGE,
      CLASSIFY_NEBULAS_TARGET,
      runStartedAt,
    ]);

    const aggregates = new Map<string, Map<string, TopicAggregate>>();
    const distribution: Record<string, number> = {};
    let pages = 0;
    let reposWithTopics = 0;
    let reposWithoutLanguage = 0;
    let reposWithoutOwner = 0;
    let reposUnpositioned = 0;

    try {
      let cursor = 0;
      for (;;) {
        const pageResult = await client.query<NebulaPageRowRaw>(NEBULA_PAGE_SQL, [cursor, pageSize]);
        const rows = pageResult.rows;
        if (rows.length === 0) {
          break;
        }
        pages += 1;
        reposWithTopics += rows.length;
        cursor = Number(rows[rows.length - 1]!.repo_id);

        // Lookups batch da pagina: commits (ClickHouse) e owners (Postgres).
        const repoIds = rows.map((row) => Number(row.repo_id));
        const commitsResult = await options.clickhouse.query({
          query: NEBULA_COMMITS_SQL,
          query_params: { ids: repoIds },
          format: 'JSONEachRow',
        });
        const commitRows = await commitsResult.json<NebulaCommitRowRaw>();
        const commitsByRepo = new Map<number, number>();
        for (const row of commitRows) {
          const repoId = Number(row.repo_id);
          commitsByRepo.set(
            repoId,
            toPositiveInt(row.commits, `commits do repo ${row.repo_id}`),
          );
        }

        const ownersResult = await client.query<{ repo_id: string; owner_dev_id: string }>(
          NEBULA_OWNERS_SQL,
          [repoIds],
        );
        const ownerByRepo = new Map<number, number>();
        for (const row of ownersResult.rows) {
          ownerByRepo.set(Number(row.repo_id), toPositiveInt(row.owner_dev_id, `owner do repo ${row.repo_id}`));
        }

        // Posicoes dos owners resolvidos (so owners completos — decisao 3).
        const ownerIds = [...new Set(ownersResult.rows.map((row) => Number(row.owner_dev_id)))];
        const positionsResult = await client.query<{ dev_id: string; pos_x: number; pos_y: number; pos_z: number }>(
          NEBULA_POSITIONS_SQL,
          [ownerIds],
        );
        const positionByDev = new Map<number, { x: number; y: number; z: number }>();
        for (const row of positionsResult.rows) {
          positionByDev.set(Number(row.dev_id), { x: row.pos_x, y: row.pos_y, z: row.pos_z });
        }

        // Acumula repos com topics na galaxia da sua linguagem (decisao 1).
        for (const row of rows) {
          const repoId = Number(row.repo_id);
          const commits = commitsByRepo.get(repoId) ?? 0;
          const topics = (row.topics ?? []).filter((topic) => topic.trim() !== '');
          if (topics.length === 0) {
            continue;
          }
          if (row.language === null) {
            reposWithoutLanguage += 1;
            continue;
          }
          const ownerId = ownerByRepo.get(repoId);
          const position = ownerId === undefined ? undefined : positionByDev.get(ownerId);
          if (ownerId === undefined) {
            reposWithoutOwner += 1;
          } else if (position === undefined) {
            reposUnpositioned += 1;
          }
          const galaxyAggregates =
            aggregates.get(row.language) ?? new Map<string, TopicAggregate>();
          aggregates.set(row.language, galaxyAggregates);
          for (const topic of topics) {
            const aggregate = galaxyAggregates.get(topic) ?? {
              repoCount: 0,
              commitCount: 0,
              posSumX: 0,
              posSumY: 0,
              posSumZ: 0,
              positionedRepos: 0,
            };
            aggregate.repoCount += 1;
            aggregate.commitCount += commits;
            if (position !== undefined) {
              aggregate.posSumX += position.x;
              aggregate.posSumY += position.y;
              aggregate.posSumZ += position.z;
              aggregate.positionedRepos += 1;
            }
            galaxyAggregates.set(topic, aggregate);
          }
        }
        log(`pagina ${pages}: ${rows.length} repos (cursor ${cursor})`);
      }
    } finally {
      // Sem temp table nem cursor persistido — nada a derrubar (decisao 7).
    }

    const { nebulas, stats } = deriveNebulas(aggregates, galaxyRepoTotals, {
      topN,
      minRepos,
      blocklist,
    });

    // Substituicao atomica (decisao 7): DELETE + INSERT na mesma transacao.
    let unpositionedNebulas = 0;
    await client.query('BEGIN');
    try {
      await client.query(DELETE_NEBULAS_SQL);
      for (let offset = 0; offset < nebulas.length; offset += 1000) {
        const chunk = nebulas.slice(offset, offset + 1000);
        const values = chunk.map(
          (nebula, index) =>
            `($${index * 11 + 1}, $${index * 11 + 2}, $${index * 11 + 3}::text[], ` +
            `$${index * 11 + 4}, $${index * 11 + 5}, $${index * 11 + 6}, $${index * 11 + 7}, ` +
            `$${index * 11 + 8}, $${index * 11 + 9}, $${index * 11 + 10}, $${index * 11 + 11})`,
        );
        const params: unknown[] = [];
        for (const nebula of chunk) {
          params.push(
            nebula.id,
            nebula.name,
            nebula.tags,
            nebula.galaxyId,
            nebula.position === null ? null : nebula.position[0],
            nebula.position === null ? null : nebula.position[1],
            nebula.position === null ? null : nebula.position[2],
            nebula.radius,
            nebula.density,
            nebula.repoCount,
            nebula.commitCount,
          );
          if (nebula.position === null) {
            unpositionedNebulas += 1;
          }
        }
        await client.query(INSERT_NEBULAS_SQL + values.join(', '), params);
      }
      await client.query(INSERT_RUN_DONE_SQL, [
        CLASSIFY_NEBULAS_STAGE,
        CLASSIFY_NEBULAS_TARGET,
        nebulas.length,
        runStartedAt,
      ]);
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    }

    // Distribuicao por galaxia (estado-ALVO das nebulosas emitidas).
    for (const nebula of nebulas) {
      distribution[nebula.galaxyId] = (distribution[nebula.galaxyId] ?? 0) + 1;
    }

    log(
      `run concluido: ${nebulas.length} nebulosas em ${distribution ? Object.keys(distribution).length : 0} ` +
        `galaxias, ${stats.topicsSeen} topics vistos (${stats.topicsBlocked} bloqueados, ` +
        `${stats.topicsBelowMin} abaixo da massa), ${unpositionedNebulas} sem centroide ` +
        `(${Date.now() - startedAt}ms)`,
    );

    return {
      pages,
      reposWithTopics,
      reposWithoutLanguage,
      reposWithoutOwner,
      reposUnpositioned,
      topicsSeen: stats.topicsSeen,
      topicsBlocked: stats.topicsBlocked,
      topicsBelowMin: stats.topicsBelowMin,
      galaxyCount: Object.keys(distribution).length,
      nebulas: nebulas.length,
      unpositionedNebulas,
      distribution,
      elapsedMs: Date.now() - startedAt,
    };
  } finally {
    client.release();
  }
}