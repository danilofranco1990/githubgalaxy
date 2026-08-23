// Testes da derivacao de nebulosas — GU-405 (L4-05).
//
// Parte 1 — unit (sem rede): `deriveNebulas` pura cobre blocklist (aceite #5),
//   massa minima (aceite #6), top N por galaxia (aceite #3), ordenacao
//   deterministico, centroide (aceite #4/#7 — "centroide dentro da galaxia
//   certa"), raio/densidade (decisao D4), slug do id, tags e centroide NULL
//   quando nenhum owner posicionado (regra 7 — nunca fabricar posicao).
// Parte 2 — SQL: forma das constantes (keyset por repo_id, lookups batch,
//   substituicao atomica) e prova de que NENHUM limiar (topN, minRepos, scale,
//   blocklist) vaza para o SQL — regra inviolavel #2.
// Parte 3 — fluxo com fakes: paginacao, lookups batch por pagina (commits no
//   ClickHouse, owners/posicoes no Postgres), repos sem linguagem/sem owner/
//   sem posicao contados (regra 6), substituicao atomica em transacao
//   (DELETE + INSERT + ROLLBACK em falha), registros em pipeline_runs e o
//   relatorio.
// Parte 4 — CLI com deps injetaveis: parse dos flags e o caminho inteiro.

import type { ClickHouseClient } from '@clickhouse/client';
import type { Pool, PoolClient } from 'pg';
import { describe, expect, it } from 'vitest';
import { parseNebulasArgs, runClassifyNebulas } from '../cli.js';
import {
  CLASSIFY_NEBULAS_PAGE_SIZE,
  DELETE_NEBULAS_SQL,
  INSERT_NEBULAS_SQL,
  INSERT_RUN_DONE_SQL,
  INSERT_RUN_RUNNING_SQL,
  NEBULA_BLOCKLIST_DEFAULT,
  NEBULA_GALAXY_TOTALS_SQL,
  NEBULA_MIN_REPOS_DEFAULT,
  NEBULA_PAGE_SQL,
  NEBULA_POSITIONS_SQL,
  NEBULA_RADIUS_SCALE,
  NEBULA_TOP_N_DEFAULT,
  NEBULA_COMMITS_SQL,
  NEBULA_OWNERS_SQL,
  classifyNebulas,
  deriveNebulas,
  formatNebulaReport,
  slugify,
  type TopicAggregate,
} from './nebulas.js';

// ---------------------------------------------------------------------------
// Parte 1 — funcao pura
// ---------------------------------------------------------------------------

function agg(partial: Partial<TopicAggregate> = {}): TopicAggregate {
  return {
    repoCount: 0,
    commitCount: 0,
    posSumX: 0,
    posSumY: 0,
    posSumZ: 0,
    positionedRepos: 0,
    ...partial,
  };
}

