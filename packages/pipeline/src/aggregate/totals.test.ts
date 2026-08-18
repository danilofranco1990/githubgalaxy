// Testes de mv_dev_totals (GU-107) — totais correntes por dev, materializados
// por REFRESH (nao por MV incremental; ver header do DDL e do totals.ts).
//
// Parte 1 — unit (client ClickHouse fake, sem rede): windowStartMonth, a
//   sequencia do refresh (TRUNCATE stage -> INSERT SELECT -> EXCHANGE TABLES ->
//   TRUNCATE stage) e o shape da SQL (derivacao das MVs irmais), falha relanca.
// Parte 2 — integracao contra ClickHouse local (skipIf probe de 2s, banco
//   proprio universe_test_totals, DDLs lidos do repo): MV == oraculo
//   independente sobre events_raw; janela rolante com dados cruzando a
//   fronteira de mes (criterio 3); recalculado vs acumulado; idempotencia;
//   reparo do loader herdado das MVs irmais (adversarial + compensacao);
//   leitura completa em < 30s (criterio 4).

import { createClient, type ClickHouseClient } from '@clickhouse/client';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { clickhouseConfigFromEnv } from '../ingest/loader.js';
import type { EventRow } from '../ingest/parser.js';
import { compensateRepairedHour } from './mv.js';
import {
  MV_DEV_TOTALS,
  MV_DEV_TOTALS_STAGE,
  refreshDevTotals,
  TOTALS_WINDOW_MONTHS,
  windowStartMonth,
} from './totals.js';

const REPO_ROOT = fileURLToPath(new URL('../../../../', import.meta.url));
const SCHEMA_SQL_PATH = join(REPO_ROOT, 'infra/clickhouse/schema.sql');
const MV_COMMITS_SQL_PATH = join(REPO_ROOT, 'infra/clickhouse/mv_dev_commits_monthly.sql');
const MV_LANGUAGE_SQL_PATH = join(REPO_ROOT, 'infra/clickhouse/mv_dev_language_monthly.sql');
const MV_STARS_SQL_PATH = join(REPO_ROOT, 'infra/clickhouse/mv_repo_stars.sql');
const TOTALS_SQL_PATH = join(REPO_ROOT, 'infra/clickhouse/mv_dev_totals.sql');

// Banco proprio para este arquivo (padrao dos testes de integracao de L1).
const TEST_DATABASE = 'universe_test_totals';
const LONG_TIMEOUT_MS = 60_000;

// ---------------------------------------------------------------------------
// Parte 1 — unit (client fake, sem rede)
// ---------------------------------------------------------------------------

/** Client ClickHouse fake: grava comandos, responde count() fixo. */
class FakeClickHouse {
  commands: string[] = [];
  queries: string[] = [];
  countResult = '42';
  /** Quando retorna true para a query, o comando lanca. */
  failOnCommand?: (query: string) => boolean;

  async query(params: {
    query: string;
    format?: string;
  }): Promise<{ json: <T>() => Promise<T> }> {
    this.queries.push(params.query);
    return {
      json: async <T>() => [{ devs: this.countResult }] as T,
    };
  }

  async command(params: { query: string }): Promise<void> {
    if (this.failOnCommand?.(params.query)) {
      throw new Error('falha simulada');
    }
    this.commands.push(params.query);
  }
}

/** Divide um arquivo de DDL em statements (o client ClickHouse exige 1 por command). */
function splitSqlStatements(sql: string): string[] {
  const withoutComments = sql
    .split('\n')
    .filter((line) => !line.trim().startsWith('--'))
    .join('\n');
  return withoutComments
    .split(/;\s*\n/)
    .map((statement) => statement.trim())
    .filter((statement) => statement.length > 0)
    .map((statement) => `${statement};`);
}

describe('windowStartMonth — inicio da janela de 12 meses (toYYYYMM)', () => {
  it('12 meses inclusivos: aritmetica real de meses (nao base-100)', () => {
    expect(windowStartMonth(202607)).toBe(202508);
    expect(windowStartMonth(201202)).toBe(201103);
    expect(windowStartMonth(202001)).toBe(201902);
    expect(TOTALS_WINDOW_MONTHS).toBe(12);
  });
});

