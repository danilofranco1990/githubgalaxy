// Testes da deteccao de buracos negros — GU-403 (L4-03).
//
// Parte 1 — unit (sem rede): `classifyBlackHole` pura cobre o modelo de tres
//   estados com as fronteiras EXATAS (12m exato = estrela — "mais de 12 meses"
//   e estrito; 24m exato = fora do universo — sem evento "nos ultimos 24
//   meses"), `monthsBefore` (aritmetica de calendario em UTC), `toUtcDate`/
//   `toClickHouseDateTime` (fronteira CH <-> Date, sem desvio de fuso) e a
//   forma das SQLs (stream com keyset + janela por parametro, varredura final
//   por temp table, UPDATE zipped — e a prova de que NENHUM limiar temporal
//   12/24/INTERVAL vaza para o SQL, regra inviolavel #2, mesmo precedente do
//   teste de shape do GU-402).
//
// Parte 2 — fluxo com fakes (ClickHouse com o MESMO filtro do STREAM_PAGE_SQL:
//   anchor = max da tabela, keyset actor_id > cursor, janela created_at >=
//   windowStart): tres estados no stream, 'out' na fronteira exata da janela,
//   varredura final (dev sem linha no stream e sem evento registrado),
//   missingInDevs, changed/unchanged, idempotencia do segundo run, events_raw
//   vazio (nada classificado, nada varrido — count() e a checagem, max de
//   tabela vazia nao e null), corrupcao com contexto, registros de
//   pipeline_runs, report e o CLI com deps injetaveis.

import type { ClickHouseClient } from '@clickhouse/client';
import type { Pool, PoolClient } from 'pg';
import { describe, expect, it } from 'vitest';
import { runClassifyBlackHoles } from '../cli.js';
import {
  ANCHOR_SQL,
  BH_CREATE_PROCESSED_TEMP_SQL,
  BH_INSERT_PROCESSED_TEMP_SQL,
  BH_PROCESSED_TEMP_TABLE,
  BLACK_HOLE_MONTHS,
  BLACK_HOLE_STATE_BLACK_HOLE,
  BLACK_HOLE_STATE_OUT,
  BLACK_HOLE_STATE_STAR,
  CLASSIFY_BLACK_HOLES_PAGE_SIZE,
  CLASSIFY_BLACK_HOLES_STAGE,
  CLASSIFY_BLACK_HOLES_TARGET,
  CURRENT_BLACK_HOLE_VALUES_SQL,
  INSERT_RUN_DONE_SQL,
  INSERT_RUN_RUNNING_SQL,
  OUT_OF_UNIVERSE_MONTHS,
  STREAM_PAGE_SQL,
  SWEEP_OUT_OF_UNIVERSE_SQL,
  UPDATE_BLACK_HOLE_SQL,
  classifyBlackHole,
  classifyBlackHoles,
  formatBlackHoleReport,
  monthsBefore,
  toClickHouseDateTime,
  toUtcDate,
} from './black-holes.js';

// ---------------------------------------------------------------------------
// Parte 1 — funcao pura (aceite #5: fronteiras temporais) e limites
// ---------------------------------------------------------------------------

