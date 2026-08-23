// Classificacao em massa de cor e brilho dos devs — GU-401 (L4-01).
//
// Aplica `colorClass()` e `brightnessClass()` de @gu/schema (GU-003) sobre TODA a
// fatia curada `devs`, gravando em `devs.color_class` e `devs.brightness_class`.
// As colunas ja existem desde a migration 004 (GU-301) — esta task nao cria
// migration nenhuma.
//
// REGRA INVIOLAVEL #2 (CLAUDE.md): os limiares de classificacao vivem em
// packages/schema/src/classification.ts e em lugar nenhum mais. Este arquivo
// IMPORTAR e chama as funcoes puras por linha; nunca codifica 100/500/2000/10000
// nem 500/200/50/10/1 em SQL ou em JS. O unico numero que aqui existe e o
// tamanho de pagina.
//
// DECISOES CENTRAIS:
//
//  1. Keyset cursor sobre a PK de `devs` com UPDATE por pagina — NUNCA carrega
//     30M linhas em memoria. Cada pagina e `WHERE dev_id > $1 ORDER BY dev_id
//     LIMIT $2` (filtro na chave primaria, resultado limitado). A classificacao
//     e deterministica a partir de (commits_total, commits_12m) — classes ja
//     iguais nao sao reescritas; so o delta vira UPDATE (unnest zipped pelo
//     indice, mesmo padrao do stage do GU-303).
//
//  2. HONESTIDADE por pagina (regra 6): cada linha lida e comparada com a
//     funcao pura no processo. `changed` = gravadas (NULL ou classe diferente),
//     `unchanged` = ja corretas. Ambos vao para o log e para o resultado — uma
//     reclassificacao que nao muda nada e reportada como tal, nunca silenciada.
//
//  3. Distribuicao resultante calculada por varredura (o estado-alvo de TODOS
//     os devs varridos, inclui os inalterados) e logada + retornada. A soma das
//     contagens de cada tupla (cor e brilho) e sempre == scanned.
//
//  4. Retomada por cursor persistido em sync_cursors (stage 'classify-devs').
//     A tabela foi desenhada como armazem de cursor por stage ("Stage abstrato:
//     GU-304 reusa a mesma tabela com stage proprio" — migration 006) e
//     setSyncCursor/getSyncCursor ja validam o dominio. Diferenca documentada
//     em relacao ao sync: o scan do GU-303 ACUMULA paginas num stage para
//     commit atomico final; aqui cada pagina e um UPDATE determinista e
//     idempotente, entao o scan_id identifica o run (randomUUID por run) e nao
//     acumula nada. Ciclo: run anterior 'running'/'error' => retoma do cursor;
//     'done' ou primeiro run => varredura do zero (dados podem ter mudado desde
//     o ultimo sync). Um crash entre paginas nao perde nada: as paginas ja
//     escritas estao corretas por construcao (classe = f(metricas no momento do
//     processamento)) e o run seguinte salta direto para o cursor.
//
//  5. Fronteira de dominio herdada do sync (GU-303, decisao 6): a conversao da
//     linha do Postgres valida inteiros seguros >= 0 antes de classificar — a
//     classificacao confia nesta fronteira (colorClass(NaN) viraria uma
//     supergigante em silencio). O dev_id segue o dominio u32 do contrato.
//     A funcao pura `classifyStar` NAO valida (politica GU-003: a funcao do
//     schema decide o comportamento fora de dominio).
//
//  6. Registro em pipeline_runs (stage 'classify-devs', target 'devs'):
//     status 'running' no inicio e 'done' com rows=scanned ao fim — o mesmo
//     contrato de auditoria do sync (migration 006 adicionou as colunas de
//     contagem; aqui `rows` carrega a contagem primaria do run).
//
//  Concorrencia: single-writer (pipeline local, um processo por vez — mesma
//  premissa do sync-devs).

import { randomUUID } from 'node:crypto';
import { brightnessClass, colorClass, type BrightnessClass, type ColorClass } from '@gu/schema';
import type { PoolClient } from 'pg';
import { getLastRunStatus, getSyncCursor, setSyncCursor } from '../aggregate/sync-devs.js';

/** Stage + target do run em pipeline_runs (e chave do cursor em sync_cursors). */
export const CLASSIFY_STAGE = 'classify-devs';
export const CLASSIFY_TARGET = 'devs';

