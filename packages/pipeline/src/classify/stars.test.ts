// Testes da classificacao em massa de cor e brilho — GU-401 (L4-01).
//
// Parte 1 — unit (fakes, sem rede): `classifyStar` delega a @gu/schema com os
//   valores de fronteira como LITERAIS (99/100, 499/500, 1999/2000, 9999/10000
//   para cor; 0/1, 9/10, 49/50, 199/200, 499/500 para brilho — sem
//   reimplementar limiar nenhum), comportamento fora de dominio do schema
//   (NaN/negativo/Infinity — politica GU-003: nao inventar validacao),
//   independencia cor x brilho, fronteira de dominio da linha do Postgres,
//   forma das SQLs (e a prova de que NENHUM limiar vaza para o SQL — regra
//   inviolavel #2), fluxo com pool fake (paginas, delta zipped por pagina,
//   cursor persistido por pagina, ciclo de retomada, registros de
//   pipeline_runs, report), e o CLI com deps injetaveis.
// Parte 2 — integracao contra Postgres local (skipIf probe de 2s, banco
//   proprio universe_test_classify_pg): 1000 devs com metricas deterministas
//   -> processor real -> CADA dev do banco comparado com a funcao pura
//   aplicada ao mesmo input (aceite #4, 1000/1000); distribuicao do report
//   confere com a distribuicao pura; segundo run idempotente (0 alterados);
//   classes erradas pre-gravadas em 500 devs sao reescritas e o banco volta a
//   bater com a funcao pura; retomada real de run interrompido pelo cursor.

import { brightnessClass, colorClass } from '@gu/schema';
import { randomUUID } from 'node:crypto';
import { Pool, type PoolClient } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { defaultMigrationsDir, pgConfigFromEnv, runMigrations } from '../db/migrate.js';
import { parseSyncDevsArgs } from '../cli.js';
import { setSyncCursor } from '../aggregate/sync-devs.js';
import {
  CLASSIFY_PAGE_SIZE,
  CLASSIFY_STAGE,
  CLASSIFY_TARGET,
  INSERT_RUN_DONE_SQL,
  INSERT_RUN_RUNNING_SQL,
  CLASSIFY_PAGE_SQL,
  UPDATE_CLASSES_SQL,
  classifyStar,
  classifyStars,
  emptyDistribution,
  formatClassifyReport,
  normalizeClassifyRow,
} from './stars.js';

// ---------------------------------------------------------------------------
// Parte 1 — unit (sem rede)
// ---------------------------------------------------------------------------

describe('classifyStar — delega a @gu/schema com os limiares como LITERAIS', () => {
  it('fronteiras de cor: 99/100, 499/500, 1999/2000, 9999/10000 (aceite GU-003)', () => {
    expect(colorClass(99)).toBe('dwarf_blue');
    expect(classifyStar(99, 0).colorClass).toBe('dwarf_blue');
    expect(classifyStar(100, 0).colorClass).toBe('dwarf_white');
    expect(classifyStar(499, 0).colorClass).toBe('dwarf_white');
    expect(classifyStar(500, 0).colorClass).toBe('giant_yellow');
    expect(classifyStar(1999, 0).colorClass).toBe('giant_yellow');
    expect(classifyStar(2000, 0).colorClass).toBe('giant_orange');
    expect(classifyStar(9999, 0).colorClass).toBe('giant_orange');
    expect(classifyStar(10000, 0).colorClass).toBe('supergiant_red');
    expect(classifyStar(12345, 0).colorClass).toBe('supergiant_red');
  });

  it('fronteiras de brilho: 0/1, 9/10, 49/50, 199/200, 499/500', () => {
    expect(brightnessClass(0)).toBe('V');
    expect(classifyStar(0, 1).brightnessClass).toBe('IV');
    expect(classifyStar(0, 9).brightnessClass).toBe('IV');
    expect(classifyStar(0, 10).brightnessClass).toBe('III');
    expect(classifyStar(0, 49).brightnessClass).toBe('III');
    expect(classifyStar(0, 50).brightnessClass).toBe('II');
    expect(classifyStar(0, 199).brightnessClass).toBe('II');
    expect(classifyStar(0, 200).brightnessClass).toBe('Ib');
    expect(classifyStar(0, 499).brightnessClass).toBe('Ib');
    expect(classifyStar(0, 500).brightnessClass).toBe('Ia');
  });

  it('independencia cor x brilho: supergigante vermelha pode ser classe V (SDD Secao 4)', () => {
    expect(classifyStar(10000, 0)).toEqual({ colorClass: 'supergiant_red', brightnessClass: 'V' });
    // E o inverso: ana azul massivamente ativa nos ultimos 12 meses.
    expect(classifyStar(0, 500)).toEqual({ colorClass: 'dwarf_blue', brightnessClass: 'Ia' });
  });

  it('fora de dominio segue a politica do schema (GU-003 — nao inventar validacao)', () => {
    // NaN cai em supergiant_red (cor) e V (brilho); negativos em dwarf_blue/V;
    // Infinity no maior valor possivel; nao-inteiros nao sao arredondados.
    expect(classifyStar(NaN, NaN)).toEqual({ colorClass: 'supergiant_red', brightnessClass: 'V' });
    expect(classifyStar(-5, -5)).toEqual({ colorClass: 'dwarf_blue', brightnessClass: 'V' });
    expect(classifyStar(Infinity, Infinity)).toEqual({
      colorClass: 'supergiant_red',
      brightnessClass: 'Ia',
    });
    expect(classifyStar(12.7, 250.9)).toEqual({ colorClass: 'dwarf_blue', brightnessClass: 'Ib' });
  });
});

