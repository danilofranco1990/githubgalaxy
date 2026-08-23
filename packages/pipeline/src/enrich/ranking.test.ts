// Testes unitarios do ranking de repos (fila de resolucao de linguagem, GU-201).
//
// Sem rede: FakeClickHouse executa a SEMANTICA SQL da query do ranking sobre um
// dataset em memoria (filtro month >=, GROUP BY repo_id com sum/argMaxMerge,
// keyset HAVING, ORDER BY commits DESC + repo_id DESC, LIMIT) e captura a query
// string + params. FakePool responde repo_languages. O fake serializa UInt64
// (commits/pushes) como STRING — o mesmo comportamento do JSONEachRow real —
// para provar a coercao defensiva Number() do modulo.
//
// Cobertura (criterios GU-201 e D4):
//   #1/#5  ordenacao decrescente por commits com empate resolvido por repo_id
//          desc e repos resolvidos que nunca reaparecem na fila
//   #3     paginacao por cursor keyset: pagina 2 continua exatamente depois da
//          pagina 1, sem pular nem duplicar; chunk todo resolvido varre ate
//          achar nao-resolvido; exhausted quando a MV acaba
//   --     UInt64-as-string (coercao), shape da query (MV, month >=, ORDER BY,
//          HAVING keyset so com cursor, LIMIT), bordas (mv vazia, pageSize >
//          total, pageSize=1, params invalidos)

import type { ClickHouseClient } from '@clickhouse/client';
import type { Pool } from 'pg';
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_SCAN_CHUNK,
  listRepoRankingPage,
  monthStartForWindow,
  MV_REPO_COMMITS,
  type RepoRankingCursor,
  type RepoRankingPage,
  type RepoRankingRow,
} from './ranking.js';

// ---------------------------------------------------------------------------
// Fakes
// ---------------------------------------------------------------------------

/** Linha da MV em memoria: um grupo (repo_id, month). */
interface FakeMvRow {
  repo_id: number;
  month: number;
  commits: number;
  pushes: number;
  repo_name: string;
}

function mvRow(
  repoId: number,
  month: number,
  commits: number,
  pushes?: number,
  repoName?: string,
): FakeMvRow {
  return {
    repo_id: repoId,
    month,
    commits,
    pushes: pushes ?? commits,
    repo_name: repoName ?? `owner/repo_${repoId}`,
  };
}

/** Cliente ClickHouse fake: executa a semantica SQL das DUAS etapas do ranking. */
class FakeClickHouse {
  rows: FakeMvRow[] = [];
  queries: string[] = [];
  params: Array<Record<string, unknown>> = [];