/** Tamanho da pagina de leitura (memoria por pagina fica bounded; 50k por default). */
export const CLASSIFY_PAGE_SIZE = 50_000;

// ---------------------------------------------------------------------------
// Pure: classificacao por linha (unica ponte para @gu/schema)
// ---------------------------------------------------------------------------

/** Resultado da funcao pura — os literais do contrato do schema. */
export interface ClassifiedStar {
  colorClass: ColorClass;
  brightnessClass: BrightnessClass;
}

/**
 * Classifica UMA estrela delegando aos unicos donos dos limiares. Nenhuma
 * validacao adicional: comportamento fora de dominio e o do schema (GU-003) —
 * nao inventar politica nova aqui.
 */
export function classifyStar(commitsTotal: number, commits12m: number): ClassifiedStar {
  return {
    colorClass: colorClass(commitsTotal),
    brightnessClass: brightnessClass(commits12m),
  };
}

// ---------------------------------------------------------------------------
// Fronteira de dominio: linha do Postgres -> numeros seguros (decisao 5)
// ---------------------------------------------------------------------------

export interface ClassifyDevRow {
  dev_id: number;
  commits_total: number;
  commits_12m: number;
  /** NULL = ainda nao classificada (GU-301). */
  color_class: string | null;
  brightness_class: string | null;
}

export interface ClassifyDevRowRaw {
  dev_id: string;
  commits_total: string;
  commits_12m: string;
  color_class: string | null;
  brightness_class: string | null;
}

/**
 * Valida e normaliza uma linha de `devs`. Metricas corrompidas (nao-inteiro,
 * negativo, fora do espaco seguro de Number) lanca com o dev_id para o build
 * abortar alto — nunca uma supergigante em silencio (colorClass(NaN), GU-003).
 * Mesmo contrato da fronteira do sync (normalizeDevTotalsRow).
 */
export function normalizeClassifyRow(raw: ClassifyDevRowRaw): ClassifyDevRow {
  const devId = Number(raw.dev_id);
  if (!Number.isInteger(devId) || devId < 1 || devId > 4_294_967_295) {
    throw new TypeError(
      `valor corrompido em dev_id: ${JSON.stringify(raw.dev_id)} ` +
        '(esperado u32 em 1..4294967295) — build abortado, nunca metrica inventada',
    );
  }
  return {
    dev_id: devId,
    commits_total: toSafeNonNegativeInteger(raw.commits_total, `commits_total do dev ${devId}`),
    commits_12m: toSafeNonNegativeInteger(raw.commits_12m, `commits_12m do dev ${devId}`),
    color_class: raw.color_class,
    brightness_class: raw.brightness_class,
  };
}

function toSafeNonNegativeInteger(value: string, field: string): number {
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number < 0) {
    throw new TypeError(
      `valor corrompido em ${field}: ${JSON.stringify(value)} ` +
        '(esperado inteiro seguro >= 0) — build abortado, nunca metrica inventada',
    );
  }
  return number;
}

// ---------------------------------------------------------------------------
// SQL (constantes testaveis) — sem nenhum limiar de classificacao
// ---------------------------------------------------------------------------

/** Pagina do keyset sobre devs — filtro na chave primaria, resultado limitado.
 *  O ORDER BY e QUALIFICADO (`devs.dev_id`): com `dev_id::text` no SELECT, um
 *  `ORDER BY dev_id` sem qualificacao resolveria para a COLUNA DE SAIDA (text) e
 *  ordenaria lexicograficamente — o keyset andaria torto e paginas sumiriam em
 *  silencio (medido em teste de integracao). */
export const CLASSIFY_PAGE_SQL =
  `SELECT dev_id::text, commits_total::text, commits_12m::text, ` +
  `color_class, brightness_class ` +
  `FROM devs ` +
  `WHERE dev_id > $1 ` +
  `ORDER BY devs.dev_id ` +
  `LIMIT $2`;

/** Delta da pagina -> UPDATE zipped via unnest (arrays de tamanho igual). */
export const UPDATE_CLASSES_SQL = `
UPDATE devs
SET color_class = u.color_class,
    brightness_class = u.brightness_class,
    updated_at = now()
FROM (
  SELECT unnest($1::bigint[]) AS dev_id,
         unnest($2::text[]) AS color_class,
         unnest($3::text[]) AS brightness_class
) AS u
WHERE devs.dev_id = u.dev_id`;