describe('normalizeClassifyRow — fronteira de dominio (decisao 5 do header)', () => {
  const raw = (over: Partial<Record<string, string | null>> = {}) =>
    normalizeClassifyRow({
      dev_id: '101',
      commits_total: '12',
      commits_12m: '5',
      color_class: null,
      brightness_class: null,
      ...over,
    });

  it('linha valida vira a linha tipada (BIGINT do pg vem como texto)', () => {
    expect(raw()).toEqual({
      dev_id: 101,
      commits_total: 12,
      commits_12m: 5,
      color_class: null,
      brightness_class: null,
    });
    expect(raw({ commits_total: '9000000000000' }).commits_total).toBe(9_000_000_000_000);
  });

  it('classes pre-existentes passam intactas (para a comparacao de honesty)', () => {
    expect(
      raw({ color_class: 'dwarf_white', brightness_class: 'Ia' }),
    ).toMatchObject({ color_class: 'dwarf_white', brightness_class: 'Ia' });
  });

  it('metrica corrompida lanca com contexto (colorClass(NaN) viraria supergigante)', () => {
    expect(() => raw({ commits_total: 'abc' })).toThrow(TypeError);
    expect(() => raw({ commits_total: 'NaN' })).toThrow(/commits_total do dev 101/);
    expect(() => raw({ commits_total: '-1' })).toThrow(TypeError);
    expect(() => raw({ commits_12m: '1.5' })).toThrow(TypeError);
    expect(() => raw({ commits_total: '9007199254740993' })).toThrow(TypeError); // fora do safe int
  });

  it('dev_id fora do dominio u32 lanca (contrato devs_dev_id_u32_check)', () => {
    expect(() => raw({ dev_id: '0' })).toThrow(TypeError);
    expect(() => raw({ dev_id: '4294967296' })).toThrow(TypeError);
  });
});