describe('deriveNebulas — blocklist, massa minima e top N por galaxia', () => {
  it('aceite #5 — blocklist default barra topics genericos (case-insensitive)', () => {
    const { nebulas, stats } = deriveNebulas(
      new Map([
        [
          'TypeScript',
          new Map([
            ['react', agg({ repoCount: 1000 })],
            ['Hacktoberfest', agg({ repoCount: 2000 })],
            ['AWESOME', agg({ repoCount: 3000 })],
          ]),
        ],
      ]),
      new Map([['TypeScript', 5000]]),
      { topN: 20, minRepos: 1, blocklist: new Set(NEBULA_BLOCKLIST_DEFAULT) },
    );
    // Hacktoberfest/awesome saem mesmo com mais massa; react fica.
    expect(nebulas.map((n) => n.name).sort()).toEqual(['react']);
    expect(stats).toMatchObject({ topicsSeen: 3, topicsBlocked: 2, topicsBelowMin: 0 });
  });

  it('aceite #6 — massa minima: topic com poucos repos nao vira nebulosa', () => {
    const { nebulas, stats } = deriveNebulas(
      new Map([
        [
          'Go',
          new Map([
            ['kubernetes', agg({ repoCount: 500 })],
            ['tiny', agg({ repoCount: 499 })],
          ]),
        ],
      ]),
      new Map([['Go', 10000]]),
      { topN: 20, minRepos: 500, blocklist: new Set() },
    );
    expect(nebulas.map((n) => n.name)).toEqual(['kubernetes']);
    expect(stats).toMatchObject({ topicsSeen: 2, topicsBlocked: 0, topicsBelowMin: 1 });
    // A fronteira EXATA (500) conta: 500 nao e "menos que 500".
    expect(NEBULA_MIN_REPOS_DEFAULT).toBe(500);
  });

  it('aceite #3 — top N por galaxia com ordenacao deterministica (repoCount, commitCount, nome)', () => {
    const aggregates = new Map([
      [
        'TypeScript',
        new Map([
          ['a', agg({ repoCount: 100, commitCount: 1 })],
          ['b', agg({ repoCount: 100, commitCount: 2 })],
          ['c', agg({ repoCount: 200, commitCount: 0 })],
          ['d', agg({ repoCount: 50, commitCount: 50 })],
        ]),
      ],
      [
        'Go',
        new Map([
          ['x', agg({ repoCount: 300 })],
          ['y', agg({ repoCount: 300 })],
        ]),
      ],
    ]);
    const { nebulas } = deriveNebulas(aggregates, new Map(), { topN: 2, minRepos: 1, blocklist: new Set() });
    // TypeScript: c (200) > b (100+2 commits) > a (100+1) > d (50) — top 2: c, b.
    // Go: empate em repos/commits, desempate alfabetico — top 2: x, y.
    expect(nebulas.map((n) => `${n.galaxyId}/${n.name}`)).toEqual([
      'Go/x',
      'Go/y',
      'TypeScript/c',
      'TypeScript/b',
    ]);
    expect(NEBULA_TOP_N_DEFAULT).toBe(20);
  });

  it('galaxias diferentes com o mesmo topic geram nebulosas DIFERENTES (ids distintos)', () => {
    const { nebulas } = deriveNebulas(
      new Map([
        ['TypeScript', new Map([['react', agg({ repoCount: 1000 })]])],
        ['JavaScript', new Map([['react', agg({ repoCount: 2000 })]])],
      ]),
      new Map(),
      { topN: 20, minRepos: 1, blocklist: new Set() },
    );
    const ids = nebulas.map((n) => n.id);
    expect(ids).toEqual(['neb_javascript_react', 'neb_typescript_react']);
    expect(new Set(ids).size).toBe(2);
  });

  it('aceite #7 — centroide = media das estrelas dos repos com a tag, dentro da galaxia certa', () => {
    const { nebulas } = deriveNebulas(
      new Map([
        [
          'TypeScript',
          new Map([
            [
              'react',
              agg({ repoCount: 3, posSumX: 10, posSumY: 20, posSumZ: 30, positionedRepos: 3 }),
            ],
          ]),
        ],
      ]),
      new Map(),
      { topN: 20, minRepos: 1, blocklist: new Set() },
    );
    const react = nebulas[0]!;
    expect(react.galaxyId).toBe('TypeScript');
    expect(react.position).toEqual([10 / 3, 20 / 3, 30 / 3]);
    expect(react.tags).toEqual(['react']);
    expect(react.name).toBe('react');
  });

  it('regra 7 — nenhum owner posicionado => centroide NULL, nunca fabricado', () => {
    const { nebulas } = deriveNebulas(
      new Map([
        ['Go', new Map([['kubernetes', agg({ repoCount: 500, positionedRepos: 0 })]])],
      ]),
      new Map(),
      { topN: 20, minRepos: 1, blocklist: new Set() },
    );
    expect(nebulas[0]!.position).toBeNull();
    // Mesmo sem centroide a nebulosa existe (massa e commits sao reais).
    expect(nebulas[0]!.repoCount).toBe(500);
  });

  it('decisao D4 — raio = scale * cbrt(repoCount); densidade = repos da tag / repos da galaxia', () => {
    const { nebulas } = deriveNebulas(
      new Map([['Go', new Map([['kubernetes', agg({ repoCount: 800, commitCount: 42 })]])]]),
      new Map([['Go', 4000]]),
      { topN: 20, minRepos: 1, blocklist: new Set() },
    );
    const nebula = nebulas[0]!;
    expect(nebula.radius).toBe(NEBULA_RADIUS_SCALE * Math.cbrt(800));
    expect(nebula.density).toBe(800 / 4000);
    expect(nebula.repoCount).toBe(800);
    expect(nebula.commitCount).toBe(42);
    expect(NEBULA_RADIUS_SCALE).toBe(1.5);
  });

  it('densidade 0 quando a galaxia nao tem total (nunca divide por zero)', () => {
    const { nebulas } = deriveNebulas(
      new Map([['Go', new Map([['x', agg({ repoCount: 10 })]])]]),
      new Map(),
      { topN: 20, minRepos: 1, blocklist: new Set() },
    );
    expect(nebulas[0]!.density).toBe(0);
  });

  it('slugify: lowercase, nao-alfanumerico vira -, sequencias colapsadas', () => {
    expect(slugify('C++')).toBe('c');
    expect(slugify('TypeScript')).toBe('typescript');
    expect(slugify('C#   Web')).toBe('c-web');
    expect(slugify('  leading/trailing  ')).toBe('leading-trailing');
  });

  it('colisao de id recebe sufixo determinista (-2, -3...) sem quebrar ids unicos', () => {
    // 'C++' e 'C' slugificam para 'c' na MESMA galaxia -> colisao tratada.
    const { nebulas } = deriveNebulas(
      new Map([
        ['C++', new Map([['x', agg({ repoCount: 600 })]])],
        ['C', new Map([['x', agg({ repoCount: 700 })]])],
      ]),
      new Map(),
      { topN: 20, minRepos: 1, blocklist: new Set() },
    );
    // 'C' e 'C++' como galaxias: ids neb_c_x e neb_c_x (colidem) -> sufixo.
    const ids = nebulas.map((n) => n.id).sort();
    expect(ids).toEqual(['neb_c_x', 'neb_c_x-2']);
  });
});

