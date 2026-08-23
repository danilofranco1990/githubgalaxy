// Atribuicao de galaxia (linguagem) — GU-402 (L4-02).
//
// Junta mv_dev_language_monthly (ClickHouse) com repo_languages (Postgres) para
// obter commits por linguagem por dev, aplica a regra da Fase 3 do
// ADR-20260728-atribuicao-de-linguagem e grava devs.galaxy_id +
// devs.languages_percentages (migration 009). O relatorio de distribuicao por
// galaxia e logado e retornado (aceite #7).
//
// REGRA INVIOLAVEL #2 (CLAUDE.md): os limiares de classificacao vivem em
// packages/schema/src/classification.ts e em lugar nenhum mais — MAS os
// limiares 60%/40% da ATRIBUICAO DE GALAXIA sao desta task (decisao GU-402-D6)
// e moram EXCLUSIVAMENTE neste arquivo, na funcao pura `assignGalaxy`. Nenhum
// limiar (nem 60, nem 40, nem 0.6/0.4) vaza para SQL, shader ou outro modulo.
// `classification.ts` (cor/brilho) NAO foi tocado.
//
// DECISOES CENTRAIS (brief GU-402 D1-D8; evidencia em
// docs/progress/github-universe/GU-402/summary.md):
//
//  1. REGRA PURA (D1/D6): `assignGalaxy(commitsByLanguage, resolvedCommits,
//     topStarsRepos)` decide com aritmetica INTEIRA de fracao
//     (commits * 5 > total * 3  <=>  pct > 3/5 = 0.6;  commits * 5 > total * 2
//     <=>  pct > 2/5 = 0.4) — comparar floats de 0.6/0.4 e instavel (0.6 nao e
//     exato em binario e a divisao pode arredondar para cima da fronteira
//     exata: 6/10 viraria dominante em silencio; 4/10 viraria "> 40%"). As
//     fronteiras EXATAS (60%, 40%) NAO contam — testes de fronteira assertam.
//     Limiares como constantes nomeadas (nunca literais soltos). 'unknown'
//     quando o dev nao tem NENHUM repo com linguagem resolvida.
//     devs.galaxy_id e TEXT livre (decisao GU-301): guarda o nome bruto da
//     linguagem ('TypeScript', 'Go'...), 'unknown' ou 'mixed' — o mapeamento
//     para as 12 chaves da paleta (GALAXY_COLORS) e do manifest writer
//     (GU-501/GU-604), nao desta task.
//
//  2. EMPATE DO TIEBREAK (D2): topStarsRepos e o CONJUNTO de repos RESOLVIDOS
//     do dev empatados no maximo de stars (mv_repo_stars). Linguagens
//     diferentes no conjunto -> 'mixed'; mesma linguagem -> essa linguagem.
//     Repo sem linha em mv_repo_stars vale 0 stars (nunca erro). A decisao do
//     empate mora na funcao pura (D6) — o chamador so agrupa.
//
//  3. PERCENTAGENS (D3): languages_percentages (JSONB) = linguagem -> fracao
//     em [0,1] dos commits resolvidos, arredondada a 4 casas pelo metodo do
//     MAIOR RESTO (a soma armazenada e EXATAMENTE 1.0 — "soma = 1.0" literal
//     do D3; arredondar cada fracao independente deixaria 1/3+1/3+1/3 =
//     0.9999). Gravado para TODO dev com pelo menos um repo resolvido
//     (dominante, tiebreak e zona mista); NULL para 'unknown'. Percentual e
//     calculado SOBRE os commits resolvidos (aceite #3) — repos sem linguagem
//     resolvida pesam zero no denominador.
//
//  4. FLUXO DE LEITURA cross-DB (D4, padrao sync-repos GU-304): pagina no
//     ClickHouse com keyset na chave (actor_id, repo_id) da MV, batch lookup
//     no Postgres (repo_languages) e stars em mv_repo_stars (ClickHouse, IN
//     batch) — fonte literal da ADR Fase 3 ("mv_repo_stars") e mais COMPLETA
//     que repos do Postgres: repos com owner nao resolvido
//     (repos_sync_unresolved, GU-304) NAO existem em repos e sumiriam do
//     tiebreak em silencio; a MV cobre todo repo com evento. Os lookups dao-se
//     no MOMENTO DO FLUSH (e nao por pagina): o acumulador de um dev atravessa
//     paginas e os repos dele so estao completos no flush.
//
//  5. ACUMULADOR POR DEV ATRAVESSA PAGINAS (D4 — o ponto sutil): o ORDER BY
//     (actor_id, repo_id) corta paginas NO MEIO de um dev (dev com muitos
//     repos). O cursor PERSISTIDO e o ultimo actor_id COMPLETO (flushado); a
//     posicao da proxima pagina, porem, e COMPOSTA (actor, repo) — exatamente
//     apos o prefixo ja acumulado do dev pendurado (ver GALAXY_PAGE_SQL). O
//     acumulador do dev pendurado sobrevive de pagina em pagina e o flush so
//     acontece quando um actor_id DIFERENTE aparece (ou no fim do run). O
//     filtro `repo_id > maxRepoId` do acumulador vira salvaguarda (a query ja
//     nunca devolve prefixo acumulado) contra bordas de retomada. Sem a
//     posicao composta, um dev com linhas suficientes para encher a pagina
//     inteira NUNCA seria flushado (cursor parado, actor diferente nunca
//     chega) — pagina identica para sempre, loop infinito medido em teste.
//
//  6. RETOMADA (D4, mesmo ciclo do classifyStars GU-401): run anterior
//     'running'/'error' => retoma do cursor (ultimo actor COMPLETO, nunca o
//     pendurado — o pendurado do run morto nunca foi flushado, entao a
//     re-leitura dele e segura); 'done'/primeiro run => varredura do zero
//     (dados podem ter mudado; reclassificar e idempotente). Checkpoint por
//     pagina em sync_cursors (stage 'classify-galaxies'). UPDATEs sao
//     deterministicos: um dev re-flushado apos crash produz o MESMO valor
//     (idempotencia garantida, como no GU-401).
//
//  7. VARREDURA FINAL (D5): devs sem NENHUMA linha na MV (zero commits no
//     universo — ex. membros de org sincronizados sem push) nunca aparecem no
//     streaming. Ao fim do run, UPDATE em devs marcando 'unknown' (com
//     languages_percentages = NULL) para galaxy_id IS NULL E dev_id fora dos
//     flushados do run. A lista de flushados vive numa TEMP table da sessao do
//     processador (galaxy_processed): com 30M de devs, um ARRAY de parametro
//     com todos os ids (~240MB) estoura memoria e um stage persistente exigiria
//     migration nova (fora do escopo — o brief manda 009 so com o JSONB). A
//     condicao `galaxy_id IS NULL` protege a retomada: devs flushados no run
//     morto ja tem galaxia setada e nunca sao varridos. A varredura DISTINGUE
//     'unknown por varredura' (sweptUnknown, separado no relatorio) dos devs
//     processados no streaming (regra 6 — nada silencioso).
//
//  8. HONESTIDADE (regra 6): cada dev flushado e comparado com o estado
//     corrente (leitura batch de devs.galaxy_id + languages_percentages no
//     flush); changed vira UPDATE zipped via unnest, unchanged nao e
//     reescrito. Distribuicao por galaxia = estado-ALVO dos devs varridos
//     (soma == scanned, D8), logada e retornada; sweptUnknown em linha propria.
//     Devs do streaming SEM linha em devs (opt-out/deletados) sao contados e
//     logados em missingInDevs — nunca silenciosos.
//
//  9. REGISTRO em pipeline_runs (stage 'classify-galaxies', target 'devs'):
//     status 'running' no inicio e 'done' com rows=scanned ao fim — mesmo
//     contrato de auditoria do sync (GU-303) e do classifyStars (GU-401).
//
//  Concorrencia: single-writer (pipeline local, um processo por vez — mesma
//  premissa dos syncs e do classifyStars).

