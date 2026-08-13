// Deteccao de buracos negros (contas sem atividade) — GU-403 (L4-03).
//
// Modelo de TRES estados sobre a classificacao temporal (SDD Secoes 2 e 15 +
// ADR-20260728-escala-github-completo). A fonte de verdade e `last_event_at`
// (maior created_at de QUALQUER evento do dev em events_raw — atividade de
// NENHUM tipo, nao so commits):
//
//   1. `star`        — ultimo evento ha MENOS de 12 meses: estrela. Inclui a
//      ANA NEGRA CLASSE V (sem commits em 12m mas com outros eventos — ainda
//      estrela; o brilho classe V ja e do brightnessClass, GU-401/GU-003). A
//      fronteira EXATA (>= 12m) NAO e buraco negro: "mais de 12 meses" e
//      estrito (SDD Secao 2).
//   2. `black-hole`  — ultimo evento ha 12..24 meses: "Conta inativa (>1 ano
//      sem commit) — atrai visualmente, sem luz propria" (SDD Secao 2).
//      Permanece NO universo (in_universe = true), mas is_black_hole = true.
//   3. `out`         — sem NENHUM evento ha 24 meses OU sem evento registrado
//      (null): "conta sem eventos no periodo nao entra no universo (nao viram
//      nem buraco negro)" (ADR-escala-github-completo). in_universe = false.
//      A fronteira EXATA (>= 24m) ja esta fora: "nos ultimos 24 meses".
//
// O APARENTE CONFLITO ENTRE OS ACEITES #1 e #4 da task resolve-se assim: o
// aceite #1 ("dev sem nenhum commit ha mais de 12 meses e marcado
// is_black_hole") e o resumo do SDD; o aceite #4 (distincao ana negra classe V
// vs buraco negro) e o REFINAMENTO — buraco negro exige ausencia de atividade
// de NENHUM tipo, nao apenas de commits. Sem o refinamento, um dev que estrelou
// um repo ontem mas nao commita ha 2 anos seria "buraco negro" com atividade
// recente — contradicao direta do #4. O commit de 12m so tem forca visual via
// brightnessClass (GU-401), que ja classifica commits_12m.
//
// DECISOES CENTRAIS:
//
//  1. FONTE (D1): stream unico sobre events_raw (ClickHouse):
//     `SELECT actor_id, max(created_at) FROM events_raw WHERE created_at >=
//     {windowStart} GROUP BY actor_id` — events_raw e a unica tabela com TODOS
//     os tipos de evento (mv_dev_commits_monthly so tem PushEvent); o pruning
//     de particoes (PARTITION BY toYYYYMM(created_at)) limita a janela de 24
//     meses. Nenhuma outra fonte existe para "atividade de nenhum tipo".
//
//  2. ANCORA (D2): max(created_at) de events_raw — o mesmo ancoramento de
//     mv_dev_totals (que ancora em max(month) da MV de commits, GU-107). Em
//     producao coincide com o horario da ultima hora ingerida; em dev (janela
//     24h) significa que TODO evento do run esta a menos de 12 meses da ancora
//     e NADA vira buraco negro em dev — comportamento honesto, documentado.
//     events_raw vazio => anchor null => NADA e classificado nem varrido
//     (marcar 30M devs como fora do universo sem nenhum dado seria fabricar
//     metrica, regra 6).
//
//  3. SEM CURSOR PERSISTIDO (D3): o stream e uma varredura INTEGRA a cada run
//     (janela bounded de 24 meses com pruning; re-classificar e idempotente —
//     o delta changed/unchanged reporta e nao reescreve igual). pipeline_runs
//     (stage 'classify-black-holes', target 'devs') registra running/done com
//     rows = devs varridos no stream — o mesmo contrato do GU-401/GU-402.
//
//  4. VARREDURA FINAL (D4): devs que NAO apareceram no stream (sem evento na
//     janela) e que ainda estao marcados in_universe = true sao devolvidos ao
//     estado `out` — is_black_hole = false, in_universe = false. Isso cobre
//     tanto devs NUNCA vistos (last_event_at IS NULL: membros de org sincro-
//     nizados via API sem eventos no Archive) quanto devs cujo ultimo evento
//     registrado envelheceu alem da janela de 24 meses (last_event_at <=
//     windowStart). O `NOT EXISTS` na TEMP table da sessao (black_hole_proces-
//     sed, padrao galaxy_processed do GU-402) protege a varredura de devs ja
//     processados neste run — com 30M de devs, um ARRAY de parametro com todos
//     os ids (~240MB) estouraria memoria; a temp table mora so na sessao do
//     processador e cai no finally. A varredura roda DENTRO do try (a licao do
//     GU-402: rodar depois do finally derruba a temp table e quebra o CLI).
//
//  5. HONESTIDADE (regra 6): cada dev flushado e comparado com o estado
//     corrente (leitura batch de devs); changed vira UPDATE zipped via unnest,
//     unchanged nao e reescrito; devs do stream sem linha em devs (opt-out/
//     deletados) contados em missingInDevs; distribuicao por estado = estado-
//     ALVO dos varridos (soma == scanned) + sweptOut em linha propria; tudo no
//     log e no report.
//
//  6. REGRA 2 (limiares): os limiares temporais (12 e 24 meses) sao constantes
//     nomeadas DESTE arquivo (mesmo precedente dos limiares de galaxia, decisa
//     GU-402-D6) e nunca vazam para SQL — as SQLs recebem INSTANTES calculados
//     pelo TS ({windowStart}, $1::timestamptz), nunca "12"/"24"/INTERVAL.
//
//  Concorrencia: single-writer (pipeline local, um processo por vez — mesma
//  premissa dos syncs e do classifyStars/Galaxies).
//
//  ANA NEGRA CLASSE V NAO E ESTE MODULO: ela ja existe como brightnessClass
//  'V' (GU-003/GU-401) — aqui so garantimos que dev com eventos recentes
//  permanece estrela (is_black_hole = false) mesmo sem commits em 12m.