describe('SQLs da classificacao — shape e ausencia de limiares (regra inviolavel #2)', () => {
  it('CLASSIFY_PAGE_SQL: keyset sobre a PK de devs com LIMIT de pagina', () => {
    expect(CLASSIFY_PAGE_SQL).toContain('FROM devs');
    expect(CLASSIFY_PAGE_SQL).toContain('WHERE dev_id > $1');
    // QUALIFICADO — `ORDER BY dev_id` sem qualificacao resolveria para a coluna
    // de saida (text, dev_id::text) e ordenaria lexicograficamente (bug medido).
    expect(CLASSIFY_PAGE_SQL).toContain('ORDER BY devs.dev_id');
    expect(CLASSIFY_PAGE_SQL).toContain('LIMIT $2');
  });

  it('UPDATE_CLASSES_SQL: delta zipped via unnest (arrays de tamanho igual)', () => {
    expect(UPDATE_CLASSES_SQL).toContain('UPDATE devs');
    expect(UPDATE_CLASSES_SQL).toContain('unnest($1::bigint[])');
    expect(UPDATE_CLASSES_SQL).toContain('unnest($2::text[])');
    expect(UPDATE_CLASSES_SQL).toContain('unnest($3::text[])');
    expect(UPDATE_CLASSES_SQL).toContain('WHERE devs.dev_id = u.dev_id');
  });

  it('NENHUM limiar ou nome de classe vaza para as SQLs (nem na const de pagina)', () => {
    const allSql = `${CLASSIFY_PAGE_SQL}\n${UPDATE_CLASSES_SQL}`;
    for (const forbidden of [
      'dwarf_blue',
      'dwarf_white',
      'giant_yellow',
      'giant_orange',
      'supergiant_red',
      'Ia',
      'Ib',
      'II',
      'III',
      'IV',
      'V',
      '10000',
      '5000',
      '2000',
      '500',
      '200',
      '100',
      '50',
      '10',
    ]) {
      expect(allSql.includes(forbidden)).toBe(false);
    }
  });

  it('registro em pipeline_runs: running no inicio, done com rows=scanned no fim', () => {
    expect(INSERT_RUN_RUNNING_SQL).toContain("'running'");
    expect(INSERT_RUN_DONE_SQL).toContain("'done'");
    expect(INSERT_RUN_DONE_SQL).toContain('rows = EXCLUDED.rows');
    expect(INSERT_RUN_RUNNING_SQL).toContain('ON CONFLICT (stage, target)');
  });
});

// ---------------------------------------------------------------------------
// Fakes do pool (cliente por run)
// ---------------------------------------------------------------------------

function pageRow(devId: number, commitsTotal: number, commits12m: number, stored: Partial<ClassifiedStored> = {}) {
  return {
    dev_id: String(devId),
    commits_total: String(commitsTotal),
    commits_12m: String(commits12m),
    color_class: stored.color_class ?? null,
    brightness_class: stored.brightness_class ?? null,
  };
}

interface ClassifiedStored {
  color_class: string;
  brightness_class: string;
}

class FakeClient {
  /** Paginas servidas em sequencia; fim da lista = fatia exaurida. */
  pages: Array<Array<Record<string, string | null>>> = [];
  /** Status do ultimo run em pipeline_runs (null = sem registro). */
  lastRunStatus: string | null = null;
  /** Cursor persistido em sync_cursors (null = sem registro). */
  cursorValue: number | null = null;

  queries: string[] = [];
  /** Parametros de cada UPDATE_CLASSES_SQL executado. */
  updateParams: unknown[][] = [];
  /** Parametros de cada CLASSIFY_PAGE_SQL executado: [cursor, pageSize]. */
  pageQueryParams: unknown[][] = [];
  /** Parametros de cada setSyncCursor: [cursor, scanId]. */
  setCursorCalls: Array<[number, string]> = [];
  /** Status registrado por INSERT em pipeline_runs ('running'/'done' — o
   *  literal vive no SQL, nao nos params). */
  insertedRunStatus: string[] = [];
  released = 0;

  release(): void {
    this.released += 1;
  }

  async end(): Promise<void> {
    this.queries.push('end');
  }

  async connect(): Promise<FakeClient> {
    return this;
  }

  async query(sql: string, params?: unknown[]): Promise<{ rows: Array<Record<string, string | null | Date>> }> {
    this.queries.push(sql);
    const trimmed = sql.trimStart();
    if (trimmed.startsWith('SELECT stage, cursor_value')) {
      return {
        rows:
          this.cursorValue === null
            ? []
            : [{ cursor_value: String(this.cursorValue), scan_id: 'scan', updated_at: new Date() }],
      };
    }
    if (trimmed.startsWith('SELECT status FROM pipeline_runs')) {
      return { rows: this.lastRunStatus === null ? [] : [{ status: this.lastRunStatus }] };
    }
    if (trimmed.startsWith('INSERT INTO pipeline_runs')) {
      this.insertedRunStatus.push(trimmed.includes("'done'") ? 'done' : 'running');
      return { rows: [] };
    }
    if (trimmed.startsWith('SELECT dev_id::text')) {
      this.pageQueryParams.push(params ?? []);
      return { rows: this.pages.shift() ?? [] };
    }
    if (trimmed.startsWith('UPDATE devs')) {
      this.updateParams.push(params ?? []);
      return { rows: [] };
    }
    if (trimmed.startsWith('INSERT INTO sync_cursors')) {
      this.setCursorCalls.push([Number(params?.[1]), String(params?.[2])]);
      return { rows: [] };
    }
    return { rows: [] };
  }
}

