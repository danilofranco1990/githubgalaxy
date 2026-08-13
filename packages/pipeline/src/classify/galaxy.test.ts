// Testes da atribuicao de galaxia (linguagem) — GU-402 (L4-02).
//
// Parte 1 — unit (fakes, sem rede): `assignGalaxy` pura cobre os 4 caminhos do
//   aceite #6 (dominante, sem dominante/tiebreak, empate-zona mista, unknown)
//   com as fronteiras EXATAS (60% e 40% NAO contam — aritmetica inteira, nunca
//   float), `computePercentages` (soma EXATA 1.0 a 4 casas, metodo do maior
//   resto: 1/3+1/3+1/3 = 1.0 literal), `canonicalJson` (comparacao de
//   percentuais independe da ordem das chaves), forma das SQLs (keyset
//   COMPOSTO (actor, repo) — o desvio do brief que evita o loop de pagina;
//   prova de que NENHUM limiar 60/40 vaza para o SQL — regra inviolavel #2) e
//   o fluxo com fakes (paginas, acumulador por dev atravessando paginas,
//   posicao composta da proxima pagina, dev que ENCHE a pagina inteira (o bug
//   do brief), retomada re-lendo o dev pendurado do run morto, changed/
//   unchanged com JSON canonico, missingInDevs, varredura final, registros de
//   pipeline_runs, report) e o CLI com deps injetaveis.
//
// O fake do ClickHouse implementa o MESMO filtro do keyset composto do
// GALAXY_PAGE_SQL (actor > X OR (actor = X AND repo > Y)): o teste mede a
// POSICAO da proxima pagina a cada chamada e prova o progresso garantido.

import type { ClickHouseClient } from '@clickhouse/client';
import type { Pool, PoolClient } from 'pg';
import { describe, expect, it } from 'vitest';
import { runClassifyGalaxies } from '../cli.js';
import {
  CLASSIFY_GALAXIES_PAGE_SIZE,
  CLASSIFY_GALAXIES_STAGE,
  CLASSIFY_GALAXIES_TARGET,
  CREATE_PROCESSED_TEMP_SQL,
  CURRENT_DEV_VALUES_SQL,
  GALAXY_DOMINANT_FRACTION,
  GALAXY_MIXED,
  GALAXY_NO_MAJORITY_FRACTION,
  GALAXY_PAGE_SQL,
  GALAXY_UNKNOWN,
  INSERT_PROCESSED_TEMP_SQL,
  INSERT_RUN_DONE_SQL,
  INSERT_RUN_RUNNING_SQL,
  MAX_U32,
  PROCESSED_TEMP_TABLE,
  RESOLVED_LANGUAGES_SQL,
  STARS_SQL,
  SWEEP_UNKNOWN_SQL,
  UPDATE_GALAXY_SQL,
  assignGalaxy,
  canonicalJson,
  classifyGalaxies,
  computePercentages,
  formatGalaxyReport,
  toSafeNonNegativeInteger,
  toU32,
} from './galaxy.js';

// ---------------------------------------------------------------------------
// Parte 1 — funcao pura (aceite #6: os 4 caminhos) e percentuais (D3)
// ---------------------------------------------------------------------------