// ---------------------------------------------------------------------------
// Parte 2 — SQL (regra inviolavel #2: nenhum limiar no SQL)
// ---------------------------------------------------------------------------

describe('SQLs da derivacao — keyset, lookups batch e NENHUM limiar', () => {
  it('NEBULA_PAGE_SQL: keyset por repo_id, filtro de topics nao-vazios', () => {
    expect(NEBULA_PAGE_SQL).toContain('FROM repo_languages');
    expect(NEBULA_PAGE_SQL).toContain('repo_id > $1');
    expect(NEBULA_PAGE_SQL).toContain('topics IS NOT NULL');
    expect(NEBULA_PAGE_SQL).toContain('cardinality(topics) > 0');
    expect(NEBULA_PAGE_SQL).toContain('ORDER BY repo_id LIMIT $2');
  });

  it('lookups batch: commits na MV do CH, owners e posicoes no Postgres', () => {
    expect(NEBULA_COMMITS_SQL).toContain('FROM mv_repo_commits_monthly');
    expect(NEBULA_COMMITS_SQL).toContain('sum(commits) AS commits');
    expect(NEBULA_COMMITS_SQL).toContain('{ids:Array(UInt32)}');
    expect(NEBULA_OWNERS_SQL).toContain('FROM repos');
    expect(NEBULA_OWNERS_SQL).toContain('ANY($1::bigint[])');
    expect(NEBULA_POSITIONS_SQL).toContain('FROM devs');
    expect(NEBULA_POSITIONS_SQL).toContain('pos_x IS NOT NULL AND pos_y IS NOT NULL AND pos_z IS NOT NULL');
  });

  it('totais por galaxia e substituicao atomica', () => {
    expect(NEBULA_GALAXY_TOTALS_SQL).toContain('GROUP BY language');
    expect(NEBULA_GALAXY_TOTALS_SQL).toContain('language IS NOT NULL');
    expect(DELETE_NEBULAS_SQL).toBe('DELETE FROM nebulas');
    expect(INSERT_NEBULAS_SQL).toContain('INSERT INTO nebulas');
    expect(INSERT_NEBULAS_SQL).toContain('id, name, tags, galaxy_id, pos_x, pos_y, pos_z');
  });

  it('regra inviolavel #2 — NENHUM limiar de classificacao vaza para as SQLs', () => {
    const allSql = [
      NEBULA_PAGE_SQL,
      NEBULA_COMMITS_SQL,
      NEBULA_OWNERS_SQL,
      NEBULA_POSITIONS_SQL,
      NEBULA_GALAXY_TOTALS_SQL,
      DELETE_NEBULAS_SQL,
      INSERT_NEBULAS_SQL,
      INSERT_RUN_RUNNING_SQL,
      INSERT_RUN_DONE_SQL,
    ].join('\n');
    // topN/minRepos/scale/blocklist nunca aparecem literalmente no SQL.
    expect(allSql.includes('20')).toBe(false);
    expect(allSql.includes('500')).toBe(false);
    expect(allSql.includes('1.5')).toBe(false);
    expect(allSql.toLowerCase().includes('hacktoberfest')).toBe(false);
  });

  it('registro em pipeline_runs: running no inicio, done com rows=nebulosas no fim', () => {
    expect(INSERT_RUN_RUNNING_SQL).toContain("'running'");
    expect(INSERT_RUN_DONE_SQL).toContain("'done'");
    expect(INSERT_RUN_DONE_SQL).toContain('rows = EXCLUDED.rows');
  });
});

