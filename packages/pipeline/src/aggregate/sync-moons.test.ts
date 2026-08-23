// Testes do sync de luas dos planetas (GU-701): delta de issues/PRs abertos
// (repos.issues_open / repos.prs_open, migration 015) a partir das contagens
// brutas de mv_repo_moons (ClickHouse).
//
// Parte 1 — unit (client ClickHouse fake + pool fake, sem rede): formula do
//   delta NO TS (regra #2 — o SQL so agrega countIf bruto); clamp de delta
//   negativo sinalizado (regra 6 — nunca silencioso); validacao de dominio na
//   fronteira (UInt64 corrompido e INT32 estourado abortam); shape das
//   queries; fluxo de paginas por keyset (SummingMergeTree consolidado);
//   unresolved contado (repo da MV sem linha em repos); contagens e
//   pipeline_runs com stage/target proprios.

import type { ClickHouseClient } from '@clickhouse/client';
import type { PoolClient } from 'pg';
import { describe, expect, it } from 'vitest';
import {
  MOONS_PAGE_SQL,
  SYNC_MOONS_STAGE,
  SYNC_MOONS_TARGET,
  UPDATE_REPOS_MOONS_SQL,
  moonsDeltaFromRow,
  syncMoons,
  type MoonsRowRaw,
} from './sync-moons.js';

// ---------------------------------------------------------------------------
// Parte 1 — formula do delta e validacao (fronteira do agregador)
// ---------------------------------------------------------------------------

describe('moonsDeltaFromRow — formula do delta no TS (regra #2)', () => {
  it('issues_open = opened + reopened - closed; prs_open = opened + reopened - closed - merged', () => {
    expect(
      moonsDeltaFromRow({
        repo_id: 42,
        issues_opened: 10,
        issues_reopened: 2,
        issues_closed: 5,
        prs_opened: 8,
        prs_reopened: 1,
        prs_closed: 3,
        prs_merged: 4,
      }),
    ).toEqual({ repo_id: 42, issuesOpen: 7, prsOpen: 2, clamped: false });
  });

  it('PR merged NAO emite closed (medido em amostra real): merged sai da formula', () => {
    // 10 abertos, 0 closed, 6 merged -> 4 abertos (nao 10).
    expect(
      moonsDeltaFromRow({
        repo_id: 7,
        issues_opened: 0,
        issues_reopened: 0,
        issues_closed: 0,
        prs_opened: 10,
        prs_reopened: 0,
        prs_closed: 0,
        prs_merged: 6,
      }),
    ).toEqual({ repo_id: 7, issuesOpen: 0, prsOpen: 4, clamped: false });
  });

  it('delta negativo (janela parcial: closed > opened) e clamp sinalizado, nunca silencioso', () => {
    const delta = moonsDeltaFromRow({
      repo_id: 99,
      issues_opened: 1,
      issues_reopened: 0,
      issues_closed: 50,
      prs_opened: 2,
      prs_reopened: 0,
      prs_closed: 100,
      prs_merged: 30,
    });
    expect(delta).toEqual({ repo_id: 99, issuesOpen: 0, prsOpen: 0, clamped: true });
  });

  it('UInt64 como string e aceito (JSONEachRow do ClickHouse)', () => {
    expect(
      moonsDeltaFromRow({
        repo_id: '42',
        issues_opened: '10',
        issues_reopened: '2',
        issues_closed: '5',
        prs_opened: '8',
        prs_reopened: '1',
        prs_closed: '3',
        prs_merged: '4',
      }),
    ).toEqual({ repo_id: 42, issuesOpen: 7, prsOpen: 2, clamped: false });
  });

  it('valor corrompido ou fora do dominio aborta (nunca lua inventada)', () => {
    const base: MoonsRowRaw = {
      repo_id: 1,
      issues_opened: 1,
      issues_reopened: 0,
      issues_closed: 0,
      prs_opened: 0,
      prs_reopened: 0,
      prs_closed: 0,
      prs_merged: 0,
    };
    expect(() => moonsDeltaFromRow({ ...base, repo_id: -1 })).toThrow(TypeError);
    expect(() => moonsDeltaFromRow({ ...base, repo_id: '4294967296' })).toThrow(TypeError);
    expect(() => moonsDeltaFromRow({ ...base, issues_closed: '-5' })).toThrow(TypeError);
    expect(() => moonsDeltaFromRow({ ...base, prs_merged: '2.5' })).toThrow(TypeError);
    // Dominio das colunas INT do Postgres (INT32): contagem acima estoura.
    expect(() => moonsDeltaFromRow({ ...base, issues_opened: '2147483648' })).toThrow(TypeError);
  });
});