/** Abertura do run em pipeline_runs (ON CONFLICT no (stage, target)). */
export const INSERT_RUN_RUNNING_SQL = `
INSERT INTO pipeline_runs (stage, target, status, rows, started_at)
VALUES ($1, $2, 'running', 0, $3)
ON CONFLICT (stage, target) DO UPDATE SET
  status = 'running', rows = 0, error = NULL, finished_at = NULL,
  started_at = EXCLUDED.started_at`;

/** Fechamento do run em pipeline_runs (rows = scanned, aceite de auditoria). */
export const INSERT_RUN_DONE_SQL = `
INSERT INTO pipeline_runs (stage, target, status, rows, started_at, finished_at, error)
VALUES ($1, $2, 'done', $3, $4, now(), NULL)
ON CONFLICT (stage, target) DO UPDATE SET
  status = 'done',
  rows = EXCLUDED.rows,
  finished_at = now(),
  error = NULL,
  started_at = EXCLUDED.started_at`;

// ---------------------------------------------------------------------------
// Distribuicao e relatorio
// ---------------------------------------------------------------------------

export interface ClassifyDistribution {
  byColor: Record<ColorClass, number>;
  byBrightness: Record<BrightnessClass, number>;
}

/** Distribuicao vazia — chaves LITERAIS (mesma licao do GU-004: nada de
 *  Object.keys da tupla; a tupla do schema e contrato binario, nao indice). */
export function emptyDistribution(): ClassifyDistribution {
  return {
    byColor: {
      dwarf_blue: 0,
      dwarf_white: 0,
      giant_yellow: 0,
      giant_orange: 0,
      supergiant_red: 0,
    },
    byBrightness: {
      Ia: 0,
      Ib: 0,
      II: 0,
      III: 0,
      IV: 0,
      V: 0,
    },
  };
}

export interface ClassifyStarsResult {
  /** Devs varridos (tamannho da fatia processada neste run). */
  scanned: number;
  /** Linhas gravadas (NULL ou classe diferente da esperada). */
  changed: number;
  /** Linhas que ja estavam com a classe correta (nao reescritas). */
  unchanged: number;
  pages: number;
  /** Ultimo dev_id processado (retomada futura). */
  lastCursor: number;
  /** Cursor no inicio do run (0 = varredura do zero). */
  resumedFrom: number;
  /** Estado-alvo de TODOS os devs varridos (inclui inalterados). */
  distribution: ClassifyDistribution;
  elapsedMs: number;
}

/** Relatorio legivel para o CLI (contagens SEMPRE no log — regra 6). */
export function formatClassifyReport(result: ClassifyStarsResult): string {
  const { byColor, byBrightness } = result.distribution;
  const colorLine = (Object.keys(byColor) as ColorClass[])
    .map((key) => `${key}=${byColor[key]}`)
    .join(', ');
  const brightnessLine = (Object.keys(byBrightness) as BrightnessClass[])
    .map((key) => `${key}=${byBrightness[key]}`)
    .join(', ');
  return [
    `classify-stars ok (${result.pages} paginas, ${result.elapsedMs}ms)`,
    `  devs: ${result.scanned} varridos (${result.changed} alterados, ${result.unchanged} ja corretos)`,
    `  cor: ${colorLine}`,
    `  brilho: ${brightnessLine}`,
    `  cursor: ${result.lastCursor} (retomada de ${result.resumedFrom})`,
  ].join('\n');
}

// ---------------------------------------------------------------------------
// Fluxo principal
// ---------------------------------------------------------------------------

export interface ClassifyStarsOptions {
  pool: {
    connect(): Promise<PoolClient>;
  };
  pageSize?: number;
  log?: (message: string) => void;
}

/**
 * Classifica a fatia inteira de `devs` (aceite #1/#2). Idempotente: rodar de
 * novo nao e erro — reclassifica (UPSERT) e reporta quantos ja estavam iguais
 * vs alterados (regra 6). Retomavel por cursor persistido (decisao 4).
 */