import { randomUUID } from 'node:crypto';
import type { ClickHouseClient } from '@clickhouse/client';
import type { PoolClient } from 'pg';
import { MV_DEV_LANGUAGE_MONTHLY, MV_REPO_STARS } from '../aggregate/mv.js';
import { getLastRunStatus, getSyncCursor, setSyncCursor } from '../aggregate/sync-devs.js';

/** Stage + target do run em pipeline_runs (e chave do cursor em sync_cursors). */
export const CLASSIFY_GALAXIES_STAGE = 'classify-galaxies';
export const CLASSIFY_GALAXIES_TARGET = 'devs';

/** Tamanho da pagina de leitura (memoria por pagina fica bounded; 50k default). */
export const CLASSIFY_GALAXIES_PAGE_SIZE = 50_000;

/** Maximo u32: com `pending = null`, (actor, MAX) comeca depois do actor COMPLETO. */
export const MAX_U32 = 4_294_967_295;

/** Nome da temp table da varredura final (decisao 7). */
export const PROCESSED_TEMP_TABLE = 'galaxy_processed';

// ---------------------------------------------------------------------------
// Limiares da atribuicao de galaxia (decisao 1 — UNICA fonte, este arquivo)
// ---------------------------------------------------------------------------

/** Sentinela: dev sem NENHUM repo com linguagem resolvida (ADR Fase 3). */
export const GALAXY_UNKNOWN = 'unknown';
/** Sentinela: zona mista (SDD Secao 6 / ADR Fase 3). */
export const GALAXY_MIXED = 'mixed';