import type { ClickHouseClient } from '@clickhouse/client';
import type { PoolClient } from 'pg';
import { INSERT_RUN_DONE_SQL, INSERT_RUN_RUNNING_SQL } from './stars.js';

/** Stage + target do run em pipeline_runs (chave de auditoria). */
export const CLASSIFY_BLACK_HOLES_STAGE = 'classify-black-holes';
export const CLASSIFY_BLACK_HOLES_TARGET = 'devs';

/** Tamanho da pagina do stream (memoria bounded; 50k default, 2 campos/linha). */
export const CLASSIFY_BLACK_HOLES_PAGE_SIZE = 50_000;

/** Limiar de buraco negro: ultimo evento ha MAIS de 12 meses (SDD Secao 2). */
export const BLACK_HOLE_MONTHS = 12;
/** Limiar de presenca: sem evento nos ultimos 24 meses (ADR-escala). */
export const OUT_OF_UNIVERSE_MONTHS = 24;

/** Nome da temp table da varredura final (decisao 4). Prefixo BH_ porque o
 *  barrel do index.ts exporta GALAXY e BLACK-HOLES juntos — nomes colidem
 *  (mesma licao do GU-402 com INSERT_RUN_*). */
export const BH_PROCESSED_TEMP_TABLE = 'black_hole_processed';

// ---------------------------------------------------------------------------
// Estados (vocabulario do modelo de tres estados)
// ---------------------------------------------------------------------------

/** 'star' | 'black-hole' | 'out' — o tres estados do modelo (decisoes no header). */
export type BlackHoleState = 'star' | 'black-hole' | 'out';

export const BLACK_HOLE_STATE_STAR: BlackHoleState = 'star';
export const BLACK_HOLE_STATE_BLACK_HOLE: BlackHoleState = 'black-hole';
export const BLACK_HOLE_STATE_OUT: BlackHoleState = 'out';

// ---------------------------------------------------------------------------
// Pure: fronteira de dominio + classificacao
// ---------------------------------------------------------------------------

/**
 * `anchor` menos `months` meses no CALENDARIO (aritmetica real de meses, nao
 * 360 dias): a janela do ADR e "meses" e o teste de fronteira asserta a borda
 * dia-a-dia. Dia inexistente no mes alvo (ex.: 31-Mar menos 1 mes) clampeia no
 * ultimo dia do mes alvo (28-Fev) — sem clamp, o overflow do JS pularia para o
 * mes seguinte e a janela deslocaria dias em silencio. UTC em toda a aritmetica
 * (determinismo independente do fuso).
 */