export async function classifyStars(options: ClassifyStarsOptions): Promise<ClassifyStarsResult> {
  const pageSize = options.pageSize ?? CLASSIFY_PAGE_SIZE;
  if (!Number.isInteger(pageSize) || pageSize < 1) {
    throw new RangeError(`pageSize invalido: ${pageSize}`);
  }
  const log = options.log ?? (() => {});
  const startedAt = Date.now();
  const runStartedAt = new Date();

  const client = await options.pool.connect();
  try {
    const cursorRow = await getSyncCursor(client, CLASSIFY_STAGE);
    const lastRunStatus = await getLastRunStatus(client, CLASSIFY_STAGE, CLASSIFY_TARGET);

    // Ciclo do cursor (decisao 4): run anterior interrompido => retoma do
    // cursor; 'done' ou primeiro run => varredura do zero (os dados podem ter
    // mudado desde o ultimo sync — reclassificar tudo e barato e honesto).
    let lastCursor = 0;
    let resumedFrom = 0;
    if ((lastRunStatus === 'running' || lastRunStatus === 'error') && cursorRow !== null) {
      lastCursor = cursorRow.cursorValue;
      resumedFrom = lastCursor;
      log(`retomando do cursor ${resumedFrom} (run anterior ${lastRunStatus})`);
    } else {
      log(
        `varredura do zero (${lastRunStatus === 'done' ? 'run anterior concluido' : 'primeiro run'})`,
      );
    }
    // scan_id identifica o run no cursor persistido (sem acumulacao: paginas
    // sao UPDATEs deterministas — ver decisao 4).
    const scanId = randomUUID();

    await client.query(INSERT_RUN_RUNNING_SQL, [CLASSIFY_STAGE, CLASSIFY_TARGET, runStartedAt]);

    let scanned = 0;
    let changed = 0;
    let unchanged = 0;
    let pages = 0;
    const distribution = emptyDistribution();

    for (;;) {
      const pageResult = await client.query<ClassifyDevRowRaw>(CLASSIFY_PAGE_SQL, [lastCursor, pageSize]);
      const rows = pageResult.rows;
      // Pagina vazia = fim da fatia: run completo.
      if (rows.length === 0) {
        break;
      }
      pages += 1;

      let pageMaxId = lastCursor;
      const changedDevIds: number[] = [];
      const colors: string[] = [];
      const brightnesses: string[] = [];
      for (const raw of rows) {
        const row = normalizeClassifyRow(raw);
        pageMaxId = Math.max(pageMaxId, row.dev_id);
        scanned += 1;
        const expected = classifyStar(row.commits_total, row.commits_12m);
        distribution.byColor[expected.colorClass] += 1;
        distribution.byBrightness[expected.brightnessClass] += 1;
        if (row.color_class === expected.colorClass && row.brightness_class === expected.brightnessClass) {
          unchanged += 1;
        } else {
          changed += 1;
          changedDevIds.push(row.dev_id);
          colors.push(expected.colorClass);
          brightnesses.push(expected.brightnessClass);
        }
      }

      if (changedDevIds.length > 0) {
        await client.query(UPDATE_CLASSES_SQL, [changedDevIds, colors, brightnesses]);
      }

      lastCursor = pageMaxId;
      // Checkpoint por pagina: interromper entre paginas retoma daqui (sem
      // nenhuma linha perdida — os UPDATEs ja commitados sao deterministicos).
      await setSyncCursor(client, CLASSIFY_STAGE, lastCursor, scanId);
      log(
        `pagina ${pages}: ${rows.length} devs (${scanned} acumulados, ` +
          `${changed} alterados, ${unchanged} corretos), cursor ${lastCursor}`,
      );
    }

    await client.query(INSERT_RUN_DONE_SQL, [
      CLASSIFY_STAGE,
      CLASSIFY_TARGET,
      scanned,
      runStartedAt,
    ]);
    log(
      `run concluido: ${scanned} varridos, ${changed} alterados, ${unchanged} ja corretos ` +
        `(${Date.now() - startedAt}ms)`,
    );

    return {
      scanned,
      changed,
      unchanged,
      pages,
      lastCursor,
      resumedFrom,
      distribution,
      elapsedMs: Date.now() - startedAt,
    };
  } finally {
    client.release();
  }
}