describe('assignGalaxy — os 4 caminhos do aceite #6 com fronteiras EXATAS', () => {
  it('limiares como constantes nomeadas de fracao (3/5 e 2/5 — nunca floats)', () => {
    expect(GALAXY_DOMINANT_FRACTION).toEqual({ numerator: 3, denominator: 5 });
    expect(GALAXY_NO_MAJORITY_FRACTION).toEqual({ numerator: 2, denominator: 5 });
  });

  it('caminho 1 — dominante: pct > 60% vira a galaxia dessa linguagem', () => {
    const result = assignGalaxy(new Map([['TypeScript', 7], ['Go', 3]]), 10, [
      { language: 'Go', stars: 500 },
    ]);
    expect(result).toEqual({ galaxyId: 'TypeScript', languagesPercentages: { TypeScript: 0.7, Go: 0.3 } });
  });

  it('fronteira exata: 60% (6/10) NAO domina -> zona mista (nao cai no dominante)', () => {
    // A=60%, B=40%: nenhuma > 60%, mas A > 40% -> zona mista ('mixed').
    const result = assignGalaxy(new Map([['A', 6], ['B', 4]]), 10, [
      { language: 'B', stars: 999 },
    ]);
    // Mesmo com B tendo TODAS as stars do tiebreak, o tiebreak NAO vale: so
    // decide quando NENHUMA linguagem > 40%.
    expect(result.galaxyId).toBe(GALAXY_MIXED);
    expect(result.languagesPercentages).toEqual({ A: 0.6, B: 0.4 });
  });

  it('caminho 2 — sem dominante: nenhuma > 40% decide a linguagem do repo com mais stars', () => {
    // A=40% (exato — nao e "> 40%"), B=40%, C=20%: tiebreak por stars.
    const result = assignGalaxy(new Map([['A', 4], ['B', 4], ['C', 2]]), 10, [
      { language: 'Go', stars: 500 },
    ]);
    expect(result.galaxyId).toBe('Go');
    expect(result.languagesPercentages).toEqual({ A: 0.4, B: 0.4, C: 0.2 });
  });

  it('caminho 3a — empate no tiebreak com linguagens DIFERENTES -> zona mista', () => {
    const result = assignGalaxy(new Map([['A', 4], ['B', 4], ['C', 2]]), 10, [
      { language: 'TypeScript', stars: 500 },
      { language: 'Go', stars: 500 },
    ]);
    expect(result.galaxyId).toBe(GALAXY_MIXED);
  });

  it('caminho 3b — empate no tiebreak com a MESMA linguagem -> essa linguagem', () => {
    const result = assignGalaxy(new Map([['A', 4], ['B', 4], ['C', 2]]), 10, [
      { language: 'Go', stars: 900 },
      { language: 'Go', stars: 900 },
    ]);
    expect(result.galaxyId).toBe('Go');
  });

  it('caminho 3c — zona mista por maioria: alguma > 40% sem nenhuma > 60% (50/50)', () => {
    const result = assignGalaxy(new Map([['A', 5], ['B', 5]]), 10, [
      { language: 'B', stars: 999 },
    ]);
    expect(result.galaxyId).toBe(GALAXY_MIXED);
  });

  it('caminho 4 — unknown: dev sem NENHUM repo resolvido (commits resolvidos = 0)', () => {
    const result = assignGalaxy(new Map(), 0, []);
    expect(result).toEqual({ galaxyId: GALAXY_UNKNOWN, languagesPercentages: null });
  });

  it('invariancia defensiva: resolvedCommits > 0 com topStarsRepos vazio -> mixed (impossivel pelo chamador)', () => {
    const result = assignGalaxy(new Map([['A', 1], ['B', 1], ['C', 1]]), 3, []);
    expect(result.galaxyId).toBe(GALAXY_MIXED);
  });
});

describe('computePercentages — soma EXATAMENTE 1.0 (metodo do maior resto, D3)', () => {
  it('metade/metade: 0.5 e 0.5 sem resto', () => {
    expect(computePercentages(new Map([['A', 1], ['B', 1]]), 2)).toEqual({ A: 0.5, B: 0.5 });
  });

  it('1/3 + 1/3 + 1/3: 0.3333 + 0.3334 + 0.3333 = 1.0 LITERAL (arredondar cada um daria 0.9999)', () => {
    const result = computePercentages(new Map([['A', 1], ['B', 1], ['C', 1]]), 3);
    expect(Object.values(result).reduce((a, b) => a + b, 0)).toBe(1);
    expect(result).toEqual({ A: 0.3334, B: 0.3333, C: 0.3333 });
  });

  it('com resto: 2/3 vira 0.6667 e 1/3 vira 0.3333', () => {
    expect(computePercentages(new Map([['A', 2], ['B', 1]]), 3)).toEqual({ A: 0.6667, B: 0.3333 });
  });
});

describe('canonicalJson — comparacao de percentuais independe da ordem das chaves', () => {
  it('chaves ordenadas (a persistencia e JSONB: a ordem de gravacao nao importa)', () => {
    expect(canonicalJson({ b: 0.3, a: 0.7 })).toBe('{"a":0.7,"b":0.3}');
    expect(canonicalJson({ a: 0.7, b: 0.3 })).toBe(canonicalJson({ b: 0.3, a: 0.7 }));
  });
});

// ---------------------------------------------------------------------------
// Parte 2 — forma das SQLs e ausencia de limiares (regra inviolavel #2)
// ---------------------------------------------------------------------------