export function monthsBefore(anchor: Date, months: number): Date {
  if (!Number.isInteger(months) || months < 0) {
    throw new RangeError(`months invalido: ${months}`);
  }
  const result = new Date(anchor);
  const day = result.getUTCDate();
  result.setUTCMonth(result.getUTCMonth() - months);
  if (result.getUTCDate() < day) {
    result.setUTCDate(0);
  }
  return result;
}

/**
 * Conversao da linha do ClickHouse (JSONEachRow serializa DateTime como
 * 'YYYY-MM-DD HH:MM:SS', SEM sufixo de fuso) para Date em UTC: o servidor do
 * ClickHouse local roda em UTC e a ingestao grava os timestamps 'Z' do GH
 * Archive como UTC — sem o sufixo, o Date do JS interpretaria hora LOCAL e o
 * instante gravado no Postgres deslocaria horas em silencio.
 */
export function toUtcDate(value: string | number, field: string): Date {
  const text = String(value);
  const normalized = text.includes('T') ? text : text.replace(' ', 'T');
  const iso = normalized.endsWith('Z') ? normalized : `${normalized}Z`;
  const time = Date.parse(iso);
  if (!Number.isFinite(time)) {
    throw new TypeError(
      `valor corrompido em ${field}: ${JSON.stringify(value)} ` +
        '(esperado DateTime do ClickHouse, ex. 2026-08-13 12:34:56) — build abortado',
    );
  }
  return new Date(time);
}

/**
 * Regra pura dos tres estados (decisoes do header — fronteiras EXATAS):
 *  * last_event_at == anchor-12m => 'star'  ("mais de 12 meses" e estrito)
 *  * last_event_at == anchor-24m => 'out'   (sem evento "nos ultimos 24 meses")
 *  * null (sem evento registrado) => 'out'  (nao viram nem buraco negro)
 */
export function classifyBlackHole(anchor: Date, lastEventAt: Date | null): BlackHoleState {
  if (lastEventAt === null) {
    return BLACK_HOLE_STATE_OUT;
  }
  const twelveMonthsAgo = monthsBefore(anchor, BLACK_HOLE_MONTHS);
  if (lastEventAt.getTime() >= twelveMonthsAgo.getTime()) {
    return BLACK_HOLE_STATE_STAR;
  }
  const twentyFourMonthsAgo = monthsBefore(anchor, OUT_OF_UNIVERSE_MONTHS);
  if (lastEventAt.getTime() > twentyFourMonthsAgo.getTime()) {
    return BLACK_HOLE_STATE_BLACK_HOLE;
  }
  return BLACK_HOLE_STATE_OUT;
}

// ---------------------------------------------------------------------------
// SQL (constantes testaveis) — NENHUM limiar temporal aqui (decisao 6)
// ---------------------------------------------------------------------------

/**
 * Ancora temporal: maior created_at de events_raw (decisao 2). O count() e a
 * checagem EXPLICITA de vazio — em ClickHouse, max() de tabela vazia retorna o
 * valor default (1970-01-01) e NAO null; depender de null fabricaria "ancora
 * epoca" e a janela inteira viraria modulo de 1969.
 */
export const ANCHOR_SQL =
  `SELECT count() AS events, max(created_at) AS anchor FROM events_raw`;

/**
 * Pagina do stream sobre events_raw: keyset em actor_id (a chave de GROUP BY),
 * filtro temporal por pruning de particao. `max(created_at)` de cada actor e a
 * atividade de QUALQUER tipo (decisao 1). O GROUP BY com WHERE actor_id >
 * {cursor} filtra ANTES de agregar — pagina bounded, progresso garantido.
 */
export const STREAM_PAGE_SQL =
  `SELECT actor_id, max(created_at) AS last_event_at ` +
  `FROM events_raw ` +
  `WHERE created_at >= {windowStart:DateTime} AND actor_id > {cursor:UInt32} ` +
  `GROUP BY actor_id ` +
  `ORDER BY actor_id ` +
  `LIMIT {pageSize:UInt32}`;