// ---------------------------------------------------------------------------
// Fakes — ClickHouse (commits) e Postgres (por run)
// ---------------------------------------------------------------------------

interface RepoRow {
  repo_id: number;
  language: string | null;
  topics: string[] | null;
}

/**
 * Fake do ClickHouse com o MESMO filtro do NEBULA_COMMITS_SQL (IN batch):
 * so devolve linhas cujo repo_id esta no batch.
 */
class FakeClickHouse {
  /** repo_id -> commits (ausente = 0, como a MV). */
  commits: Map<number, number> = new Map();
  commitsCalls: number[][] = [];
  closed = 0;

  async query(request: {
    query: string;
    query_params?: Record<string, unknown>;
  }): Promise<{ json<T>(): Promise<T> }> {
    if (request.query.includes('mv_repo_commits_monthly')) {
      const ids = request.query_params?.['ids'] as number[];
      this.commitsCalls.push(ids);
      const rows = ids
        .filter((id) => this.commits.has(id))
        .map((id) => ({ repo_id: String(id), commits: String(this.commits.get(id)) }));
      return {
        json: async <T>(): Promise<T> => rows as unknown as T,
      };
    }
    throw new Error(`fake ClickHouse sem handler: ${request.query}`);
  }

  async close(): Promise<void> {
    this.closed += 1;
  }
}

/**
 * Fake do Postgres: varredura de repo_languages com keyset, owners (repos),
 * posicoes (devs), totais por galaxia, substituicao atomica (BEGIN/DELETE/
 * INSERT/COMMIT/ROLLBACK) e registros de pipeline_runs.
 */
class FakePgClient {
  /** Linhas de repo_languages em ordem de repo_id. */
  repos: RepoRow[] = [];
  /** repo_id -> owner_dev_id (ausente = repo nunca sincronizado). */
  owners: Map<number, number> = new Map();
  /** dev_id -> posicao (ausente = sem posicao). */
  positions: Map<number, { x: number; y: number; z: number }> = new Map();
  /** Override dos totais por galaxia (default: contagem das linhas). */
  galaxyTotals: Map<string, string> = new Map();
  released = 0;

  queries: string[] = [];
  pageCalls: Array<[number, number]> = [];
  insertedRunStatus: string[] = [];
  insertedNebulas: Array<Array<Record<string, unknown>>> = [];
  /** transacao aberta (BEGIN visto sem COMMIT/ROLLBACK ainda). */
  inTransaction = false;
  /** Fazer a chamada de INSERT falhar (para testar ROLLBACK). */
  failInsert = false;

  release(): void {
    this.released += 1;
  }

  async connect(): Promise<FakePgClient> {
    return this;
  }