describe('classifyBlackHole — tres estados com fronteiras EXATAS', () => {
  const anchor = new Date('2026-08-13T00:00:00Z');

  it('limiares como constantes nomeadas (12 e 24 meses — nunca literais soltos)', () => {
    expect(BLACK_HOLE_MONTHS).toBe(12);
    expect(OUT_OF_UNIVERSE_MONTHS).toBe(24);
  });

  it('estrela: ultimo evento ha menos de 12 meses (inclui ana negra classe V)', () => {
    expect(classifyBlackHole(anchor, new Date('2026-08-12T00:00:00Z'))).toBe(BLACK_HOLE_STATE_STAR);
    expect(classifyBlackHole(anchor, new Date('2025-08-14T00:00:00Z'))).toBe(BLACK_HOLE_STATE_STAR);
  });

  it('fronteira exata 12m: event no instante anchor-12m NAO e buraco negro ("mais de 12 meses" e estrito)', () => {
    const twelveMonthsAgo = monthsBefore(anchor, BLACK_HOLE_MONTHS);
    expect(twelveMonthsAgo.toISOString()).toBe('2025-08-13T00:00:00.000Z');
    expect(classifyBlackHole(anchor, twelveMonthsAgo)).toBe(BLACK_HOLE_STATE_STAR);
  });

  it('buraco negro: ultimo evento ha 12..24 meses (SDD Secao 2)', () => {
    expect(classifyBlackHole(anchor, new Date('2025-08-12T23:59:59Z'))).toBe(BLACK_HOLE_STATE_BLACK_HOLE);
    expect(classifyBlackHole(anchor, new Date('2025-02-13T00:00:00Z'))).toBe(BLACK_HOLE_STATE_BLACK_HOLE);
    // 1 segundo apos o limite inferior da janela de 24m: ainda buraco negro.
    expect(classifyBlackHole(anchor, new Date('2024-08-13T00:00:01Z'))).toBe(BLACK_HOLE_STATE_BLACK_HOLE);
  });

  it('fronteira exata 24m: event no instante anchor-24m NAO entra no universo ("nos ultimos 24 meses")', () => {
    const twentyFourMonthsAgo = monthsBefore(anchor, OUT_OF_UNIVERSE_MONTHS);
    expect(twentyFourMonthsAgo.toISOString()).toBe('2024-08-13T00:00:00.000Z');
    expect(classifyBlackHole(anchor, twentyFourMonthsAgo)).toBe(BLACK_HOLE_STATE_OUT);
  });

  it('fora do universo: ultimo evento alem de 24m (ADR-escala: "nao viram nem buraco negro")', () => {
    expect(classifyBlackHole(anchor, new Date('2024-08-12T23:59:59Z'))).toBe(BLACK_HOLE_STATE_OUT);
    expect(classifyBlackHole(anchor, new Date('2011-02-12T00:00:00Z'))).toBe(BLACK_HOLE_STATE_OUT);
  });

  it('dev sem evento registrado (null — sincronizado via API) -> fora do universo', () => {
    expect(classifyBlackHole(anchor, null)).toBe(BLACK_HOLE_STATE_OUT);
  });

  it('monthsBefore: aritmetica de CALENDARIO em UTC (nao 360 dias)', () => {
    expect(monthsBefore(new Date('2026-08-13T00:00:00Z'), 1).toISOString()).toBe('2026-07-13T00:00:00.000Z');
    // 31-Mar menos 1 mes: Fevereiro nao tem dia 31 — clampeia no ultimo dia (28-Fev).
    expect(monthsBefore(new Date('2026-03-31T00:00:00Z'), 1).toISOString()).toBe('2026-02-28T00:00:00.000Z');
    expect(() => monthsBefore(new Date(), 1.5)).toThrow(RangeError);
    expect(() => monthsBefore(new Date(), -1)).toThrow(RangeError);
  });

  it('toUtcDate: DateTime do ClickHouse ("YYYY-MM-DD HH:MM:SS", sem fuso) e interpretado como UTC', () => {
    const parsed = toUtcDate('2026-08-13 12:34:56', 'campo');
    expect(parsed.toISOString()).toBe('2026-08-13T12:34:56.000Z');
    // Iso com separador T (aceito por tolerancia) e com sufixo Z passam direto.
    expect(toUtcDate('2026-08-13T12:34:56.000Z', 'campo').toISOString()).toBe('2026-08-13T12:34:56.000Z');
    expect(() => toUtcDate('lixo', 'campo')).toThrow(/campo/);
  });

  it('toClickHouseDateTime: formato do parametro {windowStart:DateTime} (UTC)', () => {
    expect(toClickHouseDateTime(new Date('2026-08-13T12:34:56.789Z'))).toBe('2026-08-13 12:34:56');
  });
});

// ---------------------------------------------------------------------------
// Parte 2 — forma das SQLs e ausencia de limiares (regra inviolavel #2)
// ---------------------------------------------------------------------------