/** Estado corrente dos devs flushados (changed/unchanged — decisao 5). */
export const CURRENT_BLACK_HOLE_VALUES_SQL =
  `SELECT dev_id, is_black_hole, in_universe, last_event_at ` +
  `FROM devs ` +
  `WHERE dev_id = ANY($1::bigint[])`;

/** Delta do flush -> UPDATE zipped via unnest (arrays de tamanho igual). */
export const UPDATE_BLACK_HOLE_SQL = `
UPDATE devs
SET is_black_hole = u.is_black_hole,
    in_universe = u.in_universe,
    last_event_at = u.last_event_at,
    updated_at = now()
FROM (
  SELECT unnest($1::bigint[]) AS dev_id,
         unnest($2::boolean[]) AS is_black_hole,
         unnest($3::boolean[]) AS in_universe,
         unnest($4::timestamptz[]) AS last_event_at
) AS u
WHERE devs.dev_id = u.dev_id`;

/** Temp table da varredura final (decisao 4 — so a sessao do processador). */
export const BH_CREATE_PROCESSED_TEMP_SQL = `
CREATE TEMP TABLE ${BH_PROCESSED_TEMP_TABLE} (dev_id BIGINT PRIMARY KEY)`;

/** Devs flushados no run (a varredura final nunca os re-marca). */
export const BH_INSERT_PROCESSED_TEMP_SQL = `
INSERT INTO ${BH_PROCESSED_TEMP_TABLE} (dev_id)
SELECT unnest($1::bigint[])
ON CONFLICT DO NOTHING`;

/**
 * Varredura final (decisao 4): devs ainda marcados in_universe = true que NAO
 * apareceram no stream — sem evento registrado (null) ou com o ultimo evento
 * fora da janela de 24 meses (<= windowStart, o instante passado pelo TS) —
 * viram 'out': in_universe = false, is_black_hole = false ("nao viram nem
 * buraco negro", ADR). O `NOT EXISTS` na temp table protege os processados
 * deste run; `in_universe = true` torna o UPDATE no-op para devs ja excluidos.
 * windowStart e um PARAMETRO (instante calculado pelo TS) — o SQL nao conhece
 * o limiar de 24 meses (decisao 6).
 */
export const SWEEP_OUT_OF_UNIVERSE_SQL = `
UPDATE devs d
SET in_universe = FALSE,
    is_black_hole = FALSE,
    updated_at = now()
WHERE d.in_universe = TRUE
  AND NOT EXISTS (SELECT 1 FROM ${BH_PROCESSED_TEMP_TABLE} p WHERE p.dev_id = d.dev_id)
  AND (d.last_event_at IS NULL OR d.last_event_at <= $1::timestamptz)`;

export { INSERT_RUN_DONE_SQL, INSERT_RUN_RUNNING_SQL };

// ---------------------------------------------------------------------------
// Distribuicao e relatorio
// ---------------------------------------------------------------------------

export interface BlackHoleDistribution {
  /** Contagens por estado dos devs varridos no stream (soma == scanned). */
  byState: Record<BlackHoleState, number>;
}

/** Distribuicao vazia — chaves LITERAIS (mesma licao do GU-004/GU-401). */
export function emptyBlackHoleDistribution(): BlackHoleDistribution {
  return {
    byState: {
      star: 0,
      'black-hole': 0,
      out: 0,
    },
  };
}

export interface ClassifyBlackHolesResult {
  /** Devs flushados no streaming (cada flush = um dev classificado). */
  scanned: number;
  /** Linhas gravadas (estado diferente do corrente). */
  changed: number;
  /** Linhas que ja estavam corretas (nao reescritas). */
  unchanged: number;
  /** Devs devolvidos ao estado 'out' pela varredura final (decisao 4). */
  sweptOut: number;
  /** Devs do streaming sem linha em devs (opt-out/deletados) — logados. */
  missingInDevs: number;
  pages: number;
  /** Ancora temporal do run (max(created_at)); null = events_raw vazio. */
  anchor: Date | null;
  /** Estado-ALVO dos devs varridos no streaming (soma == scanned). */
  distribution: BlackHoleDistribution;
  elapsedMs: number;
}