/**
 * Limiar de dominancia: linguagem_A > 60% dos commits resolvidos => galaxia A.
 * Comparacao inteira: commits * 5 > total * 3  <=>  pct > 3/5 (0.6). A fronteira
 * EXATA (6/10 = 60%) NAO domina — o teste de fronteira asserta isso.
 */
export const GALAXY_DOMINANT_FRACTION = { numerator: 3, denominator: 5 } as const;

/**
 * Limiar da "nenhuma linguagem > 40%": se TODA linguagem tem pct <= 40%, decide
 * o repo com mais stars. Comparacao inteira: commits * 5 > total * 2  <=>  pct
 * > 2/5 (0.4). A fronteira EXATA (4/10 = 40%) conta como "nenhuma > 40%".
 */
export const GALAXY_NO_MAJORITY_FRACTION = { numerator: 2, denominator: 5 } as const;

// ---------------------------------------------------------------------------
// Pure: atribuicao de galaxia (decisoes 1, 2 e 3)
// ---------------------------------------------------------------------------

/** Repo resolvido empatado no maximo de stars do dev (conjunto do tiebreak). */
export interface TopStarsRepo {
  language: string;
  stars: number;
}

/** Resultado da funcao pura: galaxia + percentuais para o halo cromatico. */
export interface GalaxyAssignment {
  /** Nome bruto da linguagem, 'unknown' ou 'mixed' (decisao 1). */
  galaxyId: string;
  /**
   * linguagem -> fracao em [0,1] dos commits resolvidos (soma exata 1.0 a 4
   * casas, metodo do maior resto). NULL apenas para 'unknown' (D3).
   */
  languagesPercentages: Record<string, number> | null;
}

/**
 * Fracao dos commits resolvidos a 4 casas, pelo metodo do MAIOR RESTO: o piso
 * de cada fracao (em unidades de 1e-4) e distribuido aos maiores restos
 * fracionarios, para a soma armazenada ser EXATAMENTE 1.0 (D3). `total` > 0
 * sempre que chamada (garantido pelo chamador: resolvedCommits > 0).
 */
export function computePercentages(
  commitsByLanguage: ReadonlyMap<string, number>,
  total: number,
): Record<string, number> {
  const entries = [...commitsByLanguage.entries()].map(([language, commits]) => ({
    language,
    exactInUnits: (commits * 10_000) / total,
  }));
  const scaled = entries.map((entry) => ({
    language: entry.language,
    value: Math.floor(entry.exactInUnits),
  }));
  // Unidades de 1e-4 restantes ate 10000 (1.0), distribuidas aos maiores restos.
  let remainder = 10_000 - scaled.reduce((sum, entry) => sum + entry.value, 0);
  const byRemainder = entries
    .map((entry, index) => ({ index, fraction: entry.exactInUnits - Math.floor(entry.exactInUnits) }))
    .sort((a, b) => b.fraction - a.fraction);
  for (const { index } of byRemainder) {
    if (remainder <= 0) {
      break;
    }
    scaled[index]!.value += 1;
    remainder -= 1;
  }
  const result: Record<string, number> = {};
  for (const entry of scaled) {
    result[entry.language] = entry.value / 10_000;
  }
  return result;
}

/**
 * Regra da Fase 3 do ADR-atribuicao-de-linguagem (decisoes 1-3). PURA: nenhum
 * SQL, nenhuma I/O — os limiares moram aqui e em lugar nenhum mais.
 *
 * `topStarsRepos` e o conjunto de repos RESOLVIDOS do dev empatados no maximo
 * de stars (o chamador agrupa; a decisao do empate e aqui). Nao-vazio sempre
 * que resolvedCommits > 0 (todo repo resolvido e candidato; defensivamente,
 * vazio cai em 'mixed' — impossivel pelo chamador, testado como invariancia).
 */
export function assignGalaxy(
  commitsByLanguage: ReadonlyMap<string, number>,
  resolvedCommits: number,
  topStarsRepos: readonly TopStarsRepo[],
): GalaxyAssignment {
  if (resolvedCommits <= 0) {
    return { galaxyId: GALAXY_UNKNOWN, languagesPercentages: null };
  }
  const percentages = computePercentages(commitsByLanguage, resolvedCommits);

  // Dominante: alguma linguagem com pct > 60%. No maximo UMA passa de 60% da
  // soma (a soma e 100%) — iterar a ordem do Map e determinista por construcao.
  const { numerator: dominantNum, denominator: dominantDen } = GALAXY_DOMINANT_FRACTION;
  for (const [language, commits] of commitsByLanguage) {
    if (commits * dominantDen > resolvedCommits * dominantNum) {
      return { galaxyId: language, languagesPercentages: percentages };
    }
  }

  // Nenhuma linguagem > 40%: decide o repo com mais stars (mv_repo_stars).
  const { numerator: majorityNum, denominator: majorityDen } = GALAXY_NO_MAJORITY_FRACTION;
  const noneAbove40 = [...commitsByLanguage.values()].every(
    (commits) => commits * majorityDen <= resolvedCommits * majorityNum,
  );
  if (noneAbove40) {
    const tieLanguages = new Set(topStarsRepos.map((repo) => repo.language));
    if (tieLanguages.size === 1) {
      return { galaxyId: topStarsRepos[0]!.language, languagesPercentages: percentages };
    }
    return { galaxyId: GALAXY_MIXED, languagesPercentages: percentages };
  }

  // Alguma > 40% (sem nenhuma > 60%): zona mista (SDD Secao 6 / ADR Fase 3).
  return { galaxyId: GALAXY_MIXED, languagesPercentages: percentages };
}