  async query(sql: string, params?: unknown[]): Promise<{ rows: unknown[]; rowCount?: number | null }> {
    this.queries.push(sql);
    const trimmed = sql.trimStart();
    if (trimmed === 'BEGIN') {
      this.inTransaction = true;
      return { rows: [], rowCount: 0 };
    }
    if (trimmed === 'COMMIT') {
      this.inTransaction = false;
      return { rows: [], rowCount: 0 };
    }
    if (trimmed === 'ROLLBACK') {
      this.inTransaction = false;
      return { rows: [], rowCount: 0 };
    }
    if (trimmed.startsWith('SELECT language, count(*)')) {
      const totals = new Map(this.galaxyTotals);
      for (const row of this.repos) {
        if (row.language !== null) {
          totals.set(row.language, String(Number(totals.get(row.language) ?? 0) + 1));
        }
      }
      return {
        rows: [...totals.entries()].map(([language, total]) => ({ language, total })),
        rowCount: totals.size,
      };
    }
    if (trimmed.startsWith('SELECT repo_id, language, topics FROM repo_languages')) {
      const cursor = Number(params?.[0] ?? 0);
      const pageSize = Number(params?.[1]);
      const page = this.repos
        .filter((row) => row.repo_id > cursor && row.topics !== null && row.topics!.length > 0)
        .slice(0, pageSize);
      this.pageCalls.push([cursor, pageSize]);
      return { rows: page, rowCount: page.length };
    }
    if (trimmed.startsWith('SELECT repo_id, owner_dev_id FROM repos')) {
      const rows = [];
      for (const id of (params?.[0] as number[]) ?? []) {
        const owner = this.owners.get(id);
        if (owner !== undefined) {
          rows.push({ repo_id: String(id), owner_dev_id: String(owner) });
        }
      }
      return { rows, rowCount: rows.length };
    }
    if (trimmed.startsWith('SELECT dev_id, pos_x, pos_y, pos_z FROM devs')) {
      const rows = [];
      for (const id of (params?.[0] as number[]) ?? []) {
        const position = this.positions.get(id);
        if (position !== undefined) {
          rows.push({
            dev_id: String(id),
            pos_x: position.x,
            pos_y: position.y,
            pos_z: position.z,
          });
        }
      }
      return { rows, rowCount: rows.length };
    }
    if (trimmed === 'DELETE FROM nebulas') {
      return { rows: [], rowCount: 0 };
    }
    if (trimmed.startsWith('INSERT INTO pipeline_runs')) {
      this.insertedRunStatus.push(trimmed.includes("'done'") ? 'done' : 'running');
      return { rows: [], rowCount: 0 };
    }
    if (trimmed.startsWith('INSERT INTO nebulas')) {
      if (this.failInsert) {
        throw new Error('falha simulada no INSERT de nebulosas');
      }
      const inserted: Record<string, unknown>[] = [];
      const arity = 11;
      for (let i = 0; i < (params?.length ?? 0); i += arity) {
        inserted.push({
          id: params![i],
          name: params![i + 1],
          tags: params![i + 2],
          galaxyId: params![i + 3],
          posX: params![i + 4],
          posY: params![i + 5],
          posZ: params![i + 6],
          radius: params![i + 7],
          density: params![i + 8],
          repoCount: params![i + 9],
          commitCount: params![i + 10],
        });
      }
      this.insertedNebulas.push(inserted);
      return { rows: [], rowCount: inserted.length };
    }
    return { rows: [], rowCount: 0 };
  }
}

function deps(
  ch: FakeClickHouse,
  pg: FakePgClient,
): { clickhouse: ClickHouseClient; pool: { connect(): Promise<PoolClient> } } {
  return {
    clickhouse: ch as unknown as ClickHouseClient,
    pool: { connect: async () => pg as unknown as PoolClient },
  };
}

// ---------------------------------------------------------------------------
// Parte 3 — fluxo com fakes
// ---------------------------------------------------------------------------