/** 5 devs com metricas que caem em 5 cores E 5 brilhos diferentes. */
function fiveDevPages(): Array<Array<Record<string, string | null>>> {
  return [
    [
      pageRow(101, 99, 0), // dwarf_blue / V
      pageRow(102, 100, 500), // dwarf_white / Ia
    ],
    [
      pageRow(103, 2000, 200), // giant_orange / Ib
      pageRow(104, 10000, 10), // supergiant_red / III
    ],
    [pageRow(105, 500, 50)], // giant_yellow / II
  ];
}

function fakePool(client: FakeClient): { pool: { connect(): Promise<PoolClient> } } {
  return { pool: { connect: async () => client as unknown as PoolClient } };
}

describe('classifyStars — fluxo com pool fake', () => {
  it('classifica em paginas, UPDATE zipped por pagina, cursor persistido, report completo', async () => {
    const client = new FakeClient();
    client.pages = fiveDevPages();
    const logged: string[] = [];

    const result = await classifyStars({ ...fakePool(client), pageSize: 2, log: (m) => logged.push(m) });

    expect(result).toMatchObject({
      scanned: 5,
      changed: 5,
      unchanged: 0,
      pages: 3,
      lastCursor: 105,
      resumedFrom: 0,
    });
    expect(result.distribution.byColor).toEqual({
      dwarf_blue: 1,
      dwarf_white: 1,
      giant_yellow: 1,
      giant_orange: 1,
      supergiant_red: 1,
    });
    expect(result.distribution.byBrightness).toEqual({ Ia: 1, Ib: 1, II: 1, III: 1, IV: 0, V: 1 });
    // 3 UPDATEs zipados por pagina (arrays por indice, mesmo tamanho).
    expect(client.updateParams).toEqual([
      [
        [101, 102],
        ['dwarf_blue', 'dwarf_white'],
        ['V', 'Ia'],
      ],
      [
        [103, 104],
        ['giant_orange', 'supergiant_red'],
        ['Ib', 'III'],
      ],
      [[105], ['giant_yellow'], ['II']],
    ]);
    // Checkpoint por pagina: cursor avanca e persiste (mesmo scan).
    expect(client.setCursorCalls.map(([cursor]) => cursor)).toEqual([102, 104, 105]);
    expect(client.setCursorCalls.every(([, scanId]) => scanId.length === 36)).toBe(true);
    // Auditoria pipeline_runs: running no inicio, done com rows no fim.
    expect(client.insertedRunStatus).toEqual(['running', 'done']);
    expect(client.released).toBe(1);
    // Log honesto por pagina + fechamento.
    expect(logged.some((m) => m.includes('pagina 3: 1 devs'))).toBe(true);
    expect(logged.some((m) => m.includes('run concluido: 5 varridos, 5 alterados, 0 ja corretos'))).toBe(true);
  });

  it('devs ja classificados corretamente viram unchanged e NAO geram UPDATE (honestidade)', async () => {
    const client = new FakeClient();
    client.pages = [
      [pageRow(101, 99, 0, { color_class: 'dwarf_blue', brightness_class: 'V' })],
      [pageRow(102, 100, 500, { color_class: 'dwarf_white', brightness_class: 'Ia' })],
    ];

    const result = await classifyStars({ ...fakePool(client), pageSize: 1 });

    expect(result).toMatchObject({ scanned: 2, changed: 0, unchanged: 2 });
    expect(client.updateParams).toEqual([]);
    // Distribuicao contempla os inalterados: e o estado-alvo da fatia.
    expect(result.distribution.byColor).toMatchObject({ dwarf_blue: 1, dwarf_white: 1 });
    expect(result.distribution.byBrightness).toMatchObject({ V: 1, Ia: 1 });
  });

  it('mistura: NULL e classe errada viram changed; igual fica unchanged', async () => {
    const client = new FakeClient();
    client.pages = [
      [
        pageRow(101, 99, 0, { color_class: 'supergiant_red', brightness_class: 'V' }), // cor errada
        pageRow(102, 2000, 200), // NULL (nunca classificada)
        pageRow(103, 10000, 10, { color_class: 'supergiant_red', brightness_class: 'III' }), // correta
      ],
    ];

    const result = await classifyStars({ ...fakePool(client), pageSize: 10 });

    expect(result).toMatchObject({ scanned: 3, changed: 2, unchanged: 1 });
    expect(client.updateParams).toEqual([
      [
        [101, 102],
        ['dwarf_blue', 'giant_orange'],
        ['V', 'Ib'],
      ],
    ]);
  });

  it('fatia vazia: zero paginas, distribuicao zerada, run done com rows 0', async () => {
    const client = new FakeClient();
    client.pages = [];

    const result = await classifyStars({ ...fakePool(client), pageSize: 100 });

    expect(result).toMatchObject({ scanned: 0, changed: 0, unchanged: 0, pages: 0, lastCursor: 0 });
    expect(result.distribution).toEqual(emptyDistribution());
    expect(client.updateParams).toEqual([]);
    expect(client.insertedRunStatus).toEqual(['running', 'done']);
  });

  it('retomada: run anterior interrompido (error) retoma do cursor persistido', async () => {
    const client = new FakeClient();
    client.lastRunStatus = 'error';
    client.cursorValue = 204;
    client.pages = [[pageRow(300, 99, 0), pageRow(400, 100, 500)]];

    const logged: string[] = [];
    const result = await classifyStars({ ...fakePool(client), pageSize: 10, log: (m) => logged.push(m) });

    expect(logged.some((m) => m.includes('retomando do cursor 204'))).toBe(true);
    expect(result).toMatchObject({ scanned: 2, resumedFrom: 204, lastCursor: 400 });
    // Primeira pagina le a partir do cursor; a segunda (vazia) encerra o run.
    expect(client.pageQueryParams).toEqual([
      [204, 10],
      [400, 10],
    ]);
    expect(client.updateParams).toEqual([
      [
        [300, 400],
        ['dwarf_blue', 'dwarf_white'],
        ['V', 'Ia'],
      ],
    ]);
  });

  it('run anterior concluido (done): varredura do zero mesmo com cursor persistido', async () => {
    const client = new FakeClient();
    client.lastRunStatus = 'done';
    client.cursorValue = 999;
    client.pages = [[pageRow(101, 99, 0)]];

    const result = await classifyStars({ ...fakePool(client), pageSize: 10 });

    expect(result.resumedFrom).toBe(0);
    expect(result.scanned).toBe(1);
  });

  it('primeiro run sem nenhum registro: varredura do zero', async () => {
    const client = new FakeClient();
    client.pages = [[pageRow(101, 99, 0)]];
    const result = await classifyStars({ ...fakePool(client), pageSize: 10 });
    expect(result.resumedFrom).toBe(0);
    expect(result.scanned).toBe(1);
  });

  it('linha corrompida aborta com o dev_id (nunca classe inventada)', async () => {
    const client = new FakeClient();
    client.pages = [
      [
        { dev_id: '7', commits_total: 'abc', commits_12m: '0', color_class: null, brightness_class: null },
      ],
    ];
    await expect(classifyStars({ ...fakePool(client), pageSize: 10 })).rejects.toThrow(
      /commits_total do dev 7/,
    );
  });

  it('pageSize invalido e RangeError', async () => {
    const client = new FakeClient();
    await expect(classifyStars({ ...fakePool(client), pageSize: 0 })).rejects.toThrow(RangeError);
    await expect(classifyStars({ ...fakePool(client), pageSize: 1.5 })).rejects.toThrow(RangeError);
  });

  it('formatClassifyReport traz as contagens e a distribuicao (regra 6)', () => {
    const result = {
      scanned: 5,
      changed: 5,
      unchanged: 0,
      pages: 3,
      lastCursor: 105,
      resumedFrom: 0,
      distribution: {
        byColor: { dwarf_blue: 1, dwarf_white: 1, giant_yellow: 1, giant_orange: 1, supergiant_red: 1 },
        byBrightness: { Ia: 1, Ib: 1, II: 1, III: 1, IV: 0, V: 1 },
      },
      elapsedMs: 42,
    };
    const report = formatClassifyReport(result);
    expect(report).toContain('5 varridos (5 alterados, 0 ja corretos)');
    expect(report).toContain('dwarf_blue=1');
    expect(report).toContain('supergiant_red=1');
    expect(report).toContain('Ia=1');
  });
});