// ---------------------------------------------------------------------------
// Fronteira de dominio: linhas do ClickHouse -> numeros seguros
// ---------------------------------------------------------------------------

/** Linha raw da pagina da MV (JSONEachRow: UInt32/64 serializam como string). */
export interface GalaxyPageRowRaw {
  actor_id: string | number;
  repo_id: string | number;
  commits: string | number;
}

/** Fronteira de dominio da pagina (u32 em 1..4294967295) — exportada para os
 *  testes de fronteira unitarios (mesmo contrato do normalizeClassifyRow do
 *  classifyStars): linha corrompida ABORTA o build, nunca inventa metrica. */
export function toU32(value: string | number, field: string): number {
  const number = typeof value === 'string' ? Number(value) : value;
  if (!Number.isInteger(number) || number < 1 || number > 4_294_967_295) {
    throw new TypeError(
      `valor corrompido em ${field}: ${JSON.stringify(value)} ` +
        '(esperado u32 em 1..4294967295) — build abortado, nunca metrica inventada',
    );
  }
  return number;
}

/** Fronteira de dominio de contagens (inteiro seguro >= 0) — ver toU32. */
export function toSafeNonNegativeInteger(value: string | number, field: string): number {
  const number = typeof value === 'string' ? Number(value) : value;
  if (!Number.isSafeInteger(number) || number < 0) {
    throw new TypeError(
      `valor corrompido em ${field}: ${JSON.stringify(value)} ` +
        '(esperado inteiro seguro >= 0) — build abortado, nunca metrica inventada',
    );
  }
  return number;
}

// ---------------------------------------------------------------------------
// SQL (constantes testaveis) — NENHUM limiar de classificacao aqui
// ---------------------------------------------------------------------------

/**
 * Pagina do keyset COMPOSTO sobre a MV: posicao (cursorActor, cursorRepo).
 * SummingMergeTree exige sum(commits) com GROUP BY (actor_id, repo_id) —
 * colapsa os meses do par.
 *
 * DESVIO DO BRIEF (justificado na evidencia GU-402): o brief prescreve
 * `WHERE actor_id > {cursor}` (chave simples). Isso LOOPA quando um dev tem
 * linhas suficientes para preencher a pagina inteira: o cursor so avanca com o
 * flush do dev pendurado, o flush so acontece ao ver um actor DIFERENTE, e o
 * actor diferente nunca chega (a pagina inteira e re-leitura do mesmo dev,
 * toda descartada pelo acumulador) — pagina identica para sempre. Com a
 * posicao composta, a proxima pagina comeca exatamente depois do prefixo ja
 * acumulado do dev pendurado: progresso garantido a cada pagina. A clausula
 * OR sao dois ranges disjuntos da ordering key (actor_id > X; actor_id = X e
 * repo_id > Y) — o KeyCondition do ClickHouse extrai ranges de OR sobre
 * colunas de indice. `cursorRepo = 4294967295` (max u32) com `pending = null`
 * equivale ao `actor_id > cursor` do brief (repositorio > max e vazio).
 */
export const GALAXY_PAGE_SQL =
  `SELECT actor_id, repo_id, sum(commits) AS commits ` +
  `FROM ${MV_DEV_LANGUAGE_MONTHLY} ` +
  `WHERE actor_id > {cursorActor:UInt32} ` +
  `   OR (actor_id = {cursorActor:UInt32} AND repo_id > {cursorRepo:UInt32}) ` +
  `GROUP BY actor_id, repo_id ` +
  `ORDER BY actor_id, repo_id ` +
  `LIMIT {pageSize:UInt32}`;

/** Linguagem resolvida do cache permanente (language IS NOT NULL = resolvida;
 *  NULL = resolvido-sem-linguagem (404/451/403) — nao entra na conta). */
export const RESOLVED_LANGUAGES_SQL =
  `SELECT repo_id, language FROM repo_languages ` +
  `WHERE repo_id = ANY($1::bigint[]) AND language IS NOT NULL`;

/** Stars dos repos (fonte literal da ADR Fase 3: mv_repo_stars). */
export const STARS_SQL =
  `SELECT repo_id, sum(stars) AS stars ` +
  `FROM ${MV_REPO_STARS} ` +
  `WHERE repo_id IN ({ids:Array(UInt32)}) ` +
  `GROUP BY repo_id`;