describe('classifyNebulas — fluxo com fakes', () => {
  it('deriva e persiste nebulosas: paginas, lookups batch, centroide e totais honestos', async () => {
    const ch = new FakeClickHouse();
    const pg = new FakePgClient();
    // 5 repos com topics em ordem de repo_id (paginas de 2).
    pg.repos = [
      { repo_id: 1, language: 'TypeScript', topics: ['react', 'frontend'] },
      { repo_id: 2, language: 'TypeScript', topics: ['react'] },
      { repo_id: 3, language: 'Go', topics: ['kubernetes'] },
      { repo_id: 4, language: null, topics: ['react'] }, // sem linguagem resolvida
      { repo_id: 5, language: 'Go', topics: ['kubernetes', 'hacktoberfest'] },
    ];
    pg.owners.set(1, 101);
    pg.owners.set(2, 101);
    pg.owners.set(3, 202);
    pg.owners.set(5, 303);
    // Devs posicionados: 101 (2 repos) e 202; 303 sem posicao.
    pg.positions.set(101, { x: 10, y: 20, z: 30 });
    pg.positions.set(202, { x: 100, y: 200, z: 300 });
    ch.commits.set(1, 5);
    ch.commits.set(3, 7);

    const result = await classifyNebulas({
      ...deps(ch, pg),
      pageSize: 2,
      topN: 20,
      minRepos: 1,
      log: () => {},
    });

    // Paginas: (1,2) (3,4) (5) = 3 paginas.
    expect(result.pages).toBe(3);
    expect(result.reposWithTopics).toBe(5);
    expect(result.reposWithoutLanguage).toBe(1); // repo 4
    expect(result.reposWithoutOwner).toBe(0);
    expect(result.reposUnpositioned).toBe(1); // repo 5 (owner 303 sem posicao)

    // React (TypeScript): repos 1+2, commits 5+0=5, centroide de 101 (2 repos -> 2x).
    const react = result.distribution['TypeScript'] !== undefined;
    expect(react).toBe(true);
    expect(result.nebulas).toBe(3); // react, frontend, kubernetes (hacktoberfest bloqueado)

    const allNebulas = pg.insertedNebulas.flat();
    const reactNebula = allNebulas.find((n) => n.name === 'react')!;
    expect(reactNebula.galaxyId).toBe('TypeScript');
    expect(reactNebula.repoCount).toBe(2);
    expect(reactNebula.commitCount).toBe(5);
    expect(reactNebula.posX).toBe(10);
    expect(reactNebula.posY).toBe(20);
    expect(reactNebula.posZ).toBe(30);

    const kubeNebula = allNebulas.find((n) => n.name === 'kubernetes')!;
    expect(kubeNebula.galaxyId).toBe('Go');
    expect(kubeNebula.repoCount).toBe(2);
    expect(kubeNebula.commitCount).toBe(7);
    // Owner 202 posicionado, 303 nao -> centroide = posicao do 202 sozinho.
    expect(kubeNebula.posX).toBe(100);

    // Hacktoberfest bloqueado (repo 5) e contado.
    expect(result.topicsBlocked).toBe(1);
    expect(allNebulas.some((n) => n.name === 'hacktoberfest')).toBe(false);
  });

  it('sem nenhum owner posicionado => centroide NULL persistido, contado no report', async () => {
    const ch = new FakeClickHouse();
    const pg = new FakePgClient();
    pg.repos = [
      { repo_id: 1, language: 'Go', topics: ['kubernetes'] },
    ];
    pg.owners.set(1, 101); // 101 SEM posicao.

    const result = await classifyNebulas({
      ...deps(ch, pg),
      pageSize: 2,
      topN: 20,
      minRepos: 1,
      log: () => {},
    });
    const nebula = pg.insertedNebulas.flat()[0]!;
    expect(nebula.posX).toBeNull();
    expect(nebula.posY).toBeNull();
    expect(nebula.posZ).toBeNull();
    expect(result.unpositionedNebulas).toBe(1);
  });

  it('falha no INSERT reverte a transacao (ROLLBACK) e propaga o erro', async () => {
    const ch = new FakeClickHouse();
    const pg = new FakePgClient();
    pg.repos = [
      { repo_id: 1, language: 'Go', topics: ['kubernetes'] },
    ];
    pg.owners.set(1, 101);
    pg.positions.set(101, { x: 1, y: 2, z: 3 });
    pg.failInsert = true;

    await expect(
      classifyNebulas({ ...deps(ch, pg), pageSize: 2, topN: 20, minRepos: 1, log: () => {} }),
    ).rejects.toThrow('falha simulada no INSERT de nebulosas');
    expect(pg.inTransaction).toBe(false); // ROLLBACK fechou a transacao.
  });

  it('registra running e done em pipeline_runs com rows = nebulosas emitidas', async () => {
    const ch = new FakeClickHouse();
    const pg = new FakePgClient();
    pg.repos = [
      { repo_id: 1, language: 'Go', topics: ['kubernetes'] },
    ];
    pg.owners.set(1, 101);

    await classifyNebulas({ ...deps(ch, pg), pageSize: 2, topN: 20, minRepos: 1, log: () => {} });
    expect(pg.insertedRunStatus).toEqual(['running', 'done']);
  });

  it('formata o relatorio com todas as contagens (regra 6)', () => {
    const report = formatNebulaReport({
      pages: 3,
      reposWithTopics: 5,
      reposWithoutLanguage: 1,
      reposWithoutOwner: 0,
      reposUnpositioned: 1,
      topicsSeen: 4,
      topicsBlocked: 1,
      topicsBelowMin: 0,
      galaxyCount: 2,
      nebulas: 3,
      unpositionedNebulas: 0,
      distribution: { TypeScript: 2, Go: 1 },
      elapsedMs: 12,
    });
    expect(report).toContain('classify-nebulas ok (3 paginas, 12ms)');
    expect(report).toContain('repos com topics: 5');
    expect(report).toContain('sem linguagem: 1');
    expect(report).toContain('sem owner: 0');
    expect(report).toContain('owner sem posicao: 1');
    expect(report).toContain('topics: 4 vistos, 1 bloqueados, 0 abaixo da massa minima');
    expect(report).toContain('nebulosas: 3 em 2 galaxias');
    expect(report).toContain('TypeScript=2, Go=1');
    expect(report).toContain('soma galaxias: 3 (== nebulosas: true)');
  });
});