describe('SQLs da atribuicao — keyset composto e NENHUM limiar (regra inviolavel #2)', () => {
  it('GALAXY_PAGE_SQL: keyset COMPOSTO (actor, repo) sobre a MV com GROUP BY do SummingMergeTree', () => {
    expect(GALAXY_PAGE_SQL).toContain(`FROM mv_dev_language_monthly`);
    expect(GALAXY_PAGE_SQL).toContain('actor_id > {cursorActor:UInt32}');
    expect(GALAXY_PAGE_SQL).toContain('(actor_id = {cursorActor:UInt32} AND repo_id > {cursorRepo:UInt32})');
    // SummingMergeTree exige sum(commits) com GROUP BY do par.
    expect(GALAXY_PAGE_SQL).toContain('sum(commits) AS commits');
    expect(GALAXY_PAGE_SQL).toContain('GROUP BY actor_id, repo_id');
    expect(GALAXY_PAGE_SQL).toContain('ORDER BY actor_id, repo_id');
    expect(GALAXY_PAGE_SQL).toContain('LIMIT {pageSize:UInt32}');
  });

  it('NENHUM limiar de classificacao vaza para as SQLs (nem 60, nem 40, nem 0.6/0.4)', () => {
    const allSql = [
      GALAXY_PAGE_SQL,
      RESOLVED_LANGUAGES_SQL,
      STARS_SQL,
      CURRENT_DEV_VALUES_SQL,
      UPDATE_GALAXY_SQL,
      CREATE_PROCESSED_TEMP_SQL,
      INSERT_PROCESSED_TEMP_SQL,
      SWEEP_UNKNOWN_SQL,
      INSERT_RUN_RUNNING_SQL,
      INSERT_RUN_DONE_SQL,
    ].join('\n');
    for (const forbidden of ['0.6', '0.4', '0.60', '0.40', '60%', '40%']) {
      expect(allSql.includes(forbidden)).toBe(false);
    }
  });

  it('lookups por chave: linguagem resolvida no Postgres (IS NOT NULL), stars em mv_repo_stars', () => {
    expect(RESOLVED_LANGUAGES_SQL).toContain('FROM repo_languages');
    expect(RESOLVED_LANGUAGES_SQL).toContain('language IS NOT NULL');
    expect(RESOLVED_LANGUAGES_SQL).toContain('ANY($1::bigint[])');
    expect(STARS_SQL).toContain('FROM mv_repo_stars');
    expect(STARS_SQL).toContain('{ids:Array(UInt32)}');
  });

  it('honestidade e varredura: delta zipped, temp table da varredura, condicoes da sweep', () => {
    expect(UPDATE_GALAXY_SQL).toContain('UPDATE devs');
    expect(UPDATE_GALAXY_SQL).toContain('unnest($1::bigint[])');
    expect(UPDATE_GALAXY_SQL).toContain('unnest($2::text[])');
    expect(UPDATE_GALAXY_SQL).toContain('unnest($3::jsonb[])');
    expect(UPDATE_GALAXY_SQL).toContain('WHERE devs.dev_id = u.dev_id');
    expect(INSERT_PROCESSED_TEMP_SQL).toContain(`INSERT INTO ${PROCESSED_TEMP_TABLE}`);
    expect(INSERT_PROCESSED_TEMP_SQL).toContain('ON CONFLICT DO NOTHING');
    expect(SWEEP_UNKNOWN_SQL).toContain('galaxy_id IS NULL');
    expect(SWEEP_UNKNOWN_SQL).toContain(`FROM ${PROCESSED_TEMP_TABLE}`);
    expect(SWEEP_UNKNOWN_SQL).toContain('NOT EXISTS');
  });

  it('registro em pipeline_runs: running no inicio, done com rows=scanned no fim', () => {
    expect(INSERT_RUN_RUNNING_SQL).toContain("'running'");
    expect(INSERT_RUN_DONE_SQL).toContain("'done'");
    expect(INSERT_RUN_DONE_SQL).toContain('rows = EXCLUDED.rows');
    expect(INSERT_RUN_RUNNING_SQL).toContain('ON CONFLICT (stage, target)');
  });
});

// ---------------------------------------------------------------------------
// Fakes — ClickHouse (keyset composto) e Postgres (por run)
// ---------------------------------------------------------------------------

interface GalaxyRow {
  actor_id: number;
  repo_id: number;
  commits: number;
}

/**
 * Fake do ClickHouse com o MESMO filtro do GALAXY_PAGE_SQL: a posicao da
 * proxima pagina e (cursorActor, cursorRepo) e a tabela e varrida em ordem
 * (actor_id, repo_id). As chamadas ficam registradas em `pageCalls` para o
 * teste medir o PROGRESSO do keyset composto.
 */