/** Estado corrente dos devs flushados (para changed/unchanged). */
export const CURRENT_DEV_VALUES_SQL =
  `SELECT dev_id, galaxy_id, languages_percentages::text AS languages_percentages ` +
  `FROM devs ` +
  `WHERE dev_id = ANY($1::bigint[])`;

/** Delta do flush -> UPDATE zipped via unnest (arrays de tamanho igual). */
export const UPDATE_GALAXY_SQL = `
UPDATE devs
SET galaxy_id = u.galaxy_id,
    languages_percentages = u.languages_percentages,
    updated_at = now()
FROM (
  SELECT unnest($1::bigint[]) AS dev_id,
         unnest($2::text[]) AS galaxy_id,
         unnest($3::jsonb[]) AS languages_percentages
) AS u
WHERE devs.dev_id = u.dev_id`;

/** Temp table da varredura final (decisao 7 — so a sessao do processador). */
export const CREATE_PROCESSED_TEMP_SQL = `
CREATE TEMP TABLE ${PROCESSED_TEMP_TABLE} (dev_id BIGINT PRIMARY KEY)`;

/** Devs flushados no run (a varredura final nunca os re-marca). */
export const INSERT_PROCESSED_TEMP_SQL = `
INSERT INTO ${PROCESSED_TEMP_TABLE} (dev_id)
SELECT unnest($1::bigint[])
ON CONFLICT DO NOTHING`;

/** Varredura final: devs sem linha na MV (nunca vistos no streaming) e sem
 *  galaxia -> 'unknown'. `galaxy_id IS NULL` protege retomadas (D5/decisao 7). */
export const SWEEP_UNKNOWN_SQL = `
UPDATE devs d
SET galaxy_id = 'unknown',
    languages_percentages = NULL,
    updated_at = now()
WHERE d.galaxy_id IS NULL
  AND NOT EXISTS (SELECT 1 FROM ${PROCESSED_TEMP_TABLE} p WHERE p.dev_id = d.dev_id)`;

/** Abertura/fechamento do run em pipeline_runs: mesmas constantes do
 *  classifyStars (GU-401) — SQL identico, uma unica fonte. */
import { INSERT_RUN_DONE_SQL, INSERT_RUN_RUNNING_SQL } from './stars.js';
export { INSERT_RUN_DONE_SQL, INSERT_RUN_RUNNING_SQL };

// ---------------------------------------------------------------------------
// Distribuicao e relatorio
// ---------------------------------------------------------------------------

export interface GalaxyDistribution {
  /** Contagens por galaxy_id (TEXT livre — chaves dinamicas, nao tupla). */
  byGalaxy: Record<string, number>;
}

export function emptyGalaxyDistribution(): GalaxyDistribution {
  return { byGalaxy: {} };
}

export interface ClassifyGalaxiesResult {
  /** Devs flushados no streaming (cada flush = um dev atribuido). */
  scanned: number;
  /** Linhas gravadas (galaxia ou percentuais diferentes do estado corrente). */
  changed: number;
  /** Linhas que ja estavam corretas (nao reescritas). */
  unchanged: number;
  /** Devs sem linha na MV marcados 'unknown' pela varredura final (D5). */
  sweptUnknown: number;
  /** Devs do streaming sem linha em devs (opt-out/deletados) — logados. */
  missingInDevs: number;
  pages: number;
  /** Ultimo actor_id COMPLETO processado (retomada futura — D4/decisao 5). */
  lastCursor: number;
  /** Cursor no inicio do run (0 = varredura do zero). */
  resumedFrom: number;
  /** Estado-ALVO dos devs varridos no streaming (soma == scanned, D8). */
  distribution: GalaxyDistribution;
  elapsedMs: number;
}

/** JSON canonico (chaves ordenadas): compara percentuais gravados com novos. */
export function canonicalJson(value: Record<string, number>): string {
  const sorted: Record<string, number> = {};
  for (const key of Object.keys(value).sort()) {
    sorted[key] = value[key]!;
  }
  return JSON.stringify(sorted);
}