describe('CLI classify-stars — parse e run com deps injetaveis', () => {
  it('reusa parseSyncDevsArgs (mesmo contrato de --page-size do sync)', () => {
    expect(parseSyncDevsArgs([])).toEqual({ pageSize: CLASSIFY_PAGE_SIZE });
    expect(parseSyncDevsArgs(['--page-size', '100'])).toEqual({ pageSize: 100 });
    expect(() => parseSyncDevsArgs(['--page-size', '0'])).toThrow(RangeError);
    expect(() => parseSyncDevsArgs(['--nope'])).toThrow(RangeError);
  });
});

// ---------------------------------------------------------------------------
// Parte 2 — integracao contra Postgres local (aceite #4: 1000 amostrados)
// ---------------------------------------------------------------------------

async function probePostgres(): Promise<boolean> {
  const probe = new Pool({ ...pgConfigFromEnv(), database: 'postgres', max: 1, connectionTimeoutMillis: 2000 });
  try {
    await probe.query('SELECT 1');
    return true;
  } catch {
    return false;
  } finally {
    await probe.end();
  }
}

const postgresAvailable = await probePostgres();

const PG_TEST_DATABASE = 'universe_test_classify_pg';
const TEST_TIMEOUT_MS = 60_000;

const SEED_COUNT = 1000;
/** Metricas deterministas: varrem as 5 faixas de cor e as 6 de brilho. */
function seedCommits(i: number): { commitsTotal: number; commits12m: number } {
  return { commitsTotal: (i * 137) % 15000, commits12m: (i * 7919) % 600 };
}