class FakeClickHouse {
  table: GalaxyRow[] = [];
  /** repo_id -> stars (ausente = 0, como a MV). */
  stars: Map<number, number> = new Map();
  pageCalls: Array<{ cursorActor: number; cursorRepo: number; pageSize: number }> = [];
  starsCalls: number[][] = [];
  closed = 0;

  async query(request: {
    query: string;
    query_params?: Record<string, unknown>;
  }): Promise<{ json<T>(): Promise<T> }> {
    if (request.query.includes('mv_dev_language_monthly')) {
      const qp = request.query_params as { cursorActor: number; cursorRepo: number; pageSize: number };
      this.pageCalls.push({ cursorActor: qp.cursorActor, cursorRepo: qp.cursorRepo, pageSize: qp.pageSize });
      const rows = this.table
        .filter(
          (row) =>
            row.actor_id > qp.cursorActor ||
            (row.actor_id === qp.cursorActor && row.repo_id > qp.cursorRepo),
        )
        .slice(0, qp.pageSize);
      return {
        json: async <T>(): Promise<T> =>
          rows.map((row) => ({
            actor_id: String(row.actor_id),
            repo_id: String(row.repo_id),
            commits: String(row.commits),
          })) as unknown as T,
      };
    }
    if (request.query.includes('mv_repo_stars')) {
      const ids = request.query_params?.['ids'] as number[];
      this.starsCalls.push(ids);
      const rows = ids
        .filter((id) => this.stars.has(id))
        .map((id) => ({ repo_id: String(id), stars: String(this.stars.get(id)) }));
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
 * Fake do Postgres: cursor, status do run, linguagens, estado corrente dos
 * devs, delta zipped, temp table e varredura final (rowCount configuravel).
 */
class FakePgClient {
  cursorValue: number | null = null;
  lastRunStatus: string | null = null;
  /** repo_id -> linguagem; entrada com null = resolvido-sem-linguagem. */
  languages: Map<number, string | null> = new Map();
  /** dev_id -> estado corrente gravado em devs. */
  currentDevs: Map<number, { galaxyId: string | null; percentagesText: string | null }> = new Map();
  sweptRowCount = 0;
  released = 0;

  queries: string[] = [];
  updateParams: unknown[][] = [];
  setCursorCalls: Array<[number, string]> = [];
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
      return { rows: [], rowCount: 0 };
    }
    if (trimmed.startsWith('SELECT repo_id, language FROM repo_languages')) {
      const rows = [];
      for (const id of (params?.[0] as number[]) ?? []) {
        const language = this.languages.get(id);
        if (language !== undefined && language !== null) {
          rows.push({ repo_id: String(id), language });
        }
      }
      return { rows, rowCount: rows.length };
    }
    if (trimmed.startsWith('SELECT dev_id, galaxy_id')) {
      const rows = [];
      for (const id of (params?.[0] as number[]) ?? []) {
        const dev = this.currentDevs.get(id);
        if (dev !== undefined) {
          rows.push({ dev_id: String(id), galaxy_id: dev.galaxyId, languages_percentages: dev.percentagesText });
        }
      }
      return { rows, rowCount: rows.length };
    }
    if (trimmed.startsWith('UPDATE devs d')) {
      return { rows: [], rowCount: this.sweptRowCount };
    }
    if (trimmed.startsWith('UPDATE devs')) {
      this.updateParams.push(params ?? []);
      return { rows: [], rowCount: 0 };
    }
    if (trimmed.startsWith('INSERT INTO sync_cursors')) {
      this.setCursorCalls.push([Number(params?.[1]), String(params?.[2])]);
      return { rows: [], rowCount: 0 };
    }
    if (trimmed.startsWith('INSERT INTO galaxy_processed')) {
      this.processedInserts.push((params?.[0] as number[]) ?? []);
      return { rows: [], rowCount: 0 };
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

/** Cenario base do T1: 3 devs — dominante, dominante-em-Go e unknown. */
function baseScenario(): { ch: FakeClickHouse; pg: FakePgClient } {
  const ch = new FakeClickHouse();
  ch.table = [
    { actor_id: 101, repo_id: 1, commits: 10 },
    { actor_id: 101, repo_id: 2, commits: 7 },
    { actor_id: 202, repo_id: 3, commits: 5 },
    { actor_id: 202, repo_id: 4, commits: 3 },
    { actor_id: 202, repo_id: 5, commits: 2 },
    { actor_id: 202, repo_id: 6, commits: 1 },
    { actor_id: 202, repo_id: 7, commits: 1 },
    { actor_id: 303, repo_id: 8, commits: 9 },
  ];
  const pg = new FakePgClient();
  pg.languages.set(1, 'TypeScript');
  pg.languages.set(2, 'TypeScript');
  pg.languages.set(3, 'Go');
  pg.languages.set(4, 'Go');
  pg.languages.set(5, 'TypeScript');
  pg.languages.set(6, 'Go');
  pg.languages.set(7, 'TypeScript');
  // Repo 8: resolvido SEM linguagem (404/451/403) — nao entra em nenhuma conta.
  pg.languages.set(8, null);
  // Devs existem em devs (synced) com galaxia ainda nao atribuida (NULL).
  for (const actor of [101, 202, 303]) {
    pg.currentDevs.set(actor, { galaxyId: null, percentagesText: null });
  }
  return { ch, pg };
}

// ---------------------------------------------------------------------------
// Parte 3 — fluxo (decisoes 4-8 do header)
// ---------------------------------------------------------------------------

describe('classifyGalaxies — fluxo com fakes (keyset composto)', () => {
  it('acumula dev atraves de paginas, flush no actor diferente, posicao composta avanca (T1)', async () => {
    const { ch, pg } = baseScenario();
    const logged: string[] = [];

    const result = await classifyGalaxies({ ...deps(ch, pg), pageSize: 2, log: (m) => logged.push(m) });

    // Dev 101: 17/17 TypeScript -> dominante; 202: Go 9/12 (75%) -> Go;
    // 303: nenhum repo resolvido -> unknown. Pages: 8 linhas / pageSize 2 = 4.
    expect(result).toMatchObject({
      scanned: 3,
      changed: 3,
      unchanged: 0,
      missingInDevs: 0,
      pages: 4,
      lastCursor: 303,
      resumedFrom: 0,
    });
    expect(result.distribution.byGalaxy).toEqual({ TypeScript: 1, Go: 1, unknown: 1 });
    // Posicao da proxima pagina: (actor, repo) — exactamente apos o prefixo
    // ja acumulado do dev pendurado (decisao 5; repo max = skip do actor).
    expect(ch.pageCalls).toEqual([
      { cursorActor: 0, cursorRepo: MAX_U32, pageSize: 2 },
      { cursorActor: 101, cursorRepo: 2, pageSize: 2 },
      { cursorActor: 202, cursorRepo: 4, pageSize: 2 },
      { cursorActor: 202, cursorRepo: 6, pageSize: 2 },
      { cursorActor: 303, cursorRepo: 8, pageSize: 2 },
    ]);
    // 3 UPDATEs zipped: um por flush (101, 202, e o pendurado 303 no EOF).
    expect(pg.updateParams).toEqual([
      [[101], ['TypeScript'], ['{"TypeScript":1}']],
      [[202], ['Go'], ['{"Go":0.75,"TypeScript":0.25}']],
      [[303], ['unknown'], [null]],
    ]);
    // Checkpoint por pagina: cursor = ultimo actor COMPLETO — o pendurado nao
    // avanca durante as paginas dele (101; 202 so avanca no flush do 202).
    expect(pg.setCursorCalls.map(([cursor]) => cursor)).toEqual([0, 101, 101, 202]);
    // Stars do tiebreak: 1 unico batch por flush com os repos do lote.
    expect(ch.starsCalls).toEqual([[1, 2], [3, 4, 5, 6, 7], [8]]);
    // Auditoria: running no inicio, done com rows=scanned no fim.
    expect(pg.insertedRunStatus).toEqual(['running', 'done']);
    expect(pg.released).toBe(1);
    expect(logged.some((m) => m.includes('pagina 4: 2 linhas'))).toBe(true);
    expect(logged.some((m) => m.includes('run concluido: 3 varridos, 3 alterados'))).toBe(true);
  });

  it('dev que ENCHE a pagina inteira: progresso garantido (o bug do brief)', async () => {
    // Cenario do DESVIO do brief (ver GALAXY_PAGE_SQL): um dev com 10 repos,
    // pageSize 3 — com a chave simples `actor_id > cursor`, a pagina inteira
    // seria re-leitura do mesmo dev e o cursor nunca avancaria (loop infinito
    // MEDIDO no desenvolvimento). Com a posicao composta, cada pagina comeca
    // exatamente apos o maxRepoId ja acumulado.
    const ch = new FakeClickHouse();
    ch.table = Array.from({ length: 10 }, (_, i) => ({ actor_id: 7, repo_id: i + 1, commits: i + 1 }));
    const pg = new FakePgClient();
    for (let repo = 1; repo <= 10; repo += 1) {
      pg.languages.set(repo, 'TypeScript');
    }
    pg.currentDevs.set(7, { galaxyId: null, percentagesText: null });

    const result = await classifyGalaxies({ ...deps(ch, pg), pageSize: 3 });

    expect(result).toMatchObject({ scanned: 1, changed: 1, pages: 4, lastCursor: 7 });
    // Posicao composta a cada pagina; a 5a chamada (vazia) encerra o run.
    expect(ch.pageCalls).toEqual([
      { cursorActor: 0, cursorRepo: MAX_U32, pageSize: 3 },
      { cursorActor: 7, cursorRepo: 3, pageSize: 3 },
      { cursorActor: 7, cursorRepo: 6, pageSize: 3 },
      { cursorActor: 7, cursorRepo: 9, pageSize: 3 },
      { cursorActor: 7, cursorRepo: 10, pageSize: 3 },
    ]);
    // Um unico flush no EOF, com TODOS os 10 repos (55 commits) acumulados.
    expect(pg.updateParams).toEqual([[[7], ['TypeScript'], ['{"TypeScript":1}']]]);
    expect(pg.processedInserts).toEqual([[7]]);
    // Cursor persistido nunca avanca durante o pendurado: retomada re-le o
    // dev inteiro do zero (idempotente). O EOF fecha lastCursor = 7.
    expect(pg.setCursorCalls.map(([cursor]) => cursor)).toEqual([0, 0, 0, 0]);
  });

  it('tiebreak por stars vindo de mv_repo_stars (nenhuma linguagem > 40%)', async () => {
    const ch = new FakeClickHouse();
    ch.table = [
      { actor_id: 404, repo_id: 1, commits: 4 }, // TypeScript
      { actor_id: 404, repo_id: 2, commits: 4 }, // Go — repo com 500 stars
      { actor_id: 404, repo_id: 3, commits: 2 }, // Rust
    ];
    ch.stars.set(2, 500);
    const pg = new FakePgClient();
    pg.languages.set(1, 'TypeScript');
    pg.languages.set(2, 'Go');
    pg.languages.set(3, 'Rust');
    pg.currentDevs.set(404, { galaxyId: null, percentagesText: null });

    const result = await classifyGalaxies({ ...deps(ch, pg), pageSize: 10 });

    // 40% exato nao conta como "> 40%": decide o repo com mais stars (Go).
    expect(result).toMatchObject({ scanned: 1, changed: 1 });
    expect(pg.updateParams).toEqual([
      [[404], ['Go'], ['{"TypeScript":0.4,"Go":0.4,"Rust":0.2}']],
    ]);
    expect(ch.starsCalls).toEqual([[1, 2, 3]]);
  });

  it('honestidade: ja corretos viram unchanged; ordem de chaves do JSONB nao gera UPDATE', async () => {
    const { ch, pg } = baseScenario();
    pg.currentDevs.set(101, { galaxyId: 'TypeScript', percentagesText: '{"TypeScript":1}' });
    // 202 correto, mas com percentuais gravados em OUTRA ordem de chaves.
    pg.currentDevs.set(202, {
      galaxyId: 'Go',
      percentagesText: '{"TypeScript":0.25,"Go":0.75}',
    });
    // 303 gravado com galaxia errada (dominante em vez de unknown).
    pg.currentDevs.set(303, { galaxyId: 'TypeScript', percentagesText: null });

    const result = await classifyGalaxies({ ...deps(ch, pg), pageSize: 2 });

    expect(result).toMatchObject({ scanned: 3, changed: 1, unchanged: 2 });
    // So o 303 gera UPDATE; 101 e 202 (ordem canonica igual) nao reescritos.
    expect(pg.updateParams).toEqual([[[303], ['unknown'], [null]]]);
    // Distribuicao = estado-ALVO dos varridos (inclui os unchanged — D8).
    expect(result.distribution.byGalaxy).toEqual({ TypeScript: 1, Go: 1, unknown: 1 });
  });

  it('dev do streaming SEM linha em devs (opt-out/deletado): missingInDevs logado, nunca UPDATE', async () => {
    const ch = new FakeClickHouse();
    ch.table = [{ actor_id: 505, repo_id: 1, commits: 3 }];
    const pg = new FakePgClient();
    pg.languages.set(1, 'Go');
    const logged: string[] = [];

    const result = await classifyGalaxies({ ...deps(ch, pg), pageSize: 10, log: (m) => logged.push(m) });

    expect(result).toMatchObject({ scanned: 1, changed: 0, missingInDevs: 1 });
    expect(pg.updateParams).toEqual([]);
    expect(logged.some((m) => m.includes('dev 505 do streaming sem linha em devs'))).toBe(true);
  });

  it('retomada: run anterior interrompido (error) comeca na posicao composta do cursor', async () => {
    const { ch, pg } = baseScenario();
    pg.lastRunStatus = 'error';
    pg.cursorValue = 101;
    const logged: string[] = [];

    const result = await classifyGalaxies({ ...deps(ch, pg), pageSize: 2, log: (m) => logged.push(m) });

    expect(logged.some((m) => m.includes('retomando do cursor 101'))).toBe(true);
    expect(result).toMatchObject({ scanned: 2, resumedFrom: 101, lastCursor: 303 });
    // Primeira pagina comeca DEPOIS do actor COMPLETO 101 — o 101 ja foi
    // flushado no run morto e nao e re-lido (repo max = skip completo).
    expect(ch.pageCalls[0]).toEqual({ cursorActor: 101, cursorRepo: MAX_U32, pageSize: 2 });
    // Apenas 202 e 303 sao reclassificados (101 nao aparece em nenhum UPDATE).
    expect(pg.updateParams).toEqual([
      [[202], ['Go'], ['{"Go":0.75,"TypeScript":0.25}']],
      [[303], ['unknown'], [null]],
    ]);
  });

  it('run anterior concluido (done): varredura do zero mesmo com cursor persistido', async () => {
    const { ch, pg } = baseScenario();
    pg.lastRunStatus = 'done';
    pg.cursorValue = 999;

    const result = await classifyGalaxies({ ...deps(ch, pg), pageSize: 10 });

    expect(result.resumedFrom).toBe(0);
    expect(result.scanned).toBe(3);
    // Posicao inicial da varredura do zero.
    expect(ch.pageCalls[0]).toEqual({ cursorActor: 0, cursorRepo: MAX_U32, pageSize: 10 });
  });

  it('varredura final: devs sem linha na MV viram unknown (sweptUnknown contado e logado)', async () => {
    const ch = new FakeClickHouse(); // MV vazia — nenhum dev no streaming.
    const pg = new FakePgClient();
    pg.sweptRowCount = 2;
    const logged: string[] = [];

    const result = await classifyGalaxies({ ...deps(ch, pg), pageSize: 10, log: (m) => logged.push(m) });

    expect(result).toMatchObject({ scanned: 0, changed: 0, sweptUnknown: 2, pages: 0, lastCursor: 0 });
    expect(result.distribution.byGalaxy).toEqual({});
    expect(logged.some((m) => m.includes("2 devs sem linha na MV marcados como 'unknown'"))).toBe(true);
    expect(pg.insertedRunStatus).toEqual(['running', 'done']);
  });

  it('linha corrompida aborta com contexto (nunca metrica inventada)', async () => {
    const pg = new FakePgClient();
    pg.languages.set(1, 'Go');

    // commits corrompido: passa pelo filtro do keyset (so filtra actor/repo).
    const badCommits = new FakeClickHouse();
    badCommits.table = [{ actor_id: 7, repo_id: 1, commits: Number.NaN }];
    await expect(
      classifyGalaxies({ ...deps(badCommits, pg), pageSize: 10 }),
    ).rejects.toThrow(/commits do dev 7 repo 1/);

    // actor_id acima do dominio u32 (maior que a posicao composta, chega ao parser).
    const overActor = new FakeClickHouse();
    overActor.table = [{ actor_id: 4_294_967_296, repo_id: 1, commits: 5 }];
    await expect(classifyGalaxies({ ...deps(overActor, pg), pageSize: 10 })).rejects.toThrow(/actor_id/);
  });

  it('fronteiras de dominio do parser: u32 valido, fora de u32, lixo, nao-inteiro', async () => {
    expect(toU32('4294967295', 'actor_id')).toBe(4_294_967_295);
    expect(toU32(7, 'actor_id')).toBe(7);
    expect(() => toU32('0', 'actor_id')).toThrow(/actor_id/);
    expect(() => toU32('4294967296', 'actor_id')).toThrow(/actor_id/);
    expect(() => toU32('abc', 'actor_id')).toThrow(/actor_id/);
    expect(() => toU32('1.5', 'actor_id')).toThrow(/actor_id/);
    expect(toSafeNonNegativeInteger('0', 'commits')).toBe(0);
    expect(toSafeNonNegativeInteger('9007199254740991', 'commits')).toBe(9_007_199_254_740_991);
    expect(() => toSafeNonNegativeInteger('-1', 'commits')).toThrow(/commits/);
    expect(() => toSafeNonNegativeInteger('9007199254740993', 'commits')).toThrow(/commits/);
    expect(() => toSafeNonNegativeInteger('NaN', 'commits')).toThrow(/commits/);
  });

  it('pageSize invalido e RangeError', async () => {
    const { ch, pg } = baseScenario();
    await expect(classifyGalaxies({ ...deps(ch, pg), pageSize: 0 })).rejects.toThrow(RangeError);
    await expect(classifyGalaxies({ ...deps(ch, pg), pageSize: 1.5 })).rejects.toThrow(RangeError);
  });

  it('formatGalaxyReport traz contagens, distribuicao e cursor (regra 6 + aceite #7)', () => {
    const report = formatGalaxyReport({
      scanned: 3,
      changed: 2,
      unchanged: 1,
      sweptUnknown: 4,
      missingInDevs: 0,
      pages: 2,
      lastCursor: 303,
      resumedFrom: 0,
      distribution: { byGalaxy: { TypeScript: 2, unknown: 1 } },
      elapsedMs: 42,
    });
    expect(report).toContain('classify-galaxies ok (2 paginas, 42ms)');
    expect(report).toContain('3 varridos (2 alterados, 1 ja corretos)');
    expect(report).toContain('varredura final: 4 devs sem linha na MV -> unknown');
    expect(report).toContain('TypeScript=2');
    expect(report).toContain('unknown=1');
    expect(report).toContain('soma galaxias: 3 (== scanned: true)');
    expect(report).toContain('cursor: 303 (retomada de 0)');
  });
});

// ---------------------------------------------------------------------------
// Parte 4 — CLI (deps injetaveis)
// ---------------------------------------------------------------------------

describe('CLI classify-galaxies — run com deps injetaveis', () => {
  it('roda o fluxo e imprime o relatorio; nao toca process.exitCode no sucesso', async () => {
    const { ch, pg } = baseScenario();
    const out: string[] = [];
    let exitCode: number | undefined;
    await runClassifyGalaxies(['--page-size', '2'], {
      clickhouse: ch as unknown as ClickHouseClient,
      pool: pg as unknown as Pool,
      log: () => undefined,
      out: (m) => out.push(m),
      setExitCode: (code) => {
        exitCode = code;
      },
    });
    expect(out.join('\n')).toContain('classify-galaxies ok');
    expect(out.join('\n')).toContain('TypeScript=1');
    expect(exitCode).toBeUndefined();
    expect(pg.queries.at(-1)).toBe('end'); // pool fechado no finally
    expect(ch.closed).toBe(1);
  });

  it('falha do fluxo vira exit code 1 com a mensagem logada (nunca sai em silencio)', async () => {
    const ch = new FakeClickHouse();
    ch.table = [{ actor_id: 7, repo_id: 1, commits: Number.NaN }];
    const pg = new FakePgClient();
    const logged: string[] = [];
    let exitCode: number | undefined;
    await runClassifyGalaxies([], {
      clickhouse: ch as unknown as ClickHouseClient,
      pool: pg as unknown as Pool,
      log: (m) => logged.push(m),
      out: () => undefined,
      setExitCode: (code) => {
        exitCode = code;
      },
    });
    expect(exitCode).toBe(1);
    expect(logged.some((m) => m.includes('falha ao classificar galaxias: '))).toBe(true);
    expect(pg.queries.at(-1)).toBe('end');
    expect(ch.closed).toBe(1);
  });
});

describe('constantes de pagina e claves', () => {
  it('defaults consistentes: pagina 50k e chaves de stage/target', () => {
    expect(CLASSIFY_GALAXIES_PAGE_SIZE).toBe(50_000);
    expect(CLASSIFY_GALAXIES_STAGE).toBe('classify-galaxies');
    expect(CLASSIFY_GALAXIES_TARGET).toBe('devs');
  });
});