describe('refreshDevTotals — unit (client fake)', () => {
  it('sequencia atomica: TRUNCATE stage, INSERT, EXCHANGE, TRUNCATE stage', async () => {
    const fake = new FakeClickHouse();
    const logged: string[] = [];
    const result = await refreshDevTotals(
      fake as unknown as ClickHouseClient,
      (m) => logged.push(m),
    );
    expect(result).toEqual({ devs: 42, elapsedMs: expect.any(Number) });
    expect(fake.commands).toHaveLength(4);
    expect(fake.commands[0]).toBe(`TRUNCATE TABLE ${MV_DEV_TOTALS_STAGE}`);
    expect(fake.commands[1]).toContain(`INSERT INTO ${MV_DEV_TOTALS_STAGE}`);
    expect(fake.commands[2]).toBe(`EXCHANGE TABLES ${MV_DEV_TOTALS} AND ${MV_DEV_TOTALS_STAGE}`);
    expect(fake.commands[3]).toBe(`TRUNCATE TABLE ${MV_DEV_TOTALS_STAGE}`);
    expect(fake.queries).toHaveLength(1);
    expect(fake.queries[0]).toContain(`SELECT count() AS devs FROM ${MV_DEV_TOTALS}`);
    expect(logged.some((m) => m.includes('42 devs'))).toBe(true);
  });

  it('INSERT SELECT deriva das MVs irmais e da criacao via CreateEvent', async () => {
    const fake = new FakeClickHouse();
    await refreshDevTotals(fake as unknown as ClickHouseClient, () => undefined);
    const insertSql = fake.commands[1];
    // commits derivam de mv_dev_commits_monthly, com janela rolante.
    expect(insertSql).toContain('FROM mv_dev_commits_monthly');
    expect(insertSql).toContain('sum(g.commits) AS commits_total');
    expect(insertSql).toContain('sumIf(g.commits, g.month >= toYYYYMM(w.window_start))');
    expect(insertSql).toContain('INTERVAL 11 MONTH AS window_start');
    // toDate(numerico) e unix timestamp; a janela so e exata com YYYYMMDD como
    // string + formato explicito (medido no 24.8).
    expect(insertSql).toContain("toDate(toString(max(month) * 100 + 1), '%Y%m%d')");
    // repos_count deriva de mv_dev_language_monthly (repos distintos com push).
    expect(insertSql).toContain('uniqExact(repo_id) AS repos_count');
    expect(insertSql).toContain('FROM mv_dev_language_monthly');
    // stars_received: soma de mv_repo_stars dos repos criados (CreateEvent ref='').
    expect(insertSql).toContain('sum(star.stars) AS stars_received');
    expect(insertSql).toContain('LEFT JOIN mv_repo_stars AS star');
    expect(insertSql).toContain("event_type = 'CreateEvent' AND ref = ''");
    // Base pushers UNION DISTINCT criadores; colunas coalescidas a 0.
    expect(insertSql).toContain('UNION DISTINCT');
    expect(insertSql).toContain('coalesce(c.commits_total, 0)');
  });

  it('falha no INSERT relanca e NAO executa EXCHANGE nem TRUNCATE final', async () => {
    const fake = new FakeClickHouse();
    fake.failOnCommand = (query) => query.includes('INSERT INTO');
    await expect(
      refreshDevTotals(fake as unknown as ClickHouseClient, () => undefined),
    ).rejects.toThrow('falha simulada');
    expect(fake.commands).toHaveLength(1);
    expect(fake.commands.some((q) => q.includes('EXCHANGE'))).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Parte 2 — integracao ClickHouse local
// ---------------------------------------------------------------------------

async function probeClickHouse(): Promise<boolean> {
  const config = clickhouseConfigFromEnv();
  try {
    const response = await fetch(`${config.url}/ping`, { signal: AbortSignal.timeout(2000) });
    return response.ok;
  } catch {
    return false;
  }
}

const clickHouseAvailable = await probeClickHouse();

interface TotalsRow {
  actor_id: string | number;
  commits_total: string | number;
  commits_12m: string | number;
  repos_count: string | number;
  stars_received: string | number;
}

interface NormalizedTotals {
  actor_id: number;
  commits_total: number;
  commits_12m: number;
  repos_count: number;
  stars_received: number;
}

const READ_TOTALS_SQL =
  `SELECT actor_id, commits_total, commits_12m, repos_count, stars_received ` +
  `FROM mv_dev_totals ORDER BY actor_id`;

async function queryTotals(ch: ClickHouseClient, sql: string = READ_TOTALS_SQL): Promise<NormalizedTotals[]> {
  const result = await ch.query({ query: sql, format: 'JSONEachRow' });
  const rows = await result.json<TotalsRow>();
  return rows.map((row) => ({
    actor_id: Number(row.actor_id),
    commits_total: Number(row.commits_total),
    commits_12m: Number(row.commits_12m),
    repos_count: Number(row.repos_count),
    stars_received: Number(row.stars_received),
  }));
}

/**
 * Oráculo independente: as mesmas definicoes computadas DIRETO de events_raw
 * (nao le as MVs irmais — prova que o refresh deriva o valor certo, nao que
 * copiou um erro das MVs). Janela de 12 meses ancorada no max month dos dados.
 */
function oracleSql(): string {
  return `
    SELECT
      a.actor_id AS actor_id,
      coalesce(c.commits_total, 0) AS commits_total,
      coalesce(c.commits_12m, 0) AS commits_12m,
      coalesce(r.repos_count, 0) AS repos_count,
      coalesce(s.stars_received, 0) AS stars_received
    FROM
    (
        SELECT actor_id FROM events_raw WHERE event_type = 'PushEvent' GROUP BY actor_id
        UNION DISTINCT
        SELECT actor_id FROM events_raw WHERE event_type = 'CreateEvent' AND ref = '' GROUP BY actor_id
    ) AS a
    LEFT JOIN
    (
        SELECT
          e.actor_id AS actor_id,
          sumIf(e.push_distinct_size, e.event_type = 'PushEvent') AS commits_total,
          sumIf(e.push_distinct_size, e.event_type = 'PushEvent' AND e.month >= {windowStart:UInt32}) AS commits_12m
        FROM (SELECT actor_id, event_type, push_distinct_size, toYYYYMM(created_at) AS month FROM events_raw) AS e
        GROUP BY e.actor_id
    ) AS c ON c.actor_id = a.actor_id
    LEFT JOIN
    (
        SELECT actor_id, uniqExactIf(repo_id, event_type = 'PushEvent') AS repos_count
        FROM events_raw GROUP BY actor_id
    ) AS r ON r.actor_id = a.actor_id
    LEFT JOIN
    (
        SELECT
          creator.actor_id AS actor_id,
          sum(star.stars) AS stars_received
        FROM
        (
            SELECT DISTINCT actor_id, repo_id
            FROM events_raw WHERE event_type = 'CreateEvent' AND ref = ''
        ) AS creator
        LEFT JOIN
        (
            SELECT repo_id, countIf(event_type = 'WatchEvent') AS stars
            FROM events_raw GROUP BY repo_id
        ) AS star ON star.repo_id = creator.repo_id
        GROUP BY creator.actor_id
    ) AS s ON s.actor_id = a.actor_id
    ORDER BY a.actor_id`;
}

async function maxMonth(ch: ClickHouseClient): Promise<number> {
  const result = await ch.query({
    query: 'SELECT max(toYYYYMM(created_at)) AS m FROM events_raw',
    format: 'JSONEachRow',
  });
  const rows = await result.json<{ m: string }>();
  return Number(rows[0]?.m ?? 0);
}

async function oracleTotals(ch: ClickHouseClient): Promise<NormalizedTotals[]> {
  const windowStart = windowStartMonth(await maxMonth(ch));
  const result = await ch.query({
    query: oracleSql(),
    query_params: { windowStart },
    format: 'JSONEachRow',
  });
  const rows = await result.json<TotalsRow>();
  return rows.map((row) => ({
    actor_id: Number(row.actor_id),
    commits_total: Number(row.commits_total),
    commits_12m: Number(row.commits_12m),
    repos_count: Number(row.repos_count),
    stars_received: Number(row.stars_received),
  }));
}

function pushRow(
  id: number,
  actorId: number,
  login: string,
  createdAt: string,
  distinct: number,
  repoId: number,
): EventRow {
  return {
    event_id: id,
    event_type: 'PushEvent',
    actor_id: actorId,
    actor_login: login,
    repo_id: repoId,
    repo_name: `owner/repo_${repoId}`,
    org_id: null,
    created_at: createdAt,
    push_distinct_size: distinct,
    push_size: distinct,
    ref: 'refs/heads/main',
    action: '',
  };
}

function createRepoRow(id: number, actorId: number, login: string, createdAt: string, repoId: number): EventRow {
  return {
    event_id: id,
    event_type: 'CreateEvent',
    actor_id: actorId,
    actor_login: login,
    repo_id: repoId,
    repo_name: `owner/repo_${repoId}`,
    org_id: null,
    created_at: createdAt,
    push_distinct_size: 0,
    push_size: 0,
    // Criacao de repo: payload.ref e null -> '' (proxy de ref_type=repository).
    ref: '',
    action: '',
  };
}

function createBranchRow(id: number, actorId: number, login: string, createdAt: string, repoId: number): EventRow {
  return {
    ...createRepoRow(id, actorId, login, createdAt, repoId),
    ref: 'refs/heads/main',
    action: '',
  };
}

function watchRow(id: number, actorId: number, login: string, createdAt: string, repoId: number): EventRow {
  return {
    event_id: id,
    event_type: 'WatchEvent',
    actor_id: actorId,
    actor_login: login,
    repo_id: repoId,
    repo_name: `owner/repo_${repoId}`,
    org_id: null,
    created_at: createdAt,
    push_distinct_size: 0,
    push_size: 0,
    ref: '',
    action: '',
  };
}

describe.skipIf(!clickHouseAvailable)('mv_dev_totals — integracao ClickHouse local', () => {
  let ch: ClickHouseClient;

  beforeAll(async () => {
    // Banco proprio; DDLs versionados lidos do repositorio e aplicados (isso
    // tambem valida que os arquivos aplicam limpos, do jeito do compose).
    const admin = createClient(clickhouseConfigFromEnv());
    await admin.command({ query: 'DROP DATABASE IF EXISTS universe_test_totals' });
    await admin.command({ query: 'CREATE DATABASE universe_test_totals' });
    await admin.close();

    ch = createClient({ ...clickhouseConfigFromEnv(), database: TEST_DATABASE });
    await ch.command({ query: await readFile(SCHEMA_SQL_PATH, 'utf8') });
    await ch.command({ query: await readFile(MV_COMMITS_SQL_PATH, 'utf8') });
    await ch.command({ query: await readFile(MV_LANGUAGE_SQL_PATH, 'utf8') });
    await ch.command({ query: await readFile(MV_STARS_SQL_PATH, 'utf8') });
    // mv_dev_totals.sql tem 2 CREATE TABLE (tabela servida + stage): o client
    // exige 1 statement por command — o split espelha o --queries-file.
    for (const statement of splitSqlStatements(await readFile(TOTALS_SQL_PATH, 'utf8'))) {
      await ch.command({ query: statement });
    }
  }, LONG_TIMEOUT_MS);

  afterAll(async () => {
    if (ch) {
      await ch.close();
    }
    const admin = createClient(clickhouseConfigFromEnv());
    await admin.command({ query: 'DROP DATABASE IF EXISTS universe_test_totals' });
    await admin.close();
  }, LONG_TIMEOUT_MS);

  it(
    'refresh == oraculo: commits, repos_count e stars_received por dev (criterios 1, 2 e 5)',
    async () => {
      // Lote inicial: atores 1xx/repos 50x/998/999, meses 2026-06 e 2026-07
      // (dados de 2025 entram no teste seguinte, para provar a janela).
      await ch.insert({
        table: 'events_raw',
        values: [
          // 101 alice: cria 501 e 502; 10 commits em 2026-06, 2 em 2026-07.
          createRepoRow(1, 101, 'alice', '2026-06-01 08:00:00', 501),
          createRepoRow(2, 101, 'alice', '2026-06-28 09:00:00', 502),
          pushRow(3, 101, 'alice', '2026-06-10 10:00:00', 4, 501),
          pushRow(4, 101, 'alice', '2026-06-30 23:50:00', 6, 502),
          pushRow(5, 101, 'alice', '2026-07-01 00:10:00', 2, 502),
          // 102 bob: cria 503; 7 commits em 2026-06, 1 em 2026-07.
          createRepoRow(6, 102, 'bob', '2026-06-02 08:00:00', 503),
          pushRow(7, 102, 'bob', '2026-06-15 08:00:00', 7, 503),
          pushRow(8, 102, 'bob', '2026-07-05 08:00:00', 1, 503),
          // 103 carol: watcher puro — NAO pode virar linha (sem push, sem criacao).
          watchRow(9, 103, 'carol', '2026-06-20 10:00:00', 501),
          watchRow(10, 103, 'carol', '2026-07-02 10:00:00', 501),
          watchRow(11, 103, 'carol', '2026-07-03 10:00:00', 502),
          watchRow(12, 103, 'carol', '2026-06-25 10:00:00', 503),
          watchRow(13, 103, 'carol', '2026-07-04 10:00:00', 999),
          // 104 dani: cria 998 sem nunca dar push — tem linha (criador).
          createRepoRow(14, 104, 'dani', '2026-06-05 10:00:00', 998),
          // 105 eve: star no repo 998 (criado pela dani).
          watchRow(15, 105, 'eve', '2026-07-06 10:00:00', 998),
          // 106 felipe: CreateEvent de BRANCH no repo 501 — nao e criacao.
          createBranchRow(16, 106, 'felipe', '2026-06-03 10:00:00', 501),
        ],
        format: 'JSONEachRow',
      });

      const logged: string[] = [];
      const result = await refreshDevTotals(ch, (m) => logged.push(m));
      expect(result.devs).toBe(3);
      expect(logged.some((m) => m.includes('3 devs'))).toBe(true);

      const mv = await queryTotals(ch);
      const oracle = await oracleTotals(ch);
      expect(mv).toEqual(oracle);
      expect(mv).toEqual([
        { actor_id: 101, commits_total: 12, commits_12m: 12, repos_count: 2, stars_received: 3 },
        { actor_id: 102, commits_total: 8, commits_12m: 8, repos_count: 1, stars_received: 1 },
        { actor_id: 104, commits_total: 0, commits_12m: 0, repos_count: 0, stars_received: 1 },
      ]);
      // Watcher puro e criador de branch nao geram linha.
      expect(mv.some((row) => row.actor_id === 103)).toBe(false);
      expect(mv.some((row) => row.actor_id === 106)).toBe(false);
    },
    LONG_TIMEOUT_MS,
  );

  it(
    'janela rolante: dados de 2025 contam em commits_total, NAO em commits_12m; ' +
      'virada de mes 2026-06/07 conta nos dois (criterio 3)',
    async () => {
      // 101 ganha commits FORA da janela (2025-01 e 2025-03): commits_total
      // sobe, commits_12m NAO — a janela foi reavaliada, nao acumulada.
      await ch.insert({
        table: 'events_raw',
        values: [
          pushRow(17, 101, 'alice', '2025-01-10 10:00:00', 3, 501),
          pushRow(18, 101, 'alice', '2025-03-20 10:00:00', 5, 501),
        ],
        format: 'JSONEachRow',
      });

      await refreshDevTotals(ch, () => undefined);
      const mv = await queryTotals(ch);
      const oracle = await oracleTotals(ch);
      expect(mv).toEqual(oracle);
      const alice = mv.find((row) => row.actor_id === 101);
      expect(alice).toEqual({ actor_id: 101, commits_total: 20, commits_12m: 12, repos_count: 2, stars_received: 3 });
      // Virada de mes: o push de 2026-06-30 23:50 e o de 2026-07-01 00:10
      // estao DENTRO da janela (202508..202607) — os 12 de commits_12m sao
      // exatamente 4+6+2 (2026-06 e 2026-07, fronteira cruzada).
      const bob = mv.find((row) => row.actor_id === 102);
      expect(bob).toEqual({ actor_id: 102, commits_total: 8, commits_12m: 8, repos_count: 1, stars_received: 1 });
    },
    LONG_TIMEOUT_MS,
  );

  it(
    'novo push no mes corrente: refresh recalcula (commits_total e commits_12m sobem)',
    async () => {
      await ch.insert({
        table: 'events_raw',
        values: [pushRow(19, 101, 'alice', '2026-07-10 10:00:00', 9, 501)],
        format: 'JSONEachRow',
      });

      await refreshDevTotals(ch, () => undefined);
      const mv = await queryTotals(ch);
      expect(mv).toEqual(await oracleTotals(ch));
      expect(mv.find((row) => row.actor_id === 101)).toEqual({
        actor_id: 101,
        commits_total: 29,
        commits_12m: 21,
        repos_count: 2, // mesmo repo 501 -> repos_count inalterado
        stars_received: 3,
      });
    },
    LONG_TIMEOUT_MS,
  );

  it(
    'idempotente: refresh duplicado produz a mesma tabela',
    async () => {
      const before = await queryTotals(ch);
      await refreshDevTotals(ch, () => undefined);
      await refreshDevTotals(ch, () => undefined);
      expect(await queryTotals(ch)).toEqual(before);
      expect(await queryTotals(ch)).toEqual(await oracleTotals(ch));
    },
    LONG_TIMEOUT_MS,
  );

  it(
    'reparo do loader: refresh herda o estado das MVs irmais (adversarial) e a ' +
      'compensacao + refresh restauram o oraculo',
    async () => {
      // Hora 2026-07-01-00: contem apenas o push de 2 commits (101, repo 502).
      // Reparo SEM compensacao: DELETE leve na fonte (MVs nao enxergam) +
      // re-INSERT do mesmo evento — o push fica contado duas vezes nas MVs
      // irmais e o refresh HERDA a duplicacao (contrato: reparo passa pela
      // compensacao antes do refresh; mv_dev_totals nao esta em REPAIRABLE_MVS).
      await ch.command({
        query:
          `ALTER TABLE events_raw DELETE ` +
          `WHERE toStartOfHour(created_at) = toDateTime('2026-07-01 00:00:00', 'UTC') ` +
          `SETTINGS mutations_sync = 2`,
      });
      await ch.insert({
        table: 'events_raw',
        values: [pushRow(5, 101, 'alice', '2026-07-01 00:10:00', 2, 502)],
        format: 'JSONEachRow',
      });

      await refreshDevTotals(ch, () => undefined);
      const duplicated = await queryTotals(ch);
      expect(duplicated.find((row) => row.actor_id === 101)).toEqual({
        actor_id: 101,
        commits_total: 31, // 29 + 2 duplicados
        commits_12m: 23,
        repos_count: 2,
        stars_received: 3,
      });

      // Compensacao do loader (GU-105/106): recompoe os grupos afetados nas
      // MVs irmais a partir de events_raw — e o refresh devolve o oraculo.
      const logged: string[] = [];
      await compensateRepairedHour(ch, new Date('2026-07-01T00:00:00Z'), (m) => logged.push(m));
      expect(logged.some((m) => m.includes('recompostos'))).toBe(true);

      await refreshDevTotals(ch, () => undefined);
      const mv = await queryTotals(ch);
      expect(mv).toEqual(await oracleTotals(ch));
      expect(mv.find((row) => row.actor_id === 101)).toEqual({
        actor_id: 101,
        commits_total: 29,
        commits_12m: 21,
        repos_count: 2,
        stars_received: 3,
      });
    },
    LONG_TIMEOUT_MS,
  );

  it(
    'leitura completa da MV em < 30s (criterio 4 — a query que alimenta L3)',
    async () => {
      const startedAt = performance.now();
      const mv = await queryTotals(ch);
      const elapsedMs = performance.now() - startedAt;
      expect(mv).toHaveLength(3);
      expect(elapsedMs).toBeLessThan(30_000);
    },
    LONG_TIMEOUT_MS,
  );
});