/** Distribuicao pura esperada das metricas do seed (funcoes do schema). */
function expectedSeedDistribution() {
  const distribution = emptyDistribution();
  for (let i = 1; i <= SEED_COUNT; i += 1) {
    const { commitsTotal, commits12m } = seedCommits(i);
    const star = classifyStar(commitsTotal, commits12m);
    distribution.byColor[star.colorClass] += 1;
    distribution.byBrightness[star.brightnessClass] += 1;
  }
  return distribution;
}

describe.skipIf(!postgresAvailable)('classifyStars — integracao real no Postgres local', () => {
  let adminPg: Pool;
  let pool: Pool;

  beforeAll(async () => {
    adminPg = new Pool({ ...pgConfigFromEnv(), database: 'postgres', max: 1 });
    await adminPg.query(`DROP DATABASE IF EXISTS ${PG_TEST_DATABASE} WITH (FORCE)`);
    await adminPg.query(`CREATE DATABASE ${PG_TEST_DATABASE}`);
    pool = new Pool({ ...pgConfigFromEnv(), database: PG_TEST_DATABASE, max: 4 });
    await runMigrations(pool, defaultMigrationsDir(import.meta.url));
    await pool.query(
      `INSERT INTO devs (dev_id, login, commits_total, commits_12m, repos_count, stars_received)
       SELECT i, 'classify-dev-' || i, (i * 137) % 15000, (i * 7919) % 600, 0, 0
       FROM generate_series(1, ${SEED_COUNT}) AS i`,
    );
  }, TEST_TIMEOUT_MS);

  afterAll(async () => {
    if (pool) await pool.end();
    await adminPg.query(`DROP DATABASE IF EXISTS ${PG_TEST_DATABASE} WITH (FORCE)`);
    await adminPg.end();
  }, TEST_TIMEOUT_MS);

  async function runProcessor(pageSize: number) {
    const logged: string[] = [];
    const result = await classifyStars({
      pool,
      pageSize,
      log: (m) => logged.push(m),
    });
    return { result, logged };
  }

  /** Seleciona dev_id + metricas + classes e confere 1 a 1 com a funcao pura. */
  async function assertEveryRowMatchesPure(): Promise<void> {
    const rows = await pool.query(
      `SELECT dev_id::text, commits_total::text, commits_12m::text,
              color_class, brightness_class
       FROM devs ORDER BY dev_id`,
    );
    expect(rows.rows.length).toBe(SEED_COUNT);
    for (const row of rows.rows) {
      const expected = classifyStar(Number(row.commits_total), Number(row.commits_12m));
      expect({
        dev_id: row.dev_id,
        color_class: row.color_class,
        brightness_class: row.brightness_class,
      }).toEqual({
        dev_id: String(row.dev_id),
        color_class: expected.colorClass,
        brightness_class: expected.brightnessClass,
      });
    }
  }

  it(
    'aceite #4: 1000 devs classificados no banco batem com a funcao pura aplicada ao mesmo input',
    async () => {
      const { result } = await runProcessor(100);

      // 10 paginas de 100; nada pre-classificado -> tudo alterado do NULL.
      expect(result).toMatchObject({ scanned: SEED_COUNT, changed: SEED_COUNT, unchanged: 0, pages: 10 });
      expect(result.resumedFrom).toBe(0);
      // Distribuicao do report == distribuicao pura do seed (soma 1000).
      expect(result.distribution).toEqual(expectedSeedDistribution());
      const colorTotal = Object.values(result.distribution.byColor).reduce((a, b) => a + b, 0);
      const brightnessTotal = Object.values(result.distribution.byBrightness).reduce((a, b) => a + b, 0);
      expect(colorTotal).toBe(SEED_COUNT);
      expect(brightnessTotal).toBe(SEED_COUNT);

      await assertEveryRowMatchesPure();
    },
    TEST_TIMEOUT_MS,
  );

  it(
    'idempotencia: segundo run identico altera 0 (todos "ja corretos") e nao reescreve nada',
    async () => {
      const { result } = await runProcessor(100);

      expect(result).toMatchObject({ scanned: SEED_COUNT, changed: 0, unchanged: SEED_COUNT });
      // Distribuicao continua sendo a do estado-alvo (inalterada).
      expect(result.distribution).toEqual(expectedSeedDistribution());
      await assertEveryRowMatchesPure();
    },
    TEST_TIMEOUT_MS,
  );

  it(
    'reescrita: 500 devs com classes erradas pre-gravadas sao corrigidos (changed=500, unchanged=500)',
    async () => {
      // Corrompe a metade do universo com classes erradas (regra de teste).
      await pool.query(
        `UPDATE devs SET color_class = 'dwarf_white', brightness_class = 'V'
         WHERE dev_id % 2 = 0`,
      );

      const { result } = await runProcessor(100);

      expect(result).toMatchObject({ scanned: SEED_COUNT, changed: 500, unchanged: 500 });
      expect(result.distribution).toEqual(expectedSeedDistribution());
      await assertEveryRowMatchesPure();
    },
    TEST_TIMEOUT_MS,
  );

  it(
    'retomada real: run interrompido retoma do cursor persistido sem perder paginas',
    async () => {
      // Simula run abortado na pagina do dev 500: status 'error' + cursor 500.
      await pool.query(`UPDATE pipeline_runs SET status = 'error' WHERE stage = $1 AND target = $2`, [
        CLASSIFY_STAGE,
        CLASSIFY_TARGET,
      ]);
      const client = await pool.connect();
      try {
        await setSyncCursor(client, CLASSIFY_STAGE, 500, randomUUID());
      } finally {
        client.release();
      }

      const { result } = await runProcessor(50);

      // Varredura so da metade restante; a outra metade veio de run anterior.
      expect(result).toMatchObject({ scanned: 500, resumedFrom: 500 });
      expect(result.changed + result.unchanged).toBe(500);
      await assertEveryRowMatchesPure();
    },
    TEST_TIMEOUT_MS,
  );
});