describe('SQLs da deteccao — stream, varredura e NENHUM limiar temporal', () => {
  it('ANCHOR_SQL: count() explicito + max(created_at) de events_raw (max de tabela vazia e epoca, nao null)', () => {
    expect(ANCHOR_SQL).toContain('FROM events_raw');
    expect(ANCHOR_SQL).toContain('count()');
    expect(ANCHOR_SQL).toContain('max(created_at) AS anchor');
  });

  it('STREAM_PAGE_SQL: keyset em actor_id, janela por pruning e group by da chave', () => {
    expect(STREAM_PAGE_SQL).toContain('FROM events_raw');
    expect(STREAM_PAGE_SQL).toContain('created_at >= {windowStart:DateTime}');
    expect(STREAM_PAGE_SQL).toContain('actor_id > {cursor:UInt32}');
    expect(STREAM_PAGE_SQL).toContain('max(created_at) AS last_event_at');
    expect(STREAM_PAGE_SQL).toContain('GROUP BY actor_id');
    expect(STREAM_PAGE_SQL).toContain('ORDER BY actor_id');
    expect(STREAM_PAGE_SQL).toContain('LIMIT {pageSize:UInt32}');
  });

  it('varredura final: temp table + estado out (in_universe=false, is_black_hole=false) + janela por PARAMETRO', () => {
    expect(SWEEP_OUT_OF_UNIVERSE_SQL).toContain(`NOT EXISTS (SELECT 1 FROM ${BH_PROCESSED_TEMP_TABLE}`);
    expect(SWEEP_OUT_OF_UNIVERSE_SQL).toContain('in_universe = TRUE');
    expect(SWEEP_OUT_OF_UNIVERSE_SQL).toContain('in_universe = FALSE');
    expect(SWEEP_OUT_OF_UNIVERSE_SQL).toContain('is_black_hole = FALSE');
    expect(SWEEP_OUT_OF_UNIVERSE_SQL).toContain('d.last_event_at IS NULL OR d.last_event_at <= $1::timestamptz');
  });

  it('flush: UPDATE zipped com estado + last_event_at como timestamptz zipped', () => {
    expect(UPDATE_BLACK_HOLE_SQL).toContain('UPDATE devs');
    expect(UPDATE_BLACK_HOLE_SQL).toContain('unnest($1::bigint[])');
    expect(UPDATE_BLACK_HOLE_SQL).toContain('unnest($2::boolean[])');
    expect(UPDATE_BLACK_HOLE_SQL).toContain('unnest($3::boolean[])');
    expect(UPDATE_BLACK_HOLE_SQL).toContain('unnest($4::timestamptz[])');
    expect(CURRENT_BLACK_HOLE_VALUES_SQL).toContain('ANY($1::bigint[])');
    expect(BH_CREATE_PROCESSED_TEMP_SQL).toContain(`CREATE TEMP TABLE ${BH_PROCESSED_TEMP_TABLE}`);
    expect(BH_INSERT_PROCESSED_TEMP_SQL).toContain('ON CONFLICT DO NOTHING');
  });

  it('NENHUM limiar de classificacao vaza para as SQLs (nem 12, nem 24, nem INTERVAL)', () => {
    const allSql = [
      ANCHOR_SQL,
      STREAM_PAGE_SQL,
      CURRENT_BLACK_HOLE_VALUES_SQL,
      UPDATE_BLACK_HOLE_SQL,
      BH_CREATE_PROCESSED_TEMP_SQL,
      BH_INSERT_PROCESSED_TEMP_SQL,
      SWEEP_OUT_OF_UNIVERSE_SQL,
      INSERT_RUN_RUNNING_SQL,
      INSERT_RUN_DONE_SQL,
    ].join('\n');
    for (const forbidden of ['12', '24', 'INTERVAL', 'MONTH']) {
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
// Fakes — ClickHouse (anchor + keyset do stream) e Postgres (por run)
// ---------------------------------------------------------------------------

interface StreamRow {
  actor_id: number;
  last_event_at: Date;
}

function chDateTime(date: Date): string {
  return date.toISOString().replace('T', ' ').slice(0, 19);
}

/**
 * Fake do ClickHouse com o MESMO filtro do STREAM_PAGE_SQL: a proxima pagina
 * e `actor_id > cursor` dentro da janela `created_at >= windowStart`. `anchor`
 * null => max da propria tabela (fiel ao ANCHOR_SQL); o count segue a tabela.
 */
class FakeBlackHoleClickHouse {
  rows: StreamRow[] = [];
  anchorOverride: Date | null = null;
  /** Descriacoes RAW do last_event_at por actor (teste de corrupcao: o parser
   *  recebe o que o ClickHouse serializaria — um lixo nunca chega filtrado do
   *  banco real, mas a fronteira de dominio TEM de abortar com contexto). */
  rawLastEventAt: Map<number, string> = new Map();
  pageCalls: Array<{ windowStart: Date; cursor: number; pageSize: number }> = [];
  anchorCalls = 0;
  closed = 0;

  async query(request: {
    query: string;
    query_params?: Record<string, unknown>;
  }): Promise<{ json<T>(): Promise<T> }> {
    if (request.query.includes('max(created_at) AS anchor')) {
      this.anchorCalls += 1;
      const anchor = this.anchorOverride ?? (this.rows.length === 0
        ? null
        : new Date(Math.max(...this.rows.map((row) => row.last_event_at.getTime()))));
      return {
        json: async <T>(): Promise<T> =>
          [{ events: String(this.rows.length), anchor: anchor === null ? null : chDateTime(anchor) }] as unknown as T,
      };
    }
    if (request.query.includes('FROM events_raw')) {
      const qp = request.query_params as { windowStart: string; cursor: number; pageSize: number };
      const windowStart = Date.parse(`${qp.windowStart.replace(' ', 'T')}Z`);
      this.pageCalls.push({ windowStart: new Date(windowStart), cursor: qp.cursor, pageSize: qp.pageSize });
      const rows = this.rows
        .filter(
          (row) =>
            row.actor_id > qp.cursor && row.last_event_at.getTime() >= windowStart,
        )
        .slice(0, qp.pageSize);
      return {
        json: async <T>(): Promise<T> =>
          rows.map((row) => ({
            actor_id: String(row.actor_id),
            last_event_at: this.rawLastEventAt.get(row.actor_id) ?? chDateTime(row.last_event_at),
          })) as unknown as T,
      };
    }
    throw new Error(`fake ClickHouse sem handler: ${request.query}`);
  }

  async close(): Promise<void> {
    this.closed += 1;
  }
}

/** Estado corrente de um dev em `devs` (o que o fake do PG devolve). */
interface FakeDevState {
  isBlackHole: boolean;
  inUniverse: boolean;
  lastEventAt: Date | null;
}

/** Fake do Postgres: pipeline_runs, estado corrente dos devs, delta zipped,
 *  temp table da varredura e rowCount configuravel da sweep. */
class FakePgClient {
  currentDevs: Map<number, FakeDevState> = new Map();
  sweptRowCount = 0;
  released = 0;

  queries: string[] = [];
  updateParams: unknown[][] = [];
  insertedRunStatus: string[] = [];
  processedInserts: number[][] = [];

  release(): void {
    this.released += 1;
  }

  async connect(): Promise<FakePgClient> {
    return this;
  }

  async end(): Promise<void> {
    this.queries.push('end');
  }

  async query(sql: string, params?: unknown[]): Promise<{ rows: unknown[]; rowCount?: number | null }> {
    this.queries.push(sql);
    const trimmed = sql.trimStart();
    if (trimmed.startsWith('SELECT dev_id, is_black_hole')) {
      const rows = [];
      for (const id of (params?.[0] as number[]) ?? []) {
        const dev = this.currentDevs.get(id);
        if (dev !== undefined) {
          rows.push({
            dev_id: String(id),
            is_black_hole: dev.isBlackHole,
            in_universe: dev.inUniverse,
            last_event_at: dev.lastEventAt,
          });
        }
      }
      return { rows, rowCount: rows.length };
    }
    if (trimmed.startsWith('INSERT INTO pipeline_runs')) {
      this.insertedRunStatus.push(trimmed.includes("'done'") ? 'done' : 'running');
      return { rows: [], rowCount: 0 };
    }
    if (trimmed.startsWith('UPDATE devs d')) {
      return { rows: [], rowCount: this.sweptRowCount };
    }
    if (trimmed.startsWith('UPDATE devs')) {
      this.updateParams.push(params ?? []);
      return { rows: [], rowCount: 0 };
    }
    if (trimmed.startsWith(`INSERT INTO ${BH_PROCESSED_TEMP_TABLE}`)) {
      this.processedInserts.push((params?.[0] as number[]) ?? []);
      return { rows: [], rowCount: 0 };
    }
    if (trimmed.startsWith('DROP TABLE')) {
      return { rows: [], rowCount: 0 };
    }
    return { rows: [], rowCount: 0 };
  }
}

function deps(
  ch: FakeBlackHoleClickHouse,
  pg: FakePgClient,
): { clickhouse: ClickHouseClient; pool: { connect(): Promise<PoolClient> } } {
  return {
    clickhouse: ch as unknown as ClickHouseClient,
    pool: { connect: async () => pg as unknown as PoolClient },
  };
}

/** Cenario base: dev 101 estrela (5m), 202 buraco negro (18m), 404 fora na
 *  fronteira exata da janela (24m), 303 sem registro algum no stream. */
function baseScenario(): { ch: FakeBlackHoleClickHouse; pg: FakePgClient } {
  const ch = new FakeBlackHoleClickHouse();
  const anchor = new Date('2026-08-13T00:00:00Z');
  ch.rows = [
    { actor_id: 101, last_event_at: new Date('2026-08-12T19:00:00Z') },
    { actor_id: 202, last_event_at: new Date('2025-02-13T00:00:00Z') },
    { actor_id: 404, last_event_at: new Date('2024-08-13T00:00:00Z') }, // == windowStart: out
  ];
  ch.anchorOverride = anchor;
  const pg = new FakePgClient();
  // Devs existem em devs (synced) com o estado ainda nao classificado
  // (defaults da migration 010: in_universe=true, is_black_hole=false,
  // last_event_at=NULL). 303: sync via API (org member), sem evento no
  // Archive — nunca no stream.
  for (const actor of [101, 202, 404]) {
    pg.currentDevs.set(actor, { isBlackHole: false, inUniverse: true, lastEventAt: null });
  }
  pg.currentDevs.set(303, { isBlackHole: false, inUniverse: true, lastEventAt: null });
  return { ch, pg };
}

// ---------------------------------------------------------------------------
// Parte 3 — fluxo (decisoes 1-5 do header)
// ---------------------------------------------------------------------------

describe('classifyBlackHoles — fluxo com fakes', () => {
  it('tres estados no stream + varredura final do dev sem evento (T1)', async () => {
    const { ch, pg } = baseScenario();
    const logged: string[] = [];

    const result = await classifyBlackHoles({ ...deps(ch, pg), pageSize: 2, log: (m) => logged.push(m) });

    expect(result).toMatchObject({
      scanned: 3,
      changed: 3,
      unchanged: 0,
      missingInDevs: 0,
      sweptOut: 0,
      pages: 2,
      elapsedMs: expect.any(Number),
    });
    // Estados-ALVO: 101 estrela, 202 buraco negro, 404 fora (fronteira exata).
    expect(result.distribution.byState).toEqual({ star: 1, 'black-hole': 1, out: 1 });
    // Janela passada ao stream: ancora - 24m em UTC. 3 chamadas: a ultima e
    // a pagina VAZIA que termina o loop (nao conta em `pages` — mesma semantica
    // do teste de fluxo do GU-402).
    expect(ch.pageCalls).toEqual([
      { windowStart: new Date('2024-08-13T00:00:00Z'), cursor: 0, pageSize: 2 },
      { windowStart: new Date('2024-08-13T00:00:00Z'), cursor: 202, pageSize: 2 },
      { windowStart: new Date('2024-08-13T00:00:00Z'), cursor: 404, pageSize: 2 },
    ]);
    // UPDATE zipped por pagina (estado, in_universe, last_event_at ISO).
    expect(pg.updateParams).toEqual([
      [
        [101, 202],
        [false, true],
        [true, true],
        ['2026-08-12T19:00:00.000Z', '2025-02-13T00:00:00.000Z'],
      ],
      [[404], [false], [false], ['2024-08-13T00:00:00.000Z']],
    ]);
    // 303 (fora do stream) e a varredura final: dev marcado in_universe=false.
    expect(pg.sweptRowCount).toBe(0); // sem sweep visual da cena base — ver T2
    expect(pg.insertedRunStatus).toEqual(['running', 'done']);
    expect(pg.released).toBe(1);
    expect(logged.some((m) => m.includes('ancora 2026-08-13T00:00:00.000Z'))).toBe(true);
    expect(logged.some((m) => m.includes('run concluido: 3 varridos, 3 alterados'))).toBe(true);
  });

  it('varredura final (T2): dev sem evento registrado e dev fora da janela viram out', async () => {
    const { ch, pg } = baseScenario();
    pg.sweptRowCount = 2;
    pg.currentDevs.set(505, { isBlackHole: false, inUniverse: true, lastEventAt: new Date('2024-01-01T00:00:00Z') });

    const result = await classifyBlackHoles({ ...deps(ch, pg), pageSize: 10 });

    // Sweep (com windowStart como parametro) devolve 2 devs ao estado out:
    // 303 (last_event_at NULL) e 505 (ultimo evento fora da janela de 24m).
    expect(result.sweptOut).toBe(2);
    expect(pg.queries.some((q) => q.includes('in_universe = FALSE'))).toBe(true);
    // O parametro da sweep e o instante windowStart — nunca um literal de mes.
    expect(pg.queries.some((q) => q.includes('$1::timestamptz'))).toBe(true);
  });

  it('idempotencia (T3): segundo run nao reescreve nada e a varredura nao re-marca', async () => {
    const { ch, pg } = baseScenario();
    // Estado corrente JA correto (inclui o 303 ja fora do universo).
    pg.currentDevs.set(101, { isBlackHole: false, inUniverse: true, lastEventAt: new Date('2026-08-12T19:00:00Z') });
    pg.currentDevs.set(202, { isBlackHole: true, inUniverse: true, lastEventAt: new Date('2025-02-13T00:00:00Z') });
    pg.currentDevs.set(404, { isBlackHole: false, inUniverse: false, lastEventAt: new Date('2024-08-13T00:00:00Z') });
    pg.currentDevs.set(303, { isBlackHole: false, inUniverse: false, lastEventAt: null });

    const result = await classifyBlackHoles({ ...deps(ch, pg), pageSize: 10 });

    expect(result).toMatchObject({ scanned: 3, changed: 0, unchanged: 3, sweptOut: 0 });
    expect(pg.updateParams).toEqual([]); // nada reescrito
    // Mesmo assim, os varridos entram na temp table (a varredura nao os re-marca).
    expect(pg.processedInserts).toEqual([[101, 202, 404]]);
  });

  it('missingInDevs: dev do stream sem linha em devs e contado e logado (regra 6)', async () => {
    const { ch, pg } = baseScenario();
    ch.rows.push({ actor_id: 606, last_event_at: new Date('2026-08-01T00:00:00Z') });
    const logged: string[] = [];

    const result = await classifyBlackHoles({ ...deps(ch, pg), pageSize: 10, log: (m) => logged.push(m) });

    expect(result.missingInDevs).toBe(1);
    expect(logged.some((m) => m.includes('dev 606 do streaming sem linha em devs'))).toBe(true);
  });

  it('events_raw vazio: nada classificado, nada varrido, run registrado (count() e a checagem)', async () => {
    const ch = new FakeBlackHoleClickHouse();
    ch.rows = [];
    const pg = new FakePgClient();
    pg.currentDevs.set(303, { isBlackHole: false, inUniverse: true, lastEventAt: null });
    const logged: string[] = [];

    const result = await classifyBlackHoles({ ...deps(ch, pg), log: (m) => logged.push(m) });

    expect(result).toMatchObject({ scanned: 0, changed: 0, sweptOut: 0, pages: 0, anchor: null });
    expect(result.distribution.byState).toEqual({ star: 0, 'black-hole': 0, out: 0 });
    expect(pg.insertedRunStatus).toEqual(['running', 'done']);
    // Nenhuma sweep (rowCount 0 do fake) e nenhuma reescrita do dev 303.
    expect(pg.updateParams).toEqual([]);
    expect(logged.some((m) => m.includes('events_raw vazio'))).toBe(true);
  });

  it('linha corrompida aborta com contexto (nunca metrica inventada)', async () => {
    const ch = new FakeBlackHoleClickHouse();
    ch.anchorOverride = new Date('2026-08-13T00:00:00Z');
    ch.rows = [{ actor_id: 7, last_event_at: new Date('2026-08-01T00:00:00Z') }];
    // last_event_at RAW corrompido: o parser recebe o que o CH serializaria.
    ch.rawLastEventAt.set(7, 'lixo');
    const pg = new FakePgClient();
    await expect(
      classifyBlackHoles({ ...deps(ch, pg), pageSize: 10 }),
    ).rejects.toThrow(/last_event_at do dev 7/);

    const overActor = new FakeBlackHoleClickHouse();
    overActor.anchorOverride = new Date('2026-08-13T00:00:00Z');
    // actor_id acima do dominio u32 chega ao parser (UInt32 nao valeria, fake sim).
    overActor.rows = [{ actor_id: 4_294_967_296, last_event_at: new Date('2026-08-01T00:00:00Z') }];
    await expect(
      classifyBlackHoles({ ...deps(overActor, pg), pageSize: 10 }),
    ).rejects.toThrow(/actor_id/);
  });

  it('pageSize invalido e RangeError', async () => {
    const { ch, pg } = baseScenario();
    await expect(classifyBlackHoles({ ...deps(ch, pg), pageSize: 0 })).rejects.toThrow(RangeError);
    await expect(classifyBlackHoles({ ...deps(ch, pg), pageSize: 1.5 })).rejects.toThrow(RangeError);
  });

  it('formatBlackHoleReport traz contagens, estados, ancora e varredura (regra 6)', () => {
    const report = formatBlackHoleReport({
      scanned: 3,
      changed: 2,
      unchanged: 1,
      sweptOut: 7,
      missingInDevs: 0,
      pages: 2,
      anchor: new Date('2026-08-13T00:00:00Z'),
      distribution: { byState: { star: 1, 'black-hole': 1, out: 1 } },
      elapsedMs: 42,
    });
    expect(report).toContain('classify-black-holes ok (2 paginas, 42ms)');
    expect(report).toContain('3 varridos (2 alterados, 1 ja corretos)');
    expect(report).toContain('varredura final: 7 devs fora do universo (in_universe=false)');
    expect(report).toContain('star=1, black-hole=1, out=1');
    expect(report).toContain('soma estados: 3 (== scanned: true)');
    expect(report).toContain('ancora: 2026-08-13T00:00:00.000Z');

    const empty = formatBlackHoleReport({
      scanned: 0,
      changed: 0,
      unchanged: 0,
      sweptOut: 0,
      missingInDevs: 0,
      pages: 0,
      anchor: null,
      distribution: { byState: { star: 0, 'black-hole': 0, out: 0 } },
      elapsedMs: 5,
    });
    expect(empty).toContain('SEM DADOS (events_raw vazio — nada classificado)');
  });
});

// ---------------------------------------------------------------------------
// Parte 4 — CLI (deps injetaveis)
// ---------------------------------------------------------------------------

describe('CLI classify-black-holes — run com deps injetaveis', () => {
  it('roda o fluxo e imprime o relatorio; nao toca process.exitCode no sucesso', async () => {
    const { ch, pg } = baseScenario();
    const out: string[] = [];
    let exitCode: number | undefined;
    await runClassifyBlackHoles(['--page-size', '2'], {
      clickhouse: ch as unknown as ClickHouseClient,
      pool: pg as unknown as Pool,
      log: () => undefined,
      out: (m) => out.push(m),
      setExitCode: (code) => {
        exitCode = code;
      },
    });
    expect(out.join('\n')).toContain('classify-black-holes ok');
    expect(out.join('\n')).toContain('black-hole=1');
    expect(exitCode).toBeUndefined();
    expect(pg.queries.at(-1)).toBe('end'); // pool fechado no finally
    expect(ch.closed).toBe(1);
  });

  it('falha do fluxo vira exit code 1 com a mensagem logada (nunca sai em silencio)', async () => {
    const ch = new FakeBlackHoleClickHouse();
    ch.anchorOverride = new Date('2026-08-13T00:00:00Z');
    ch.rows = [{ actor_id: 7, last_event_at: new Date('2026-08-01T00:00:00Z') }];
    ch.rawLastEventAt.set(7, 'lixo');
    const pg = new FakePgClient();
    const logged: string[] = [];
    let exitCode: number | undefined;
    await runClassifyBlackHoles([], {
      clickhouse: ch as unknown as ClickHouseClient,
      pool: pg as unknown as Pool,
      log: (m) => logged.push(m),
      out: () => undefined,
      setExitCode: (code) => {
        exitCode = code;
      },
    });
    expect(exitCode).toBe(1);
    expect(logged.some((m) => m.includes('falha ao classificar buracos negros: '))).toBe(true);
    expect(pg.queries.at(-1)).toBe('end');
    expect(ch.closed).toBe(1);
  });
});

describe('constantes de pagina e claves', () => {
  it('defaults consistentes: pagina 50k e chaves de stage/target', () => {
    expect(CLASSIFY_BLACK_HOLES_PAGE_SIZE).toBe(50_000);
    expect(CLASSIFY_BLACK_HOLES_STAGE).toBe('classify-black-holes');
    expect(CLASSIFY_BLACK_HOLES_TARGET).toBe('devs');
  });
});