// ---------------------------------------------------------------------------
// Parte 1 — shape das queries (constantes testaveis)
// ---------------------------------------------------------------------------

describe('queries do sync de luas — shape testavel', () => {
  it('MOONS_PAGE_SQL: consolidacao de SummingMergeTree (sum + GROUP BY) + keyset', () => {
    expect(MOONS_PAGE_SQL).toContain('FROM mv_repo_moons');
    expect(MOONS_PAGE_SQL).toContain('sum(issues_opened) AS issues_opened');
    expect(MOONS_PAGE_SQL).toContain('sum(prs_merged) AS prs_merged');
    expect(MOONS_PAGE_SQL).toContain('GROUP BY repo_id');
    expect(MOONS_PAGE_SQL).toContain('repo_id > {cursor:UInt32}');
    expect(MOONS_PAGE_SQL).toContain('LIMIT {pageSize:UInt32}');
  });

  it('UPDATE por unnest zipped — convergente, nunca append', () => {
    expect(UPDATE_REPOS_MOONS_SQL).toContain('UPDATE repos');
    expect(UPDATE_REPOS_MOONS_SQL).toContain('unnest($1::bigint[]) AS repo_id');
    expect(UPDATE_REPOS_MOONS_SQL).toContain('unnest($2::int[]) AS issues_open');
    expect(UPDATE_REPOS_MOONS_SQL).toContain('unnest($3::int[]) AS prs_open');
    expect(UPDATE_REPOS_MOONS_SQL).not.toContain('INSERT');
  });
});

// ---------------------------------------------------------------------------
// Parte 1 — fluxo de paginas, contagens e pipeline_runs (fakes, sem rede)
// ---------------------------------------------------------------------------

/** Client ClickHouse fake: serve paginas por keyset sobre a PK (repo_id). */
class FakeClickHouse {
  rows: MoonsRowRaw[] = [];
  queries: string[] = [];

  async query(params: {
    query: string;
    query_params?: Record<string, unknown>;
    format?: string;
  }): Promise<{ json: <T>() => Promise<T> }> {
    this.queries.push(params.query);
    const cursor = Number(params.query_params?.['cursor'] ?? 0);
    const pageSize = Number(params.query_params?.['pageSize']);
    const page = this.rows
      .filter((row) => Number(row.repo_id) > cursor)
      .sort((a, b) => Number(a.repo_id) - Number(b.repo_id))
      .slice(0, pageSize);
    return { json: async <T>() => page as T };
  }
}

/** Pool/Client fake: responde por conteudo da SQL. */
class FakePoolClient {
  sqls: string[] = [];
  /** Todas as chamadas com parametros (para inspecionar pipeline_runs). */
  calls: Array<{ sql: string; params: unknown[] }> = [];
  /** repo_ids que existem em `repos` (o UPDATE "acha" so estes). */
  existingRepoIds: Set<number> = new Set();
  lastUpdateParams: unknown[][] = [];
  released = 0;

  release(): void {
    this.released += 1;
  }

  query(sql: string, params?: unknown[]): { rows: unknown[]; rowCount?: number } {
    this.sqls.push(sql);
    this.calls.push({ sql, params: params ?? [] });
    if (sql.trimStart().startsWith('UPDATE repos')) {
      this.lastUpdateParams.push(params ?? []);
      const repoIds = (params?.[0] as number[] | undefined) ?? [];
      const touched = repoIds.filter((id) => this.existingRepoIds.has(id)).length;
      return { rows: [], rowCount: touched };
    }
    return { rows: [] };
  }
}

function fakePoolOf(client: FakePoolClient): { connect(): Promise<PoolClient> } {
  return { connect: async () => client as unknown as PoolClient };
}