  async query(params: {
    query: string;
    query_params?: Record<string, unknown>;
    format?: string;
  }): Promise<{ json: <T>() => Promise<T> }> {
    this.queries.push(params.query);
    this.params.push(params.query_params ?? {});
    const p = params.query_params ?? {};
    const monthStart = Number(p.monthStart);
    const scanChunk = Number(p.scanChunk ?? DEFAULT_SCAN_CHUNK);

    // ETAPA 2 — nomes por repo_id IN (...): point lookup por chave primaria.
    if (Array.isArray(p.ids)) {
      const wanted = new Set<number>((p.ids as number[]).map(Number));
      const names = new Map<number, string>();
      for (const row of this.rows) {
        if (row.month < monthStart || !wanted.has(row.repo_id)) {
          continue;
        }
        names.set(row.repo_id, row.repo_name); // mes mais recente vence (argMax)
      }
      return {
        json: async <T>() =>
          [...names.entries()].map(([repoId, name]) => ({ repo_id: repoId, repo_name: name })) as T,
      };
    }

    // ETAPA 1 — ranking: GROUP BY repo_id com sum, keyset HAVING, ORDER BY,
    // LIMIT. SEM argMaxMerge (a MV guarda (repo_id, month); a etapa 2 resolve
    // os nomes).
    const groups = new Map<number, { repo_id: number; commits: number; pushes: number }>();
    for (const row of this.rows) {
      if (row.month < monthStart) {
        continue;
      }
      const group =
        groups.get(row.repo_id) ?? { repo_id: row.repo_id, commits: 0, pushes: 0 };
      group.commits += row.commits;
      group.pushes += row.pushes;
      groups.set(row.repo_id, group);
    }

    let result = [...groups.values()];
    result.sort((a, b) => b.commits - a.commits || b.repo_id - a.repo_id);
    const cursorCommits =
      p.cursorCommits === undefined ? null : Number(p.cursorCommits);
    const cursorRepoId = p.cursorRepoId === undefined ? null : Number(p.cursorRepoId);
    if (cursorCommits !== null && cursorRepoId !== null) {
      // Keyset HAVING: estritamente depois de (cursorCommits, cursorRepoId).
      result = result.filter(
        (row) =>
          row.commits < cursorCommits ||
          (row.commits === cursorCommits && row.repo_id < cursorRepoId),
      );
    }
    result = result.slice(0, scanChunk);

    return {
      json: async <T>() =>
        result.map((row) => ({
          repo_id: row.repo_id, // UInt32 -> number (JSONEachRow)
          commits_total: String(row.commits), // UInt64 -> string (JSONEachRow)
          pushes_total: String(row.pushes), // UInt64 -> string (JSONEachRow)
        })) as T,
    };
  }
}

/** Pool fake: repo_languages (repo_id BIGINT — node-postgres devolve string). */
class FakePool {
  resolvedRepoIds: number[] = [];
  queries: string[] = [];
  params: unknown[][] = [];

  async query(sql: string, values?: unknown[]): Promise<{ rows: { repo_id: string }[] }> {
    this.queries.push(sql);
    this.params.push(values ?? []);
    return { rows: this.resolvedRepoIds.map((id) => ({ repo_id: String(id) })) };
  }
}

function silentLog(): (message: string) => void {
  return () => undefined;
}

/** Ruleset (repo_id, commits, pushes) de uma pagina. */
function ruleSet(page: RepoRankingPage): Array<[number, number, number]> {
  return page.rows.map((row) => [row.repo_id, row.commits, row.pushes]);
}

// ---------------------------------------------------------------------------
// Testes
// ---------------------------------------------------------------------------