/** Relatorio legivel para o CLI (contagens SEMPRE no log — regra 6). */
export function formatBlackHoleReport(result: ClassifyBlackHolesResult): string {
  const { byState } = result.distribution;
  const lines = [
    `classify-black-holes ok (${result.pages} paginas, ${result.elapsedMs}ms)`,
    `  devs: ${result.scanned} varridos (${result.changed} alterados, ${result.unchanged} ja corretos)`,
    `  varredura final: ${result.sweptOut} devs fora do universo (in_universe=false)`,
  ];
  if (result.missingInDevs > 0) {
    lines.push(
      `  aviso: ${result.missingInDevs} devs do streaming sem linha em devs ` +
        '(opt-out/deletados? — contados, nunca silenciosos)',
    );
  }
  const total =
    byState.star + byState['black-hole'] + byState.out;
  lines.push(
    `  estados: star=${byState.star}, black-hole=${byState['black-hole']}, out=${byState.out}`,
  );
  lines.push(`  soma estados: ${total} (== scanned: ${total === result.scanned})`);
  lines.push(
    `  ancora: ${result.anchor === null ? 'SEM DADOS (events_raw vazio — nada classificado)' : result.anchor.toISOString()}`,
  );
  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// Fluxo principal
// ---------------------------------------------------------------------------

export interface ClassifyBlackHolesOptions {
  clickhouse: ClickHouseClient;
  pool: {
    connect(): Promise<PoolClient>;
  };
  pageSize?: number;
  log?: (message: string) => void;
}

/** Classificacao pura de UMA linha raw do stream (fronteira de dominio). */
export function classifyStreamRow(anchor: Date, raw: BlackHoleStreamRowRaw): {
  devId: number;
  state: BlackHoleState;
  lastEventAt: Date;
} {
  const devId = toSafeU32(raw.actor_id, 'actor_id');
  const lastEventAt = toUtcDate(raw.last_event_at, `last_event_at do dev ${devId}`);
  return { devId, state: classifyBlackHole(anchor, lastEventAt), lastEventAt };
}

/** Linha raw da pagina do stream (JSONEachRow: UInt32 serializa como string). */
export interface BlackHoleStreamRowRaw {
  actor_id: string | number;
  last_event_at: string | number;
}

/** Fronteira de dominio de u32 (mesmo contrato do toU32 do GU-402). */
function toSafeU32(value: string | number, field: string): number {
  const number = typeof value === 'string' ? Number(value) : value;
  if (!Number.isInteger(number) || number < 1 || number > 4_294_967_295) {
    throw new TypeError(
      `valor corrompido em ${field}: ${JSON.stringify(value)} ` +
        '(esperado u32 em 1..4294967295) — build abortado, nunca metrica inventada',
    );
  }
  return number;
}

interface CurrentDevState {
  isBlackHole: boolean;
  inUniverse: boolean;
  lastEventAt: Date | null;
}

/**
 * Classifica a atividade temporal de TODO dev com evento na janela de 24 meses
 * (decisoes 1-3) e varre o resto para 'out' (decisao 4). Idempotente: rodar de
 * novo nao e erro — reclassifica e reporta changed/unchanged (regra 6).
 */
export async function classifyBlackHoles(
  options: ClassifyBlackHolesOptions,
): Promise<ClassifyBlackHolesResult> {
  const pageSize = options.pageSize ?? CLASSIFY_BLACK_HOLES_PAGE_SIZE;
  if (!Number.isInteger(pageSize) || pageSize < 1) {
    throw new RangeError(`pageSize invalido: ${pageSize}`);
  }
  const log = options.log ?? (() => {});
  const startedAt = Date.now();
  const runStartedAt = new Date();

  // Ancora temporal (decisao 2): max(created_at) de events_raw.
  const anchorResult = await options.clickhouse.query({
    query: ANCHOR_SQL,
    format: 'JSONEachRow',
  });
  const anchorRows = await anchorResult.json<{ events: string | number; anchor: string | null }>();
  const eventsCount = Number(anchorRows[0]?.events ?? 0);
  const anchorRaw = anchorRows[0]?.anchor ?? null;
  if (eventsCount === 0 || anchorRaw === null) {
    // Sem nenhum dado, nao ha nada a classificar nem a varrer (decisao 2) —
    // marcar o universo inteiro como fora sem dados seria fabricar metrica.
    const client = await options.pool.connect();
    try {
      await client.query(INSERT_RUN_RUNNING_SQL, [
        CLASSIFY_BLACK_HOLES_STAGE,
        CLASSIFY_BLACK_HOLES_TARGET,
        runStartedAt,
      ]);
      await client.query(INSERT_RUN_DONE_SQL, [
        CLASSIFY_BLACK_HOLES_STAGE,
        CLASSIFY_BLACK_HOLES_TARGET,
        0,
        runStartedAt,
      ]);
    } finally {
      client.release();
    }
    log(
      `events_raw vazio (anchor = null, ${eventsCount} eventos) — nenhum dev classificado, ` +
        'nenhuma varredura ' +
        '(marcar devs como fora do universo sem dados fabricaria metrica — max() de tabela ' +
        'vazia nao e null no ClickHouse, por isso a checagem e o count)',
    );
    return {
      scanned: 0,
      changed: 0,
      unchanged: 0,
      sweptOut: 0,
      missingInDevs: 0,
      pages: 0,
      anchor: null,
      distribution: emptyBlackHoleDistribution(),
      elapsedMs: Date.now() - startedAt,
    };
  }
  const anchor = toUtcDate(anchorRaw, 'anchor');
  // Inicio da janela do stream (24 meses antes da ancora): pruning de particao
  // em events_raw (PARTITION BY toYYYYMM(created_at)). O limiar (OUT_OF_-
  // UNIVERSE_MONTHS) vive no TS; o SQL so recebe o instante (decisao 6).
  const windowStart = monthsBefore(anchor, OUT_OF_UNIVERSE_MONTHS);
  const windowStartText = toClickHouseDateTime(windowStart);
  log(
    `ancora ${anchor.toISOString()}; janela de 24 meses comeca em ` +
      `${windowStartText} (dev: nada vira buraco negro — todos os eventos estao a < 12m da ancora)`,
  );

  const client = await options.pool.connect();
  try {
    await client.query(INSERT_RUN_RUNNING_SQL, [
      CLASSIFY_BLACK_HOLES_STAGE,
      CLASSIFY_BLACK_HOLES_TARGET,
      runStartedAt,
    ]);
    await client.query(BH_CREATE_PROCESSED_TEMP_SQL);

    let scanned = 0;
    let changed = 0;
    let unchanged = 0;
    let missingInDevs = 0;
    let pages = 0;
    const distribution = emptyBlackHoleDistribution();
    let cursor = 0;

    let sweptOut = 0;
    try {
      for (;;) {
        const pageResult = await options.clickhouse.query({
          query: STREAM_PAGE_SQL,
          query_params: { windowStart: windowStartText, cursor, pageSize },
          format: 'JSONEachRow',
        });
        const rows = await pageResult.json<BlackHoleStreamRowRaw>();
        if (rows.length === 0) {
          break;
        }
        pages += 1;

        const classified = rows.map((raw) => classifyStreamRow(anchor, raw));
        const pageCounters = await flushDevs(client, options, log, distribution, classified);
        scanned += pageCounters.scanned;
        changed += pageCounters.changed;
        unchanged += pageCounters.unchanged;
        missingInDevs += pageCounters.missingInDevs;

        cursor = Math.max(cursor, classified[classified.length - 1]!.devId);
        log(
          `pagina ${pages}: ${rows.length} devs (${scanned} acumulados, ` +
            `${changed} alterados, ${unchanged} corretos), cursor ${cursor}`,
        );
      }
      // Varredura final (decisao 4) DENTRO do try: precisa da temp table viva
      // (o finally a derruba; um run com erro nao varre nada — licao do GU-402).
      const sweepResult = await client.query(SWEEP_OUT_OF_UNIVERSE_SQL, [windowStart]);
      sweptOut = sweepResult.rowCount ?? 0;
    } finally {
      await client.query(`DROP TABLE IF EXISTS ${BH_PROCESSED_TEMP_TABLE}`);
    }

    if (sweptOut > 0) {
      log(`${sweptOut} devs fora do universo marcados in_universe=false (varredura final)`);
    }

    await client.query(INSERT_RUN_DONE_SQL, [
      CLASSIFY_BLACK_HOLES_STAGE,
      CLASSIFY_BLACK_HOLES_TARGET,
      scanned,
      runStartedAt,
    ]);
    log(
      `run concluido: ${scanned} varridos, ${changed} alterados, ${unchanged} ja corretos, ` +
        `${sweptOut} fora do universo (${Date.now() - startedAt}ms)`,
    );

    return {
      scanned,
      changed,
      unchanged,
      sweptOut,
      missingInDevs,
      pages,
      anchor,
      distribution,
      elapsedMs: Date.now() - startedAt,
    };
  } finally {
    client.release();
  }
}

/** DateTime no formato do ClickHouse ('YYYY-MM-DD HH:MM:SS', UTC). */
export function toClickHouseDateTime(date: Date): string {
  return date.toISOString().replace('T', ' ').slice(0, 19);
}

// ---------------------------------------------------------------------------
// Flush (decisao 5 — honestidade por lote)
// ---------------------------------------------------------------------------

interface FlushCounters {
  scanned: number;
  changed: number;
  unchanged: number;
  missingInDevs: number;
}

/** Decide e grava os devs de uma pagina (batch): classifica cada linha pela
 *  funcao pura, compara com o estado corrente (changed/unchanged) e aplica o
 *  delta num unico UPDATE zipped. Todos os flushados entram na temp table da
 *  varredura final (mesmo os unchanged). */
async function flushDevs(
  client: PoolClient,
  options: ClassifyBlackHolesOptions,
  log: (message: string) => void,
  distribution: BlackHoleDistribution,
  devs: Array<{ devId: number; state: BlackHoleState; lastEventAt: Date }>,
): Promise<FlushCounters> {
  const counters: FlushCounters = { scanned: 0, changed: 0, unchanged: 0, missingInDevs: 0 };
  if (devs.length === 0) {
    return counters;
  }

  const currentResult = await client.query<{
    dev_id: string;
    is_black_hole: boolean;
    in_universe: boolean;
    last_event_at: Date | null;
  }>(CURRENT_BLACK_HOLE_VALUES_SQL, [devs.map((dev) => dev.devId)]);
  const currentById = new Map<number, CurrentDevState>();
  for (const row of currentResult.rows) {
    currentById.set(Number(row.dev_id), {
      isBlackHole: row.is_black_hole,
      inUniverse: row.in_universe,
      lastEventAt: row.last_event_at === null ? null : new Date(row.last_event_at),
    });
  }

  const changedDevIds: number[] = [];
  const isBlackHoles: boolean[] = [];
  const inUniverses: boolean[] = [];
  const lastEventAts: string[] = [];
  const processedDevIds: number[] = [];

  for (const dev of devs) {
    counters.scanned += 1;
    processedDevIds.push(dev.devId);
    distribution.byState[dev.state] += 1;

    const isBlackHole = dev.state === BLACK_HOLE_STATE_BLACK_HOLE;
    const inUniverse = dev.state !== BLACK_HOLE_STATE_OUT;

    const current = currentById.get(dev.devId);
    if (current === undefined) {
      counters.missingInDevs += 1;
      log(
        `dev ${dev.devId} do streaming sem linha em devs (opt-out/deletado?) — ` +
          `estado ${dev.state} nao gravado`,
      );
      continue;
    }
    const sameState =
      current.isBlackHole === isBlackHole &&
      current.inUniverse === inUniverse &&
      current.lastEventAt !== null &&
      current.lastEventAt.getTime() === dev.lastEventAt.getTime();
    if (sameState) {
      counters.unchanged += 1;
      continue;
    }
    counters.changed += 1;
    changedDevIds.push(dev.devId);
    isBlackHoles.push(isBlackHole);
    inUniverses.push(inUniverse);
    lastEventAts.push(dev.lastEventAt.toISOString());
  }

  if (changedDevIds.length > 0) {
    await client.query(UPDATE_BLACK_HOLE_SQL, [
      changedDevIds,
      isBlackHoles,
      inUniverses,
      lastEventAts,
    ]);
  }
  if (processedDevIds.length > 0) {
    await client.query(BH_INSERT_PROCESSED_TEMP_SQL, [processedDevIds]);
  }
  return counters;
}