/** Relatorio legivel para o CLI (contagens SEMPRE no log — regra 6). */
export function formatGalaxyReport(result: ClassifyGalaxiesResult): string {
  const lines = [
    `classify-galaxies ok (${result.pages} paginas, ${result.elapsedMs}ms)`,
    `  devs: ${result.scanned} varridos (${result.changed} alterados, ${result.unchanged} ja corretos)`,
    `  varredura final: ${result.sweptUnknown} devs sem linha na MV -> ${GALAXY_UNKNOWN}`,
  ];
  if (result.missingInDevs > 0) {
    lines.push(
      `  aviso: ${result.missingInDevs} devs do streaming sem linha em devs ` +
        '(opt-out/deletados? — contados, nunca silenciosos)',
    );
  }
  const entries = Object.entries(result.distribution.byGalaxy).sort(
    ([aGalaxy, aCount], [bGalaxy, bCount]) => bCount - aCount || aGalaxy.localeCompare(bGalaxy),
  );
  const total = entries.reduce((sum, [, count]) => sum + count, 0);
  lines.push(`  galaxias: ${entries.map(([galaxy, count]) => `${galaxy}=${count}`).join(', ')}`);
  lines.push(`  soma galaxias: ${total} (== scanned: ${total === result.scanned})`);
  lines.push(`  cursor: ${result.lastCursor} (retomada de ${result.resumedFrom})`);
  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// Fluxo principal
// ---------------------------------------------------------------------------

export interface ClassifyGalaxiesOptions {
  clickhouse: ClickHouseClient;
  pool: {
    connect(): Promise<PoolClient>;
  };
  pageSize?: number;
  log?: (message: string) => void;
}

interface PendingDev {
  actorId: number;
  repos: Array<{ repoId: number; commits: number }>;
  /** Maior repo_id ja acumulado: re-leituras com repo_id <= max ja contam. */
  maxRepoId: number;
}

/**
 * Atribui galaxia a TODO dev com commits no universo (decisoes 4-8).
 * Idempotente (reclassifica e reporta changed/unchanged) e retomavel pelo
 * cursor persistido do ultimo actor COMPLETO (decisoes 5 e 6).
 */
export async function classifyGalaxies(
  options: ClassifyGalaxiesOptions,
): Promise<ClassifyGalaxiesResult> {
  const pageSize = options.pageSize ?? CLASSIFY_GALAXIES_PAGE_SIZE;
  if (!Number.isInteger(pageSize) || pageSize < 1) {
    throw new RangeError(`pageSize invalido: ${pageSize}`);
  }
  const log = options.log ?? (() => {});
  const startedAt = Date.now();
  const runStartedAt = new Date();

  const client = await options.pool.connect();
  try {
    const cursorRow = await getSyncCursor(client, CLASSIFY_GALAXIES_STAGE);
    const lastRunStatus = await getLastRunStatus(
      client,
      CLASSIFY_GALAXIES_STAGE,
      CLASSIFY_GALAXIES_TARGET,
    );

    // Ciclo do cursor (decisao 6): run interrompido => retoma do cursor
    // (ultimo actor COMPLETO); 'done'/primeiro run => varredura do zero.
    let lastCompletedCursor = 0;
    let resumedFrom = 0;
    if ((lastRunStatus === 'running' || lastRunStatus === 'error') && cursorRow !== null) {
      lastCompletedCursor = cursorRow.cursorValue;
      resumedFrom = lastCompletedCursor;
      log(`retomando do cursor ${resumedFrom} (run anterior ${lastRunStatus})`);
    } else {
      log(
        `varredura do zero (${lastRunStatus === 'done' ? 'run anterior concluido' : 'primeiro run'})`,
      );
    }
    const scanId = randomUUID();

    // Posicao da proxima pagina (decisao 5): com pending = null comeca logo
    // depois do ultimo actor COMPLETO (repo max = skip completo do actor);
    // com pending, exatamente apos o prefixo ja acumulado dele.
    let queryActor = lastCompletedCursor;
    let queryRepo = MAX_U32;

    await client.query(INSERT_RUN_RUNNING_SQL, [
      CLASSIFY_GALAXIES_STAGE,
      CLASSIFY_GALAXIES_TARGET,
      runStartedAt,
    ]);
    await client.query(CREATE_PROCESSED_TEMP_SQL);

    let scanned = 0;
    let changed = 0;
    let unchanged = 0;
    let missingInDevs = 0;
    let pages = 0;
    const distribution = emptyGalaxyDistribution();
    let pending: PendingDev | null = null;

    let sweptUnknown = 0;
    try {
      for (;;) {
        const pageResult = await options.clickhouse.query({
          query: GALAXY_PAGE_SQL,
          query_params: { cursorActor: queryActor, cursorRepo: queryRepo, pageSize },
          format: 'JSONEachRow',
        });
        const rows = await pageResult.json<GalaxyPageRowRaw>();
        // Pagina vazia = fim da fonte: flush do dev pendurado (decisao 5) e
        // cursor fecha no ultimo actor COMPLETO do run inteiro.
        if (rows.length === 0) {
          if (pending !== null) {
            const pageCounters = await flushDevs(client, options, log, distribution, [
              { devId: pending.actorId, pending },
            ]);
            scanned += pageCounters.scanned;
            changed += pageCounters.changed;
            unchanged += pageCounters.unchanged;
            missingInDevs += pageCounters.missingInDevs;
            lastCompletedCursor = Math.max(lastCompletedCursor, pending.actorId);
            pending = null;
          }
          break;
        }
        pages += 1;

        // Acumula por actor; actor diferente => flush do anterior (decisao 5).
        const flushed: Array<{ devId: number; pending: PendingDev }> = [];
        for (const raw of rows) {
          const actorId = toU32(raw.actor_id, 'actor_id');
          const repoId = toU32(raw.repo_id, 'repo_id');
          const commits = toSafeNonNegativeInteger(
            raw.commits,
            `commits do dev ${actorId} repo ${repoId}`,
          );
          if (pending !== null && actorId !== pending.actorId) {
            flushed.push({ devId: pending.actorId, pending });
            lastCompletedCursor = Math.max(lastCompletedCursor, pending.actorId);
            pending = null;
          }
          if (pending === null) {
            pending = { actorId, repos: [], maxRepoId: 0 };
          }
          if (repoId > pending.maxRepoId) {
            pending.repos.push({ repoId, commits });
            pending.maxRepoId = repoId;
          }
        }

        // Posicao da proxima pagina (decisao 5): com dev pendurado, exatamente
        // apos o prefixo dele ja acumulado (maxRepoId) — progresso garantido a
        // cada pagina, mesmo com um dev enchendo paginas inteiras; sem
        // pendurado (ultima linha = actor COMPLETO), logo apos o cursor.
        if (pending !== null) {
          queryActor = pending.actorId;
          queryRepo = pending.maxRepoId;
        } else {
          queryActor = lastCompletedCursor;
          queryRepo = MAX_U32;
        }

        if (flushed.length > 0) {
          const pageCounters = await flushDevs(client, options, log, distribution, flushed);
          scanned += pageCounters.scanned;
          changed += pageCounters.changed;
          unchanged += pageCounters.unchanged;
          missingInDevs += pageCounters.missingInDevs;
        }

        // Checkpoint por pagina: cursor = ultimo actor COMPLETO — o pendurado
        // nao avanca (decisao 5: a retomada o re-le do zero, nunca flushado).
        await setSyncCursor(client, CLASSIFY_GALAXIES_STAGE, lastCompletedCursor, scanId);
        log(
          `pagina ${pages}: ${rows.length} linhas (${scanned} devs acumulados, ` +
            `${changed} alterados, ${unchanged} corretos), cursor ${lastCompletedCursor}`,
        );
      }
      // Varredura final (decisao 7) DENTRO do try: precisa da temp table viva
      // (o finally a derruba; um run com erro nao varre nada).
      const sweepResult = await client.query(SWEEP_UNKNOWN_SQL);
      sweptUnknown = sweepResult.rowCount ?? 0;
    } finally {
      await client.query(`DROP TABLE IF EXISTS ${PROCESSED_TEMP_TABLE}`);
    }

    if (sweptUnknown > 0) {
      log(`${sweptUnknown} devs sem linha na MV marcados como 'unknown' (varredura final)`);
    }

    await client.query(INSERT_RUN_DONE_SQL, [
      CLASSIFY_GALAXIES_STAGE,
      CLASSIFY_GALAXIES_TARGET,
      scanned,
      runStartedAt,
    ]);
    log(
      `run concluido: ${scanned} varridos, ${changed} alterados, ${unchanged} ja corretos, ` +
        `${sweptUnknown} varridos-unknown (${Date.now() - startedAt}ms)`,
    );

    return {
      scanned,
      changed,
      unchanged,
      sweptUnknown,
      missingInDevs,
      pages,
      lastCursor: lastCompletedCursor,
      resumedFrom,
      distribution,
      elapsedMs: Date.now() - startedAt,
    };
  } finally {
    client.release();
  }
}

// ---------------------------------------------------------------------------
// Flush (decisoes 2, 3 e 8 — lookups batch no momento do flush, decisao 4)
// ---------------------------------------------------------------------------

interface FlushCounters {
  scanned: number;
  changed: number;
  unchanged: number;
  missingInDevs: number;
}

/**
 * Decide e grava os devs flushados (batch): agrupa os repos acumulados,
 * resolve linguagens (Postgres) e stars (ClickHouse) dos repos do lote,
 * classifica cada dev pela funcao pura, compara com o estado corrente
 * (changed/unchanged) e aplica o delta num unico UPDATE zipped. Todos os
 * flushados entram na temp table da varredura final (mesmo os unchanged).
 */
async function flushDevs(
  client: PoolClient,
  options: ClassifyGalaxiesOptions,
  log: (message: string) => void,
  distribution: GalaxyDistribution,
  devs: Array<{ devId: number; pending: PendingDev }>,
): Promise<FlushCounters> {
  const counters: FlushCounters = { scanned: 0, changed: 0, unchanged: 0, missingInDevs: 0 };
  if (devs.length === 0) {
    return counters;
  }

  // Lookups batch do lote (decisao 4): linguagens no Postgres, stars no CH.
  const repoIds = [...new Set(devs.flatMap((dev) => dev.pending.repos.map((repo) => repo.repoId)))];
  const languages = await resolveLanguages(client, repoIds);
  const starsById = await resolveStars(options.clickhouse, repoIds);

  // Estado corrente dos devs (changed/unchanged — decisao 8).
  const currentResult = await client.query<{
    dev_id: string;
    galaxy_id: string | null;
    languages_percentages: string | null;
  }>(CURRENT_DEV_VALUES_SQL, [devs.map((dev) => dev.devId)]);
  const currentById = new Map<
    number,
    { galaxyId: string | null; languagesPercentagesText: string | null }
  >();
  for (const row of currentResult.rows) {
    currentById.set(Number(row.dev_id), {
      galaxyId: row.galaxy_id,
      languagesPercentagesText: row.languages_percentages,
    });
  }

  const changedDevIds: number[] = [];
  const galaxyIds: string[] = [];
  const percentagesJson: Array<string | null> = [];
  const processedDevIds: number[] = [];

  for (const { devId, pending } of devs) {
    counters.scanned += 1;
    processedDevIds.push(devId);

    // Agrupa commits por linguagem SOBRE repos resolvidos (aceite #3). Repos
    // sem linguagem resolvida pesam zero no denominador.
    const commitsByLanguage = new Map<string, number>();
    let resolvedCommits = 0;
    const resolvedRepos: Array<{ language: string; stars: number }> = [];
    for (const repo of pending.repos) {
      const language = languages.get(repo.repoId);
      if (language === undefined) {
        continue;
      }
      commitsByLanguage.set(language, (commitsByLanguage.get(language) ?? 0) + repo.commits);
      resolvedCommits += repo.commits;
      resolvedRepos.push({ language, stars: starsById.get(repo.repoId) ?? 0 });
    }

    // Conjunto do tiebreak: repos RESOLVIDOS no maximo de stars (D2).
    let maxStars = -1;
    const topStarsRepos: TopStarsRepo[] = [];
    for (const repo of resolvedRepos) {
      if (repo.stars > maxStars) {
        maxStars = repo.stars;
        topStarsRepos.length = 0;
      }
      if (repo.stars === maxStars) {
        topStarsRepos.push({ language: repo.language, stars: repo.stars });
      }
    }

    const assignment = assignGalaxy(commitsByLanguage, resolvedCommits, topStarsRepos);
    distribution.byGalaxy[assignment.galaxyId] = (distribution.byGalaxy[assignment.galaxyId] ?? 0) + 1;

    const current = currentById.get(devId);
    if (current === undefined) {
      counters.missingInDevs += 1;
      log(
        `dev ${devId} do streaming sem linha em devs (opt-out/deletado?) — ` +
          `galaxia ${assignment.galaxyId} nao gravada`,
      );
      continue;
    }
    const currentPercentages: Record<string, number> | null =
      current.languagesPercentagesText === null
        ? null
        : (JSON.parse(current.languagesPercentagesText) as Record<string, number>);
    const sameGalaxy = current.galaxyId === assignment.galaxyId;
    const samePercentages =
      (assignment.languagesPercentages === null && currentPercentages === null) ||
      (assignment.languagesPercentages !== null &&
        currentPercentages !== null &&
        canonicalJson(assignment.languagesPercentages) === canonicalJson(currentPercentages));
    if (sameGalaxy && samePercentages) {
      counters.unchanged += 1;
      continue;
    }
    counters.changed += 1;
    changedDevIds.push(devId);
    galaxyIds.push(assignment.galaxyId);
    percentagesJson.push(
      assignment.languagesPercentages === null ? null : JSON.stringify(assignment.languagesPercentages),
    );
  }

  if (changedDevIds.length > 0) {
    await client.query(UPDATE_GALAXY_SQL, [changedDevIds, galaxyIds, percentagesJson]);
  }
  if (processedDevIds.length > 0) {
    await client.query(INSERT_PROCESSED_TEMP_SQL, [processedDevIds]);
  }
  return counters;
}

async function resolveLanguages(
  client: PoolClient,
  repoIds: number[],
): Promise<Map<number, string>> {
  const result = await client.query<{ repo_id: string; language: string }>(RESOLVED_LANGUAGES_SQL, [
    repoIds,
  ]);
  const languages = new Map<number, string>();
  for (const row of result.rows) {
    languages.set(Number(row.repo_id), row.language);
  }
  return languages;
}

async function resolveStars(
  clickhouse: ClickHouseClient,
  repoIds: number[],
): Promise<Map<number, number>> {
  const result = await clickhouse.query({
    query: STARS_SQL,
    query_params: { ids: repoIds },
    format: 'JSONEachRow',
  });
  const rows = await result.json<{ repo_id: string | number; stars: string | number }>();
  const stars = new Map<number, number>();
  for (const row of rows) {
    stars.set(
      Number(row.repo_id),
      toSafeNonNegativeInteger(row.stars, `stars do repo ${row.repo_id}`),
    );
  }
  return stars;
}