// ---------------------------------------------------------------------------
// Parte 4 — CLI com deps injetaveis
// ---------------------------------------------------------------------------

describe('CLI classify-nebulas', () => {
  it('parseNebulasArgs: defaults, flags e blocklist por virgula', () => {
    const defaults = parseNebulasArgs([]);
    expect(defaults).toMatchObject({
      pageSize: CLASSIFY_NEBULAS_PAGE_SIZE,
      topN: NEBULA_TOP_N_DEFAULT,
      minRepos: NEBULA_MIN_REPOS_DEFAULT,
    });
    expect([...defaults.blocklist]).toEqual([...NEBULA_BLOCKLIST_DEFAULT]);

    const overridden = parseNebulasArgs(['--page-size', '10', '--top-n', '3', '--min-repos', '7', '--blocklist', 'a, B ,c']);
    expect(overridden).toMatchObject({ pageSize: 10, topN: 3, minRepos: 7 });
    expect([...overridden.blocklist].sort()).toEqual(['B', 'a', 'c']);

    expect(() => parseNebulasArgs(['--top-n', '0'])).toThrow(RangeError);
    expect(() => parseNebulasArgs(['--blocklist', ''])).toThrow(RangeError);
    expect(() => parseNebulasArgs(['--desconhecido'])).toThrow(RangeError);
  });

  it('caminho inteiro: roda, imprime o relatorio e fecha deps', async () => {
    const ch = new FakeClickHouse();
    const pg = new FakePgClient();
    pg.repos = [
      { repo_id: 1, language: 'Go', topics: ['kubernetes'] },
    ];
    pg.owners.set(1, 101);
    pg.positions.set(101, { x: 1, y: 2, z: 3 });
    ch.commits.set(1, 9);

    const logged: string[] = [];
    const outputs: string[] = [];
    let exitCode = 0;
    await runClassifyNebulas(['--page-size', '2', '--min-repos', '1'], {
      clickhouse: ch as unknown as ClickHouseClient,
      pool: { connect: async () => pg as unknown as PoolClient, end: async () => {} } as unknown as Pool,
      log: (m) => logged.push(m),
      out: (m) => outputs.push(m),
      setExitCode: (code) => {
        exitCode = code;
      },
    });
    expect(outputs.join('\n')).toContain('classify-nebulas ok');
    expect(outputs.join('\n')).toContain('nebulosas: 1 em 1 galaxias');
    expect(exitCode).toBe(0);
    expect(ch.closed).toBe(1);
    expect(pg.released).toBe(1);
  });

  it('falha na derivacao seta exit code 1 e nao imprime relatorio', async () => {
    const logged: string[] = [];
    const outputs: string[] = [];
    let exitCode = 0;
    await runClassifyNebulas([], {
      clickhouse: { query: async () => { throw new Error('CH fora do ar'); }, close: async () => {} } as unknown as ClickHouseClient,
      pool: { connect: async () => { throw new Error('PG fora do ar'); }, end: async () => {} } as unknown as Pool,
      log: (m) => logged.push(m),
      out: (m) => outputs.push(m),
      setExitCode: (code) => {
        exitCode = code;
      },
    });
    expect(exitCode).toBe(1);
    expect(logged.some((line) => line.includes('falha ao classificar nebulosas'))).toBe(true);
    expect(outputs).toEqual([]);
  });
});