describe('listRepoRankingPage — unit (client ClickHouse fake, sem rede)', () => {
  it('ordena decrescente por commits e desempata por repo_id DESC (criterio #5)', async () => {
    const fake = new FakeClickHouse();
    // Dataset embaralhado de proposito: ordem de insercao nao deve importar.
    fake.rows = [
      mvRow(5, 202408, 5, 8),
      mvRow(2, 202408, 9, 12),
      mvRow(1, 202408, 5, 7),
      mvRow(4, 202408, 7, 10),
      mvRow(3, 202408, 9, 11),
    ];
    const pool = new FakePool();

    const page = await listRepoRankingPage({
      clickhouse: fake as unknown as ClickHouseClient,
      pool: pool as unknown as Pool,
      log: silentLog(),
    });

    // Empates: (9,3) antes de (9,2); (5,5) antes de (5,1) — repo_id DESC.
    expect(ruleSet(page)).toEqual([
      [3, 9, 11],
      [2, 9, 12],
      [4, 7, 10],
      [5, 5, 8],
      [1, 5, 7],
    ]);
    // UInt64 serializado como string pelo fake: o modulo coage com Number().
    expect(page.rows.every((row) => typeof row.commits === 'number')).toBe(true);
    expect(page.rows.every((row) => typeof row.pushes === 'number')).toBe(true);
    expect(page.exhausted).toBe(true);
    expect(page.nextCursor).toBeNull();
  });

  it('exclui repos ja em repo_languages: a fila e sempre o que falta (criterio #2)', async () => {
    const fake = new FakeClickHouse();
    fake.rows = [
      mvRow(1, 202408, 9),
      mvRow(2, 202408, 7),
      mvRow(3, 202408, 5),
      mvRow(4, 202408, 3),
      mvRow(5, 202408, 1),
    ];
    const pool = new FakePool();
    // Resolvidos no TOPO do ranking: 1 e 2.
    pool.resolvedRepoIds = [1, 2];

    const page = await listRepoRankingPage({
      clickhouse: fake as unknown as ClickHouseClient,
      pool: pool as unknown as Pool,
      log: silentLog(),
    });

    expect(ruleSet(page)).toEqual([
      [3, 5, 5],
      [4, 3, 3],
      [5, 1, 1],
    ]);
    expect(page.rows.some((row) => row.repo_id === 1 || row.repo_id === 2)).toBe(false);
    expect(page.scanned).toBe(5);
    expect(page.resolved_skipped).toBe(2);
    expect(page.exhausted).toBe(true);
    // A exclusao passa por uma query em repo_languages por varredura
    // (repo_id BIGINT como string no fake).
    expect(pool.queries).toHaveLength(1);
    expect(pool.queries[0]).toContain('FROM repo_languages WHERE repo_id = ANY($1)');
    expect(pool.params[0]).toEqual([[1, 2, 3, 4, 5]]);
  });

  it('repo_languages vazia: zero filtro (resolved_skipped = 0)', async () => {
    const fake = new FakeClickHouse();
    fake.rows = [mvRow(10, 202408, 4), mvRow(20, 202408, 2)];
    const pool = new FakePool();

    const page = await listRepoRankingPage({
      clickhouse: fake as unknown as ClickHouseClient,
      pool: pool as unknown as Pool,
      log: silentLog(),
    });

    expect(ruleSet(page)).toEqual([
      [10, 4, 4],
      [20, 2, 2],
    ]);
    expect(page.resolved_skipped).toBe(0);
    expect(pool.queries.length).toBeGreaterThan(0);
  });

  it('cursor: pagina 2 continua exatamente depois da pagina 1, sem pular nem duplicar', async () => {
    const fake = new FakeClickHouse();
    fake.rows = [
      mvRow(1, 202408, 9),
      mvRow(2, 202408, 7),
      mvRow(3, 202408, 5),
      mvRow(4, 202408, 3),
      mvRow(5, 202408, 1),
    ];
    const pool = new FakePool();
    const pageSize = 2;
    const collected: RepoRankingRow[] = [];

    let cursor: RepoRankingCursor | null = null;
    let exhausted = false;
    let guard = 0;
    while (!exhausted && guard < 10) {
      const page = await listRepoRankingPage({
        clickhouse: fake as unknown as ClickHouseClient,
        pool: pool as unknown as Pool,
        cursor,
        pageSize,
        log: silentLog(),
      });
      collected.push(...page.rows);
      cursor = page.nextCursor;
      exhausted = page.exhausted;
      guard += 1;
      // Cursor de pagina cheia no meio de chunk: ultima linha ENTREGUE
      // (nao-exhausted implica rows nao vazio).
      if (!page.exhausted) {
        const last = page.rows[page.rows.length - 1]!;
        expect(page.nextCursor).toEqual({
          commits: last.commits,
          repo_id: last.repo_id,
        });
      }
    }

    expect(
      collected.map((row) => [row.repo_id, row.commits]),
    ).toEqual([
      [1, 9],
      [2, 7],
      [3, 5],
      [4, 3],
      [5, 1],
    ]);
    // Paginas exaustas: 2 por pagina + 1 residual + 1 de confirmacao = 4.
    expect(guard).toBe(3);
    expect(exhausted).toBe(true);
  });

  it('cursor: chunk inteiro consumido na borda da pagina nao duplica a ultima linha', async () => {
    const fake = new FakeClickHouse();
    fake.rows = [
      mvRow(1, 202408, 9),
      mvRow(2, 202408, 7),
      mvRow(3, 202408, 5),
      mvRow(4, 202408, 3),
      mvRow(5, 202408, 1),
    ];
    const pool = new FakePool();
    // pageSize == scanChunk: a pagina enche EXATAMENTE na borda de um chunk
    // inteiramente consumido — cursor = ultima linha da varredura (== ultima
    // entregue). A proxima pagina deve comecar depois dela.
    const page1 = await listRepoRankingPage({
      clickhouse: fake as unknown as ClickHouseClient,
      pool: pool as unknown as Pool,
      cursor: null,
      pageSize: 2,
      scanChunk: 2,
      log: silentLog(),
    });
    expect(ruleSet(page1)).toEqual([
      [1, 9, 9],
      [2, 7, 7],
    ]);
    expect(page1.nextCursor).toEqual({ commits: 7, repo_id: 2 });
    expect(page1.exhausted).toBe(false);

    const page2 = await listRepoRankingPage({
      clickhouse: fake as unknown as ClickHouseClient,
      pool: pool as unknown as Pool,
      cursor: page1.nextCursor,
      pageSize: 2,
      scanChunk: 2,
      log: silentLog(),
    });
    expect(ruleSet(page2)).toEqual([
      [3, 5, 5],
      [4, 3, 3],
    ]);
    expect(page2.nextCursor).toEqual({ commits: 3, repo_id: 4 });

    const page3 = await listRepoRankingPage({
      clickhouse: fake as unknown as ClickHouseClient,
      pool: pool as unknown as Pool,
      cursor: page2.nextCursor,
      pageSize: 2,
      scanChunk: 2,
      log: silentLog(),
    });
    expect(ruleSet(page3)).toEqual([[5, 1, 1]]);
    expect(page3.exhausted).toBe(true);
    expect(page3.nextCursor).toBeNull();
  });

  it('chunk todo resolvido: varre ate achar nao-resolvido (sem loop infinito)', async () => {
    const fake = new FakeClickHouse();
    fake.rows = [
      mvRow(1, 202408, 11),
      mvRow(2, 202408, 10),
      mvRow(3, 202408, 9),
      mvRow(4, 202408, 8),
      mvRow(5, 202408, 7),
      mvRow(6, 202408, 6),
    ];
    const pool = new FakePool();
    pool.resolvedRepoIds = [1, 2, 3, 4]; // os 4 do topo estao resolvidos
    const pageSize = 2;
    const scanChunk = 2;

    const page = await listRepoRankingPage({
      clickhouse: fake as unknown as ClickHouseClient,
      pool: pool as unknown as Pool,
      pageSize,
      scanChunk,
      log: silentLog(),
    });

    // 4 varredura (chunks de 2) so de resolvidos (pulados) ate achar os 2
    // nao-resolvidos do final do ranking.
    expect(ruleSet(page)).toEqual([
      [5, 7, 7],
      [6, 6, 6],
    ]);
    expect(page.scanned).toBe(6);
    expect(page.resolved_skipped).toBe(4);
    expect(page.exhausted).toBe(false);
    expect(page.nextCursor).toEqual({ commits: 6, repo_id: 6 });
  });

  it('MV vazia: exhausted com rows vazias e log honesto', async () => {
    const fake = new FakeClickHouse();
    const pool = new FakePool();
    const logged: string[] = [];

    const page = await listRepoRankingPage({
      clickhouse: fake as unknown as ClickHouseClient,
      pool: pool as unknown as Pool,
      log: (message) => logged.push(message),
    });

    expect(page).toEqual({
      rows: [],
      nextCursor: null,
      exhausted: true,
      scanned: 0,
      resolved_skipped: 0,
    });
    expect(logged[0]).toContain('pagina 0: 0 varridos, 0 ja resolvidos');
  });

  it('pageSize > total do ranking: entrega tudo e esgota em uma pagina', async () => {
    const fake = new FakeClickHouse();
    fake.rows = [mvRow(1, 202408, 3), mvRow(2, 202408, 2), mvRow(3, 202408, 1)];
    const pool = new FakePool();

    const page = await listRepoRankingPage({
      clickhouse: fake as unknown as ClickHouseClient,
      pool: pool as unknown as Pool,
      pageSize: 10_000,
      log: silentLog(),
    });

    expect(page.rows).toHaveLength(3);
    expect(page.exhausted).toBe(true);
    expect(page.nextCursor).toBeNull();
  });

  it('pageSize degenerado = 1: pagina a pagina ate a exaustao, sem duplicar', async () => {
    const fake = new FakeClickHouse();
    fake.rows = [mvRow(1, 202408, 3), mvRow(2, 202408, 2), mvRow(3, 202408, 1)];
    const pool = new FakePool();
    const collected: RepoRankingRow[] = [];
    let cursor: RepoRankingCursor | null = null;
    let exhausted = false;
    let guard = 0;

    while (!exhausted && guard < 10) {
      const page = await listRepoRankingPage({
        clickhouse: fake as unknown as ClickHouseClient,
        pool: pool as unknown as Pool,
        cursor,
        pageSize: 1,
        log: silentLog(),
      });
      collected.push(...page.rows);
      cursor = page.nextCursor;
      exhausted = page.exhausted;
      guard += 1;
    }

    expect(collected.map((row) => row.repo_id)).toEqual([1, 2, 3]);
    expect(guard).toBe(4); // 3 linhas + 1 pagina de confirmacao de exaustao
  });

  it('shape da query: 2 etapas (rank sem argMaxMerge + nomes por IN), keyset so com cursor', async () => {
    const fake = new FakeClickHouse();
    fake.rows = [mvRow(1, 202408, 9), mvRow(2, 202408, 7), mvRow(3, 202408, 5)];
    const pool = new FakePool();
    const expectedMonthStart = monthStartForWindow(24);

    const page1 = await listRepoRankingPage({
      clickhouse: fake as unknown as ClickHouseClient,
      pool: pool as unknown as Pool,
      pageSize: 1,
      log: silentLog(),
    });
    const page2 = await listRepoRankingPage({
      clickhouse: fake as unknown as ClickHouseClient,
      pool: pool as unknown as Pool,
      cursor: page1.nextCursor,
      pageSize: 1,
      log: silentLog(),
    });
    expect(page2.rows.length).toBe(1);

    // Cada pagina = 2 queries: etapa 1 (ranking, sem nome) + etapa 2 (nomes).
    const rankQueries = fake.queries.filter((q) => q.includes('ORDER BY commits_total DESC'));
    const namesQueries = fake.queries.filter((q) => q.includes('repo_id IN'));
    expect(rankQueries).toHaveLength(2);
    expect(namesQueries).toHaveLength(2);

    const [rank1, rank2] = rankQueries as [string, string];
    const rank1Index = fake.queries.indexOf(rank1);
    expect(rank1).toContain(`FROM ${MV_REPO_COMMITS}`);
    expect(rank1).toContain('mv_repo_commits_monthly');
    // Alias DISTINTO das colunas da MV (commits_total, nao commits): alias
    // homonimo da coluna faz o CH 24.8 resolver sum(commits) no HAVING como
    // sum(alias) -> ILLEGAL_AGGREGATION (medido em GU-201 contra o 24.8 real).
    expect(rank1).toContain('sum(commits) AS commits_total, sum(pushes) AS pushes_total');
    expect(rank1).toContain('WHERE month >= {monthStart:UInt32}');
    expect(rank1).toContain('ORDER BY commits_total DESC, repo_id DESC');
    expect(rank1).toContain('LIMIT {scanChunk:UInt32}');
    // Sem cursor -> sem clausula HAVING (e sem alias no HAVING).
    expect(rank1).not.toContain('HAVING');
    // ETAPA 1 NAO mergeia o state de nome: o argMaxMerge custa ~47s sobre o
    // ranking inteiro (medido em GU-201) — fica na etapa 2, point lookup.
    expect(rank1).not.toContain('argMaxMerge');

    // monthStart calculado TS-side e passado como UInt32 (determinismo).
    expect(fake.params[rank1Index]).toEqual({
      monthStart: expectedMonthStart,
      scanChunk: DEFAULT_SCAN_CHUNK,
    });

    // Etapa 2: nomes por repo_id IN, mesmo WHERE month >= da etapa 1.
    const [names1] = namesQueries as [string];
    const names1Index = fake.queries.indexOf(names1);
    expect(names1).toContain('argMaxMerge(repo_name_state) AS repo_name');
    expect(names1).toContain('WHERE month >= {monthStart:UInt32} AND repo_id IN ({ids:Array(UInt32)})');
    expect(names1).toContain('GROUP BY repo_id');
    // Chunk da pagina 1 = ranking inteiro (3 repos) — os ids do chunk, nao so
    // os entregues.
    expect(fake.params[names1Index]).toEqual({
      monthStart: expectedMonthStart,
      ids: [1, 2, 3],
    });

    // Com cursor -> HAVING keyset com a EXPRESSAO literal sum(commits), nunca
    // o alias (ambiguo com a coluna da MV). Forma SEM parentese externo —
    // parenteses em volta do agregado disparam ILLEGAL_AGGREGATION no 24.8.
    expect(rank2).toContain('HAVING sum(commits) < {cursorCommits:UInt64}');
    expect(rank2).toContain('(sum(commits) = {cursorCommits:UInt64} AND repo_id < {cursorRepoId:UInt32})');
    const rank2Index = fake.queries.indexOf(rank2);
    expect(fake.params[rank2Index]).toEqual({
      monthStart: expectedMonthStart,
      scanChunk: DEFAULT_SCAN_CHUNK,
      cursorCommits: 9,
      cursorRepoId: 1,
    });
  });

  it('params invalidos: RangeError antes de tocar o ClickHouse', async () => {
    const fake = new FakeClickHouse();
    const pool = new FakePool();
    const base = {
      clickhouse: fake as unknown as ClickHouseClient,
      pool: pool as unknown as Pool,
      log: silentLog(),
    };

    await expect(listRepoRankingPage({ ...base, pageSize: 0 })).rejects.toBeInstanceOf(RangeError);
    await expect(listRepoRankingPage({ ...base, pageSize: -3 })).rejects.toBeInstanceOf(RangeError);
    await expect(listRepoRankingPage({ ...base, pageSize: 1.5 })).rejects.toBeInstanceOf(RangeError);
    await expect(listRepoRankingPage({ ...base, scanChunk: 0 })).rejects.toBeInstanceOf(RangeError);
    await expect(
      listRepoRankingPage({ ...base, windowMonths: 0 }),
    ).rejects.toBeInstanceOf(RangeError);
    expect(fake.queries).toHaveLength(0);
  });

  it('log honesto da pagina: varridos, ja resolvidos e cursor', async () => {
    const fake = new FakeClickHouse();
    fake.rows = [mvRow(1, 202408, 9), mvRow(2, 202408, 7), mvRow(3, 202408, 5)];
    const pool = new FakePool();
    pool.resolvedRepoIds = [2];
    const logged: string[] = [];

    const page = await listRepoRankingPage({
      clickhouse: fake as unknown as ClickHouseClient,
      pool: pool as unknown as Pool,
      pageSize: 2,
      log: (message) => logged.push(message),
    });

    expect(page.rows).toHaveLength(2);
    // A pagina varreu 3 linhas: 1 resolvida (repo 2) pulada e 2 entregues;
    // pagina cheia no meio do chunk -> cursor = ultima linha ENTREGUE (repo 3).
    // O repo 2 (resolvido, nunca entregue) nao aparece no cursor — sera
    // re-varrido e re-pulado na proxima pagina.
    expect(logged[0]).toContain('pagina 2: 3 varridos, 1 ja resolvidos');
    expect(logged[0]).toContain('cursor (5,3)');
  });
});