describe('syncMoons — unit (fluxo de paginas, contagens e pipeline_runs)', () => {
  it('fluxo completo: keyset avanca, UPDATE por pagina, contagens justas, run registrado', async () => {
    const ch = new FakeClickHouse();
    ch.rows = [
      {
        repo_id: 1,
        issues_opened: 10,
        issues_reopened: 2,
        issues_closed: 5,
        prs_opened: 8,
        prs_reopened: 1,
        prs_closed: 3,
        prs_merged: 4,
      },
      {
        repo_id: 2,
        issues_opened: 1,
        issues_reopened: 0,
        issues_closed: 50,
        prs_opened: 0,
        prs_reopened: 0,
        prs_closed: 0,
        prs_merged: 0,
      },
      {
        repo_id: 3,
        issues_opened: 0,
        issues_reopened: 0,
        issues_closed: 0,
        prs_opened: 5,
        prs_reopened: 0,
        prs_closed: 1,
        prs_merged: 1,
      },
    ];
    const client = new FakePoolClient();
    client.existingRepoIds.add(1).add(3); // repo 2 NAO existe em repos

    const logged: string[] = [];
    const result = await syncMoons({
      clickhouse: ch as unknown as ClickHouseClient,
      pool: fakePoolOf(client),
      pageSize: 2, // 2 paginas: [1,2] depois [3]
      log: (message) => logged.push(message),
    });

    expect(result).toEqual({
      lidos: 3,
      inseridos: 0,
      atualizados: 2, // repos 1 e 3
      marcados: 0,
      semLogin: 0,
      unresolved: 1, // repo 2 da MV sem linha em repos
      clamps: 1, // repo 2 (issues delta -49)
      lastCursor: 3,
      resumedFrom: 0,
      elapsedMs: expect.any(Number),
    });
    // Keyset avancou em 2 paginas + 1 pagina vazia de terminacao (cursor 0 -> 2 -> 3 -> fim).
    expect(ch.queries).toHaveLength(3);
    expect(ch.queries.every((sql) => sql === MOONS_PAGE_SQL)).toBe(true);
    // Update por pagina com os deltas zipped (issues, prs) na ordem dos repos.
    expect(client.lastUpdateParams).toEqual([
      [[1, 2], [7, 0], [2, 0]],
      [[3], [0], [3]],
    ]);
    // pipeline_runs: abertura 'running' + fechamento 'done' com stage/target
    // (passados como parametros, nunca inline no SQL).
    const runSqls = client.sqls.filter((sql) => sql.includes('INSERT INTO pipeline_runs'));
    expect(runSqls).toHaveLength(2);
    const runParams = client.calls
      .filter((call) => call.sql.includes('INSERT INTO pipeline_runs'))
      .map((call) => call.params[0]);
    expect(runParams).toEqual([SYNC_MOONS_STAGE, SYNC_MOONS_STAGE]);
    const runTargets = client.calls
      .filter((call) => call.sql.includes('INSERT INTO pipeline_runs'))
      .map((call) => call.params[1]);
    expect(runTargets).toEqual([SYNC_MOONS_TARGET, SYNC_MOONS_TARGET]);
    // Clamp logado ALTO com a formula bruta — corte nunca silencioso.
    expect(logged.some((message) => message.includes('ANOMALIA de janela parcial no repo 2'))).toBe(true);
    // Unresolved contado e logado.
    expect(logged.some((message) => message.includes('sem linha em repos'))).toBe(true);
  });

  it('janela vazia: nada escrito, run registrado com zeros', async () => {
    const ch = new FakeClickHouse();
    ch.rows = [];
    const client = new FakePoolClient();

    const result = await syncMoons({
      clickhouse: ch as unknown as ClickHouseClient,
      pool: fakePoolOf(client),
    });

    expect(result).toEqual({
      lidos: 0,
      inseridos: 0,
      atualizados: 0,
      marcados: 0,
      semLogin: 0,
      unresolved: 0,
      clamps: 0,
      lastCursor: 0,
      resumedFrom: 0,
      elapsedMs: expect.any(Number),
    });
    expect(client.lastUpdateParams).toEqual([]);
    expect(client.sqls.filter((sql) => sql.includes('INSERT INTO pipeline_runs'))).toHaveLength(2);
  });

  it('rejeita pageSize invalido', async () => {
    const ch = new FakeClickHouse();
    await expect(
      syncMoons({ clickhouse: ch as unknown as ClickHouseClient, pool: fakePoolOf(new FakePoolClient()), pageSize: 0 }),
    ).rejects.toThrow(RangeError);
  });

  it('client do pool e liberado ao fim (nunca vaza conexao)', async () => {
    const ch = new FakeClickHouse();
    const client = new FakePoolClient();
    await syncMoons({ clickhouse: ch as unknown as ClickHouseClient, pool: fakePoolOf(client) });
    expect(client.released).toBe(1);
  });
});