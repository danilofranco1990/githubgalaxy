// Testes da agregacao de constelacoes — GU-406 (L4-06).
//
// Parte 1 — unit (sem rede): rankOrgs (ordenacao deterministica totalCommits
//   DESC, memberCount DESC, orgId ASC; top N; cut; topN invalido),
//   assembleConstellation (id con_<org_id>, centroide com membros
//   posicionados, centroide NULL sem posicionados, galaxia do central, galaxia
//   NULL sem central, central sem galaxia), assembleConstellations (stats).
// Parte 2 — SQL: forma das constantes (keyset COMPOSTO (org_id, dev_id) —
//   licao do GU-402, lookups batch em chunks, GROUP BY actor_id+repo_id no CH)
//   e prova de que NENHUM limiar (topN, pageSize, chunk) vaza para o SQL —
//   regra inviolavel #2.
// Parte 3 — fluxo com fakes: paginacao composta (org com membros espalhados
//   por 2 paginas — o caso do loop do GU-402), lookups batch por chunk, no
//   central por membro multi-org (atribuicao por repos da SUA org), substituicao
//   atomica + ROLLBACK em falha, pipeline_runs, mismatch de contagem de membros
//   LANCA, corrupcoes de totais/login LANÇAM, relatorio.
// Parte 4 — CLI com deps injetaveis: parse dos flags e o caminho inteiro.
// Parte 5 — integracao real PG + CH (skipIf probe, banco universe_test_constellations):
//   org sintetica com membros conhecidos produz centro e no central corretos
//   (aceite #7), idempotencia (2 runs -> mesmo resultado), pipeline_runs done.

import { createClient, type ClickHouseClient } from '@clickhouse/client';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Pool as PgPool, type Pool, type PoolClient } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { parseConstellationsArgs, runClassifyConstellations } from '../cli.js';
import { defaultMigrationsDir, pgConfigFromEnv, runMigrations } from '../db/migrate.js';
import { clickhouseConfigFromEnv } from '../ingest/loader.js';
import {
  CLASSIFY_CONSTELLATIONS_PAGE_SIZE,
  CONSTELLATION_CENTRAL_COMMITS_SQL,
  CONSTELLATION_DETAIL_CHUNK,
  CONSTELLATION_ORG_LOGINS_SQL,
  CONSTELLATION_ORG_REPOS_SQL,
  CONSTELLATION_ORGS_TOTAL_SQL,
  CONSTELLATION_PAGE_SQL,
  CONSTELLATION_TOP_MEMBERS_SQL,
  CONSTELLATION_TOP_N_DEFAULT,
  DELETE_CONSTELLATIONS_SQL,
  INSERT_CONSTELLATIONS_SQL,
  INSERT_RUN_DONE_SQL,
  INSERT_RUN_RUNNING_SQL,
  assembleConstellation,
  assembleConstellations,
  classifyConstellations,
  formatConstellationReport,
  rankOrgs,
  type ConstellationDetails,
} from './constellations.js';

// ---------------------------------------------------------------------------
// Parte 1 — funcoes puras
// ---------------------------------------------------------------------------

describe('rankOrgs — ranking deterministico e recorte', () => {
  it('ordena por (totalCommits DESC, memberCount DESC, orgId ASC) e corta nos top N', () => {
    const orgs = new Map([
      [10, { memberCount: 1, totalCommits: 5 }],
      [20, { memberCount: 3, totalCommits: 5 }],
      [30, { memberCount: 2, totalCommits: 9 }],
      [40, { memberCount: 9, totalCommits: 5 }],
    ]);
    const { ranked, stats } = rankOrgs(orgs, 2);
    // 30 (9 commits) primeiro; empate em 5 commits desempata por memberCount
    // DESC: 40 (9) > 20 (3) > 10 (1). Cortadas: 20 e 10.
    expect(ranked).toEqual([
      { orgId: 30, memberCount: 2, totalCommits: 9 },
      { orgId: 40, memberCount: 9, totalCommits: 5 },
    ]);
    expect(stats).toEqual({ seen: 4, cut: 2 });
  });

  it('empate total de commits: desempata por memberCount e depois orgId ASC (deterministico)', () => {
    // Em dev todos os commits sao 0 (ADR-20260802) — o desempate decide.
    const orgs = new Map([
      [50, { memberCount: 1, totalCommits: 0 }],
      [10, { memberCount: 3, totalCommits: 0 }],
      [20, { memberCount: 3, totalCommits: 0 }],
    ]);
    const { ranked } = rankOrgs(orgs, 2);
    expect(ranked.map((org) => org.orgId)).toEqual([10, 20]);
    expect(CONSTELLATION_TOP_N_DEFAULT).toBe(2000);
  });

  it('topN >= total: nada cortado, cut 0', () => {
    const orgs = new Map([[1, { memberCount: 1, totalCommits: 1 }]]);
    const { ranked, stats } = rankOrgs(orgs, 10);
    expect(ranked).toHaveLength(1);
    expect(stats).toEqual({ seen: 1, cut: 0 });
  });

  it('mapa vazio: ranked vazio, cut 0', () => {
    const { ranked, stats } = rankOrgs(new Map(), 2000);
    expect(ranked).toEqual([]);
    expect(stats).toEqual({ seen: 0, cut: 0 });
  });

  it('topN invalido lanca RangeError', () => {
    expect(() => rankOrgs(new Map(), 0)).toThrow(RangeError);
    expect(() => rankOrgs(new Map(), 1.5)).toThrow(RangeError);
    expect(() => rankOrgs(new Map(), Number.NaN)).toThrow(RangeError);
  });
});

function baseDetails(over: Partial<ConstellationDetails> = {}): ConstellationDetails {
  return {
    orgId: 2001,
    name: 'acme-corp',
    memberCount: 3,
    totalCommits: 180,
    centralDevId: 1001,
    centralCommits: 10,
    members: [
      { devId: 1001, galaxyId: 'TypeScript', posX: 10, posY: 20, posZ: 30 },
      { devId: 1002, galaxyId: 'Go', posX: 30, posY: 40, posZ: 50 },
      { devId: 1003, galaxyId: null, posX: null, posY: null, posZ: null },
    ],
    ...over,
  };
}

describe('assembleConstellation — derivacao pura de uma org', () => {
  it('aceite #7 — id con_<org_id>, centroide = media dos membros posicionados, galaxia do central', () => {
    const constellation = assembleConstellation(baseDetails());
    expect(constellation.id).toBe('con_2001');
    expect(constellation.name).toBe('acme-corp');
    expect(constellation.position).toEqual([20, 30, 40]); // (10+30)/2, (20+40)/2, (30+50)/2
    expect(constellation.galaxyId).toBe('TypeScript'); // galaxia do central 1001
    expect(constellation.memberCount).toBe(3);
    expect(constellation.totalCommits).toBe(180);
    expect(constellation.centralDevId).toBe(1001);
    expect(constellation.centralCommits).toBe(10);
  });

  it('regra 7 — nenhum membro posicionado => centroide NULL, nunca fabricado', () => {
    const constellation = assembleConstellation(
      baseDetails({
        members: [{ devId: 1001, galaxyId: 'TypeScript', posX: null, posY: null, posZ: null }],
      }),
    );
    expect(constellation.position).toBeNull();
    // A galaxia ainda vem do central (o central e membro da org).
    expect(constellation.galaxyId).toBe('TypeScript');
  });

  it('regra 7 — sem central => galaxia NULL (melhor omitir do que adivinhar)', () => {
    const constellation = assembleConstellation(baseDetails({ centralDevId: null, centralCommits: 0 }));
    expect(constellation.galaxyId).toBeNull();
  });

  it('central sem galaxia => galaxy_id NULL', () => {
    const constellation = assembleConstellation(
      baseDetails({
        members: [{ devId: 1001, galaxyId: null, posX: 10, posY: 20, posZ: 30 }],
      }),
    );
    expect(constellation.galaxyId).toBeNull();
  });

  it('membro parcialmente posicionado nao contribui ao centroide', () => {
    const constellation = assembleConstellation(
      baseDetails({
        members: [
          { devId: 1001, galaxyId: 'TypeScript', posX: 10, posY: 20, posZ: 30 },
          { devId: 1002, galaxyId: 'Go', posX: 30, posY: null, posZ: 50 }, // incompleto
        ],
      }),
    );
    expect(constellation.position).toEqual([10, 20, 30]); // so o 1001 conta
  });
});

describe('assembleConstellations — stats de corte (regra 6)', () => {
  it('conta sem central, sem centroide e sem galaxia', () => {
    const { constellations, stats } = assembleConstellations([
      baseDetails({
        centralDevId: null,
        centralCommits: 0,
        members: [{ devId: 1, galaxyId: null, posX: null, posY: null, posZ: null }],
      }),
      baseDetails({
        orgId: 2002,
        centralDevId: 5, // o central precisa estar entre os membros
        centralCommits: 4,
        members: [{ devId: 5, galaxyId: 'Rust', posX: 1, posY: 2, posZ: 3 }],
      }),
    ]);
    expect(constellations.map((c) => c.id)).toEqual(['con_2001', 'con_2002']);
    expect(stats).toEqual({ withoutCentral: 1, unpositioned: 1, withoutGalaxy: 1 });
  });
});

// ---------------------------------------------------------------------------
// Parte 2 — SQL (regra inviolavel #2: nenhum limiar no SQL)
// ---------------------------------------------------------------------------

describe('SQLs da agregacao — keyset composto, chunks e NENHUM limiar', () => {
  it('CONSTELLATION_PAGE_SQL: keyset COMPOSTO (org_id, dev_id) — licao do GU-402', () => {
    expect(CONSTELLATION_PAGE_SQL).toContain('FROM org_members m JOIN devs d ON d.dev_id = m.dev_id');
    expect(CONSTELLATION_PAGE_SQL).toContain('(m.org_id, m.dev_id) > ($1::bigint, $2::bigint)');
    expect(CONSTELLATION_PAGE_SQL).toContain('ORDER BY m.org_id, m.dev_id');
    expect(CONSTELLATION_PAGE_SQL).toContain('LIMIT $3');
    // Keyset de coluna unica LOOPA em org com membros suficientes para encher
    // a pagina — o par (org_id, dev_id) e o cursor.
    expect(CONSTELLATION_PAGE_SQL).not.toContain('dev_id > $1');
  });

  it('lookups batch por chunk: logins, membros e repos por ANY($1::bigint[])', () => {
    expect(CONSTELLATION_ORG_LOGINS_SQL).toContain('FROM orgs');
    expect(CONSTELLATION_ORG_LOGINS_SQL).toContain('ANY($1::bigint[])');
    expect(CONSTELLATION_TOP_MEMBERS_SQL).toContain('FROM org_members m JOIN devs d ON d.dev_id = m.dev_id');
    expect(CONSTELLATION_TOP_MEMBERS_SQL).toContain('m.org_id = ANY($1::bigint[])');
    expect(CONSTELLATION_TOP_MEMBERS_SQL).toContain('d.galaxy_id');
    expect(CONSTELLATION_TOP_MEMBERS_SQL).toContain('d.pos_x, d.pos_y, d.pos_z');
    expect(CONSTELLATION_ORG_REPOS_SQL).toContain('FROM repos');
    expect(CONSTELLATION_ORG_REPOS_SQL).toContain('owner_dev_id = ANY($1::bigint[])');
    expect(CONSTELLATION_DETAIL_CHUNK).toBe(500);
  });

  it('no central no ClickHouse: soma por (actor_id, repo_id) da MV de linguagem', () => {
    expect(CONSTELLATION_CENTRAL_COMMITS_SQL).toContain('FROM mv_dev_language_monthly');
    expect(CONSTELLATION_CENTRAL_COMMITS_SQL).toContain('sum(commits) AS commits');
    expect(CONSTELLATION_CENTRAL_COMMITS_SQL).toContain('{ids:Array(UInt32)}');
    expect(CONSTELLATION_CENTRAL_COMMITS_SQL).toContain('GROUP BY actor_id, repo_id');
  });

  it('totais e substituicao atomica', () => {
    expect(CONSTELLATION_ORGS_TOTAL_SQL).toContain('count(*) AS total');
    expect(CONSTELLATION_ORGS_TOTAL_SQL).toContain('FROM orgs');
    expect(DELETE_CONSTELLATIONS_SQL).toBe('DELETE FROM constellations');
    expect(INSERT_CONSTELLATIONS_SQL).toContain('INSERT INTO constellations');
    expect(INSERT_CONSTELLATIONS_SQL).toContain('id, name, org_id, galaxy_id, pos_x, pos_y, pos_z');
    expect(INSERT_CONSTELLATIONS_SQL).toContain('member_count, total_commits, central_dev_id');
  });

  it('regra inviolavel #2 — NENHUM limiar de classificacao vaza para as SQLs', () => {
    const allSql = [
      CONSTELLATION_PAGE_SQL,
      CONSTELLATION_ORGS_TOTAL_SQL,
      CONSTELLATION_ORG_LOGINS_SQL,
      CONSTELLATION_TOP_MEMBERS_SQL,
      CONSTELLATION_ORG_REPOS_SQL,
      CONSTELLATION_CENTRAL_COMMITS_SQL,
      DELETE_CONSTELLATIONS_SQL,
      INSERT_CONSTELLATIONS_SQL,
      INSERT_RUN_RUNNING_SQL,
      INSERT_RUN_DONE_SQL,
    ].join('\n');
    // topN (2000), chunk (500) e pageSize (50000) nunca aparecem literalmente.
    expect(allSql.includes('2000')).toBe(false);
    expect(allSql.includes('500')).toBe(false);
    expect(allSql.includes('50000')).toBe(false);
  });

  it('registro em pipeline_runs: running no inicio, done com rows=constelacoes no fim', () => {
    expect(INSERT_RUN_RUNNING_SQL).toContain("'running'");
    expect(INSERT_RUN_DONE_SQL).toContain("'done'");
    expect(INSERT_RUN_DONE_SQL).toContain('rows = EXCLUDED.rows');
  });
});

// ---------------------------------------------------------------------------
// Fakes — ClickHouse (commits da MV) e Postgres (por run)
// ---------------------------------------------------------------------------

/**
 * Fake do ClickHouse com o MESMO filtro do CONSTELLATION_CENTRAL_COMMITS_SQL
 * (IN batch): so devolve linhas cujo repo_id esta no batch.
 */
class FakeClickHouse {
  /** repo_id -> (actor_id -> commits). Ausente = MV sem linha (0 commits). */
  commits: Map<number, Map<number, number>> = new Map();
  commitsCalls: number[][] = [];
  closed = 0;

  async query(request: {
    query: string;
    query_params?: Record<string, unknown>;
  }): Promise<{ json<T>(): Promise<T> }> {
    if (request.query.includes('mv_dev_language_monthly')) {
      const ids = request.query_params?.['ids'] as number[];
      this.commitsCalls.push(ids);
      const rows: Array<{ actor_id: string; repo_id: string; commits: string }> = [];
      for (const repoId of ids) {
        const byActor = this.commits.get(repoId);
        if (byActor === undefined) {
          continue;
        }
        for (const [actorId, commits] of byActor) {
          rows.push({ actor_id: String(actorId), repo_id: String(repoId), commits: String(commits) });
        }
      }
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

interface MembershipRow {
  orgId: number;
  devId: number;
  commitsTotal: number;
}

interface FakeMember {
  devId: number;
  galaxyId: string | null;
  posX: number | null;
  posY: number | null;
  posZ: number | null;
}

/**
 * Fake do Postgres: varredura de org_members com keyset composto, totais de
 * orgs, logins, membros+posicoes, repos das orgs, substituicao atomica
 * (BEGIN/DELETE/INSERT/COMMIT/ROLLBACK) e registros de pipeline_runs.
 */
class FakePgClient {
  /** Memberships em ordem de (org_id, dev_id) — a fonte do pass 1. */
  memberships: MembershipRow[] = [];
  /** org_id -> login (ausente = corrupcao quando a org esta no ranking). */
  logins: Map<number, string> = new Map();
  /** org_id -> membros do pass 2 (ausente = derivado dos memberships, sem posicao). */
  membersByOrg: Map<number, FakeMember[]> = new Map();
  /** owner_dev_id (org_id) -> repos. */
  reposByOwner: Map<number, number[]> = new Map();
  /** Total de orgs para CONSTELLATION_ORGS_TOTAL_SQL. */
  totalOrgs = 0;
  released = 0;

  queries: string[] = [];
  pageCalls: Array<[number, number, number]> = [];
  insertedRunStatus: string[] = [];
  insertedConstellations: Array<Array<Record<string, unknown>>> = [];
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
    if (trimmed === 'DELETE FROM constellations') {
      return { rows: [], rowCount: 0 };
    }
    if (trimmed.startsWith('INSERT INTO pipeline_runs')) {
      this.insertedRunStatus.push(trimmed.includes("'done'") ? 'done' : 'running');
      return { rows: [], rowCount: 0 };
    }
    if (trimmed.startsWith('SELECT count(*) AS total FROM orgs')) {
      return { rows: [{ total: String(this.totalOrgs) }], rowCount: 1 };
    }
    if (trimmed.startsWith('SELECT m.org_id, m.dev_id, d.commits_total FROM org_members')) {
      const [cursorOrg, cursorDev, pageSize] = params as [number, number, number];
      this.pageCalls.push([cursorOrg, cursorDev, pageSize]);
      const page = this.memberships
        .filter((m) => m.orgId > cursorOrg || (m.orgId === cursorOrg && m.devId > cursorDev))
        .slice(0, pageSize);
      return {
        rows: page.map((m) => ({
          org_id: String(m.orgId),
          dev_id: String(m.devId),
          commits_total: String(m.commitsTotal),
        })),
        rowCount: page.length,
      };
    }
    if (trimmed.startsWith('SELECT org_id, login FROM orgs')) {
      const rows = [];
      for (const id of (params?.[0] as number[]) ?? []) {
        const login = this.logins.get(id);
        if (login !== undefined) {
          rows.push({ org_id: String(id), login });
        }
      }
      return { rows, rowCount: rows.length };
    }
    if (trimmed.startsWith('SELECT m.org_id, m.dev_id, d.galaxy_id, d.pos_x, d.pos_y, d.pos_z')) {
      const rows = [];
      for (const orgId of (params?.[0] as number[]) ?? []) {
        const members = this.membersByOrg.get(orgId);
        if (members !== undefined) {
          for (const member of members) {
            rows.push({
              org_id: String(orgId),
              dev_id: String(member.devId),
              galaxy_id: member.galaxyId,
              pos_x: member.posX,
              pos_y: member.posY,
              pos_z: member.posZ,
            });
          }
          continue;
        }
        // Fallback: deriva dos memberships (sem galaxia, sem posicao).
        for (const m of this.memberships.filter((m) => m.orgId === orgId)) {
          rows.push({
            org_id: String(orgId),
            dev_id: String(m.devId),
            galaxy_id: null,
            pos_x: null,
            pos_y: null,
            pos_z: null,
          });
        }
      }
      return { rows, rowCount: rows.length };
    }
    if (trimmed.startsWith('SELECT repo_id, owner_dev_id FROM repos')) {
      const rows = [];
      for (const orgId of (params?.[0] as number[]) ?? []) {
        for (const repoId of this.reposByOwner.get(orgId) ?? []) {
          rows.push({ repo_id: String(repoId), owner_dev_id: String(orgId) });
        }
      }
      return { rows, rowCount: rows.length };
    }
    if (trimmed.startsWith('INSERT INTO constellations')) {
      if (this.failInsert) {
        throw new Error('falha simulada no INSERT de constelacoes');
      }
      const inserted: Record<string, unknown>[] = [];
      const arity = 10;
      for (let i = 0; i < (params?.length ?? 0); i += arity) {
        inserted.push({
          id: params![i],
          name: params![i + 1],
          orgId: params![i + 2],
          galaxyId: params![i + 3],
          posX: params![i + 4],
          posY: params![i + 5],
          posZ: params![i + 6],
          memberCount: params![i + 7],
          totalCommits: params![i + 8],
          centralDevId: params![i + 9],
        });
      }
      this.insertedConstellations.push(inserted);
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

describe('classifyConstellations — fluxo com fakes', () => {
  it('pagina composta: org com membros espalhados por 2 paginas nao LOOPA (licao do GU-402)', async () => {
    const ch = new FakeClickHouse();
    const pg = new FakePgClient();
    // Org 10 com 3 membros + org 20 com 1; paginas de 2:
    // (10,1)(10,2) | (10,3)(20,1) — o cursor composto avanca dentro da org 10.
    pg.memberships = [
      { orgId: 10, devId: 1, commitsTotal: 5 },
      { orgId: 10, devId: 2, commitsTotal: 5 },
      { orgId: 10, devId: 3, commitsTotal: 5 },
      { orgId: 20, devId: 4, commitsTotal: 1 },
    ];
    pg.totalOrgs = 3; // org 30 existe sem membros.
    pg.logins.set(10, 'org-ten');
    pg.logins.set(20, 'org-twenty');
    pg.reposByOwner.set(10, [501, 502]);
    pg.reposByOwner.set(20, [503]);
    ch.commits.set(501, new Map([[1, 7], [2, 3]]));

    const result = await classifyConstellations({
      ...deps(ch, pg),
      pageSize: 2,
      topN: 10,
      log: () => {},
    });

    expect(result.pages).toBe(2);
    expect(result.memberships).toBe(4);
    expect(result.orgsWithMembers).toBe(2);
    expect(result.orgsWithoutMembers).toBe(1);
    expect(result.constellations).toBe(2);

    const all = pg.insertedConstellations.flat();
    const orgTen = all.find((c) => c.id === 'con_10')!;
    expect(orgTen.memberCount).toBe(3);
    expect(orgTen.totalCommits).toBe(15);
    expect(orgTen.centralDevId).toBe(1); // 7 > 3
    const orgTwenty = all.find((c) => c.id === 'con_20')!;
    expect(orgTwenty.memberCount).toBe(1);
    expect(orgTwenty.totalCommits).toBe(1);
    expect(orgTwenty.centralDevId).toBeNull(); // sem commits na MV
    // Ordem de insercao = ordem do ranking (deterministico).
    expect(all.map((c) => c.id)).toEqual(['con_10', 'con_20']);
    expect(result.withCentral).toBe(1);
    expect(result.withoutCentral).toBe(1);
  });

  it('no central multi-org: membro de 2 orgs, commits atribuidos por repos da SUA org', async () => {
    const ch = new FakeClickHouse();
    const pg = new FakePgClient();
    pg.memberships = [
      { orgId: 10, devId: 5, commitsTotal: 0 },
      { orgId: 20, devId: 5, commitsTotal: 0 },
      { orgId: 20, devId: 6, commitsTotal: 0 },
    ];
    pg.totalOrgs = 2;
    pg.logins.set(10, 'org-ten');
    pg.logins.set(20, 'org-twenty');
    pg.reposByOwner.set(10, [501]); // repo 501 e da org 10
    pg.reposByOwner.set(20, [502]); // repo 502 e da org 20
    // Membro 5: 10 commits no repo da org 10, 20 no repo da org 20.
    ch.commits.set(501, new Map([[5, 10]]));
    ch.commits.set(502, new Map([[5, 20], [6, 30]]));

    await classifyConstellations({ ...deps(ch, pg), pageSize: 10, topN: 10, log: () => {} });
    const all = pg.insertedConstellations.flat();
    // Na org 10 so conta o repo da org 10: central = 5 com 10.
    expect(all.find((c) => c.id === 'con_10')!.centralDevId).toBe(5);
    // Na org 20: 6 (30) > 5 (20): central = 6.
    expect(all.find((c) => c.id === 'con_20')!.centralDevId).toBe(6);
  });

  it('desempate do central: menor dev_id vence com a mesma soma (comparacao estrita >)', async () => {
    const ch = new FakeClickHouse();
    const pg = new FakePgClient();
    // Fixture em ordem de (org_id, dev_id) — o keyset composto assume ordem
    // ascendente (sem ordenacao, dev 9 seria contado 2x nos page calls).
    pg.memberships = [
      { orgId: 10, devId: 2, commitsTotal: 0 },
      { orgId: 10, devId: 9, commitsTotal: 0 },
    ];
    pg.totalOrgs = 1;
    pg.logins.set(10, 'org-ten');
    pg.reposByOwner.set(10, [501]);
    ch.commits.set(501, new Map([[9, 4], [2, 4]]));

    await classifyConstellations({ ...deps(ch, pg), pageSize: 10, topN: 10, log: () => {} });
    const all = pg.insertedConstellations.flat();
    expect(all.find((c) => c.id === 'con_10')!.centralDevId).toBe(2);
  });

  it('lookups batch por chunk de CONSTELLATION_DETAIL_CHUNK orgs', async () => {
    const ch = new FakeClickHouse();
    const pg = new FakePgClient();
    // 501 orgs com 1 membro e 1 repo cada — 2 chunks (500 + 1).
    for (let orgId = 1; orgId <= 501; orgId += 1) {
      pg.memberships.push({ orgId, devId: orgId * 10, commitsTotal: 1 });
      pg.logins.set(orgId, `org-${orgId}`);
      pg.reposByOwner.set(orgId, [1000 + orgId]);
      ch.commits.set(1000 + orgId, new Map([[orgId * 10, 1]]));
    }
    pg.totalOrgs = 501;

    const result = await classifyConstellations({
      ...deps(ch, pg),
      pageSize: 10_000,
      topN: 501,
      log: () => {},
    });
    expect(result.constellations).toBe(501);
    // 2 chamadas de commits (1 por chunk de 500 orgs), com os ids certos.
    expect(ch.commitsCalls).toHaveLength(2);
    expect(ch.commitsCalls[0]).toHaveLength(500);
    expect(ch.commitsCalls[1]).toHaveLength(1);
  });

  it('centroide = media dos membros posicionados; galaxia = do central', async () => {
    const ch = new FakeClickHouse();
    const pg = new FakePgClient();
    pg.memberships = [
      { orgId: 10, devId: 1, commitsTotal: 5 },
      { orgId: 10, devId: 2, commitsTotal: 5 },
      { orgId: 10, devId: 3, commitsTotal: 5 },
    ];
    pg.totalOrgs = 1;
    pg.logins.set(10, 'org-ten');
    pg.membersByOrg.set(10, [
      { devId: 1, galaxyId: 'TypeScript', posX: 10, posY: 20, posZ: 30 },
      { devId: 2, galaxyId: 'Go', posX: 30, posY: 40, posZ: 50 },
      { devId: 3, galaxyId: null, posX: null, posY: null, posZ: null },
    ]);
    pg.reposByOwner.set(10, [501]);
    ch.commits.set(501, new Map([[1, 7]]));

    const result = await classifyConstellations({ ...deps(ch, pg), pageSize: 10, topN: 10, log: () => {} });
    const all = pg.insertedConstellations.flat();
    const orgTen = all.find((c) => c.id === 'con_10')!;
    expect(orgTen.posX).toBe(20);
    expect(orgTen.posY).toBe(30);
    expect(orgTen.posZ).toBe(40);
    expect(orgTen.galaxyId).toBe('TypeScript'); // galaxia do central (1)
    expect(orgTen.centralDevId).toBe(1);
    expect(result.positioned).toBe(1);
    expect(result.unpositioned).toBe(0);
    expect(result.withGalaxy).toBe(1);
    expect(result.withoutGalaxy).toBe(0);
  });

  it('falha no INSERT reverte a transacao (ROLLBACK) e propaga o erro', async () => {
    const ch = new FakeClickHouse();
    const pg = new FakePgClient();
    pg.memberships = [{ orgId: 10, devId: 1, commitsTotal: 1 }];
    pg.totalOrgs = 1;
    pg.logins.set(10, 'org-ten');
    pg.failInsert = true;

    await expect(
      classifyConstellations({ ...deps(ch, pg), pageSize: 10, topN: 10, log: () => {} }),
    ).rejects.toThrow('falha simulada no INSERT de constelacoes');
    expect(pg.inTransaction).toBe(false); // ROLLBACK fechou a transacao.
  });

  it('registra running e done em pipeline_runs com rows = constelacoes emitidas', async () => {
    const ch = new FakeClickHouse();
    const pg = new FakePgClient();
    pg.memberships = [{ orgId: 10, devId: 1, commitsTotal: 1 }];
    pg.totalOrgs = 1;
    pg.logins.set(10, 'org-ten');

    await classifyConstellations({ ...deps(ch, pg), pageSize: 10, topN: 10, log: () => {} });
    expect(pg.insertedRunStatus).toEqual(['running', 'done']);
  });

  it('mismatch de contagem de membros entre pass 1 e pass 2 LANCA (corrupcao)', async () => {
    const ch = new FakeClickHouse();
    const pg = new FakePgClient();
    pg.memberships = [
      { orgId: 10, devId: 1, commitsTotal: 1 },
      { orgId: 10, devId: 2, commitsTotal: 1 },
    ];
    pg.totalOrgs = 1;
    pg.logins.set(10, 'org-ten');
    pg.membersByOrg.set(10, [{ devId: 1, galaxyId: null, posX: null, posY: null, posZ: null }]);

    await expect(
      classifyConstellations({ ...deps(ch, pg), pageSize: 10, topN: 10, log: () => {} }),
    ).rejects.toThrow(/mismatch e bug/);
  });

  it('orgs sem membros negativa (corrupcao) LANCA', async () => {
    const ch = new FakeClickHouse();
    const pg = new FakePgClient();
    pg.memberships = [{ orgId: 10, devId: 1, commitsTotal: 1 }];
    pg.totalOrgs = 0; // impossivel por FK: org_members referencia orgs.
    pg.logins.set(10, 'org-ten');

    await expect(
      classifyConstellations({ ...deps(ch, pg), pageSize: 10, topN: 10, log: () => {} }),
    ).rejects.toThrow(/corrupcao detectada/);
  });

  it('org do ranking sem login (corrupcao) LANCA', async () => {
    const ch = new FakeClickHouse();
    const pg = new FakePgClient();
    pg.memberships = [{ orgId: 10, devId: 1, commitsTotal: 1 }];
    pg.totalOrgs = 1;
    // logins nao preenchidos de proposito.

    await expect(
      classifyConstellations({ ...deps(ch, pg), pageSize: 10, topN: 10, log: () => {} }),
    ).rejects.toThrow(/corrupcao detectada/);
  });

  it('pageSize/topN invalidos lancam RangeError antes de qualquer query', async () => {
    const ch = new FakeClickHouse();
    const pg = new FakePgClient();
    await expect(
      classifyConstellations({ ...deps(ch, pg), pageSize: 0, topN: 10, log: () => {} }),
    ).rejects.toThrow(RangeError);
    await expect(
      classifyConstellations({ ...deps(ch, pg), pageSize: 10, topN: 0, log: () => {} }),
    ).rejects.toThrow(RangeError);
    expect(pg.queries).toHaveLength(0);
    expect(ch.commitsCalls).toHaveLength(0);
  });

  it('formata o relatorio com TODAS as contagens (regra 6)', () => {
    const report = formatConstellationReport({
      pages: 2,
      memberships: 4,
      orgsWithMembers: 2,
      orgsWithoutMembers: 1,
      topNOrgs: 2,
      cutOrgs: 0,
      withCentral: 1,
      withoutCentral: 1,
      positioned: 1,
      unpositioned: 1,
      withGalaxy: 1,
      withoutGalaxy: 1,
      constellations: 2,
      elapsedMs: 42,
    });
    expect(report).toContain('classify-constellations ok (2 paginas, 42ms)');
    expect(report).toContain('memberships varridos: 4');
    expect(report).toContain('orgs: 2 com membros, 1 sem membros (total 3)');
    expect(report).toContain('top 2 de 2 (cortadas: 0)');
    expect(report).toContain('com central: 1, sem central: 1');
    expect(report).toContain('posicionadas: 1, sem centroide: 1');
    expect(report).toContain('com galaxia: 1, sem galaxia: 1');
    expect(report).toContain('constelacoes emitidas: 2');
  });
});

// ---------------------------------------------------------------------------
// Parte 4 — CLI com deps injetaveis
// ---------------------------------------------------------------------------

describe('CLI classify-constellations', () => {
  it('parseConstellationsArgs: defaults, flags e invalidos', () => {
    expect(parseConstellationsArgs([])).toEqual({
      pageSize: CLASSIFY_CONSTELLATIONS_PAGE_SIZE,
      topN: CONSTELLATION_TOP_N_DEFAULT,
    });
    expect(parseConstellationsArgs(['--page-size', '10', '--top-n', '3'])).toEqual({
      pageSize: 10,
      topN: 3,
    });
    expect(() => parseConstellationsArgs(['--top-n', '0'])).toThrow(RangeError);
    expect(() => parseConstellationsArgs(['--page-size', 'abc'])).toThrow(RangeError);
    expect(() => parseConstellationsArgs(['--desconhecido'])).toThrow(RangeError);
  });

  it('caminho inteiro: roda, imprime o relatorio e fecha deps', async () => {
    const ch = new FakeClickHouse();
    const pg = new FakePgClient();
    pg.memberships = [{ orgId: 10, devId: 1, commitsTotal: 3 }];
    pg.totalOrgs = 1;
    pg.logins.set(10, 'org-ten');
    pg.reposByOwner.set(10, [501]);
    ch.commits.set(501, new Map([[1, 9]]));

    const logged: string[] = [];
    const outputs: string[] = [];
    let exitCode = 0;
    await runClassifyConstellations(['--page-size', '2', '--top-n', '5'], {
      clickhouse: ch as unknown as ClickHouseClient,
      pool: { connect: async () => pg as unknown as PoolClient, end: async () => {} } as unknown as Pool,
      log: (m) => logged.push(m),
      out: (m) => outputs.push(m),
      setExitCode: (code) => {
        exitCode = code;
      },
    });
    expect(outputs.join('\n')).toContain('classify-constellations ok');
    expect(outputs.join('\n')).toContain('constelacoes emitidas: 1');
    expect(exitCode).toBe(0);
    expect(ch.closed).toBe(1);
    expect(pg.released).toBe(1);
  });

  it('falha na derivacao seta exit code 1 e nao imprime relatorio', async () => {
    const logged: string[] = [];
    const outputs: string[] = [];
    let exitCode = 0;
    await runClassifyConstellations([], {
      clickhouse: { query: async () => { throw new Error('CH fora do ar'); }, close: async () => {} } as unknown as ClickHouseClient,
      pool: { connect: async () => { throw new Error('PG fora do ar'); }, end: async () => {} } as unknown as Pool,
      log: (m) => logged.push(m),
      out: (m) => outputs.push(m),
      setExitCode: (code) => {
        exitCode = code;
      },
    });
    expect(exitCode).toBe(1);
    expect(logged.some((line) => line.includes('falha ao classificar constelacoes'))).toBe(true);
    expect(outputs).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Parte 5 — integracao real Postgres + ClickHouse (skipIf probe)
// ---------------------------------------------------------------------------

async function probePostgres(): Promise<boolean> {
  const probe = new PgPool({
    ...pgConfigFromEnv(),
    connectionTimeoutMillis: 2000,
  });
  try {
    await probe.query('SELECT 1');
    return true;
  } catch {
    return false;
  } finally {
    await probe.end();
  }
}

async function probeClickHouse(): Promise<boolean> {
  const config = clickhouseConfigFromEnv();
  try {
    const response = await fetch(`${config.url}/ping`, { signal: AbortSignal.timeout(2000) });
    return response.ok;
  } catch {
    return false;
  }
}

const postgresAvailable = await probePostgres();
const clickHouseAvailable = await probeClickHouse();
const bothAvailable = postgresAvailable && clickHouseAvailable;

const REPO_ROOT = fileURLToPath(new URL('../../../../', import.meta.url));
const SCHEMA_SQL_PATH = join(REPO_ROOT, 'infra/clickhouse/schema.sql');
const MV_LANGUAGE_SQL_PATH = join(REPO_ROOT, 'infra/clickhouse/mv_dev_language_monthly.sql');

// Banco proprio para este arquivo (padrao dos testes de integracao de L1/L4).
const TEST_DATABASE = 'universe_test_constellations';
const CH_TEST_DATABASE = 'universe_test_constellations';
const TEST_TIMEOUT_MS = 60_000;

describe.skipIf(!bothAvailable)('classifyConstellations — integracao real PG + CH', () => {
  let adminPg: PgPool;
  let pool: PgPool;
  let ch: ClickHouseClient;

  beforeAll(async () => {
    // Postgres proprio; migrations do repositorio (inclui a 013).
    adminPg = new PgPool({ ...pgConfigFromEnv(), database: 'postgres', max: 1 });
    await adminPg.query(`DROP DATABASE IF EXISTS ${TEST_DATABASE} WITH (FORCE)`);
    await adminPg.query(`CREATE DATABASE ${TEST_DATABASE}`);
    pool = new PgPool({ ...pgConfigFromEnv(), database: TEST_DATABASE, max: 4 });
    await runMigrations(pool, defaultMigrationsDir(import.meta.url));

    // ClickHouse proprio; DDLs versionados lidos do repositorio (mesmo
    // padrao de totals.test.ts — a MV exige events_raw do schema.sql).
    const admin = createClient(clickhouseConfigFromEnv());
    await admin.command({ query: `DROP DATABASE IF EXISTS ${CH_TEST_DATABASE}` });
    await admin.command({ query: `CREATE DATABASE ${CH_TEST_DATABASE}` });
    await admin.close();
    ch = createClient({ ...clickhouseConfigFromEnv(), database: CH_TEST_DATABASE });
    await ch.command({ query: await readFile(SCHEMA_SQL_PATH, 'utf8') });
    await ch.command({ query: await readFile(MV_LANGUAGE_SQL_PATH, 'utf8') });

    // Seed: org grande com 3 membros em galaxias diferentes (um sem posicao)
    // + org pequena com 1 membro; repos das orgs; commits na MV direto.
    await pool.query(
      `INSERT INTO devs (dev_id, login, commits_total, commits_12m, repos_count, stars_received, galaxy_id, pos_x, pos_y, pos_z)
       VALUES (1001, 'alice', 100, 10, 0, 0, 'TypeScript', 10, 20, 30),
              (1002, 'bob', 50, 5, 0, 0, 'Go', 30, 40, 50),
              (1003, 'carol', 30, 3, 0, 0, 'Rust', NULL, NULL, NULL),
              (1004, 'dave', 10, 1, 0, 0, 'Rust', 1, 1, 1),
              (2001, 'org-big', 0, 0, 0, 0, NULL, NULL, NULL, NULL),
              (2002, 'org-small', 0, 0, 0, 0, NULL, NULL, NULL, NULL)`,
    );
    await pool.query(
      `INSERT INTO orgs (org_id, login, name, central_dev_id)
       VALUES (2001, 'org-big', 'Big Org', NULL),
              (2002, 'org-small', 'Small Org', NULL)`,
    );
    await pool.query(
      `INSERT INTO org_members (org_id, dev_id)
       VALUES (2001, 1001), (2001, 1002), (2001, 1003), (2002, 1004)`,
    );
    await pool.query(
      `INSERT INTO repos (repo_id, name, owner_dev_id, language, stars, forks, orbit_radius, orbit_speed, orbit_eccentricity)
       VALUES (5001, 'org-big/engine', 2001, 'TypeScript', 10, 2, 10, 1, 0.1),
              (5002, 'org-big/cli', 2001, 'Go', 5, 1, 12, 1, 0.2),
              (5003, 'org-small/tool', 2002, 'Rust', 3, 0, 15, 1, 0.3)`,
    );
    // INSERT direto na MV: alice domina os repos da org-big (7+3=10); dave
    // commita num repo de OUTRA org (nao conta para a org-small); org-small
    // sem nenhum commit -> central NULL honesto.
    await ch.insert({
      table: 'mv_dev_language_monthly',
      values: [
        { actor_id: 1001, repo_id: 5001, month: 202601, commits: 7 },
        { actor_id: 1001, repo_id: 5002, month: 202601, commits: 3 },
        { actor_id: 1002, repo_id: 5001, month: 202601, commits: 4 },
        { actor_id: 1004, repo_id: 5001, month: 202601, commits: 5 },
      ],
      format: 'JSONEachRow',
    });
  }, TEST_TIMEOUT_MS);

  afterAll(async () => {
    if (ch) {
      await ch.close();
    }
    if (pool) {
      await pool.end();
    }
    if (adminPg) {
      await adminPg.query(`DROP DATABASE IF EXISTS ${TEST_DATABASE} WITH (FORCE)`);
      await adminPg.end();
    }
    const admin = createClient(clickhouseConfigFromEnv());
    await admin.command({ query: `DROP DATABASE IF EXISTS ${CH_TEST_DATABASE}` });
    await admin.close();
  }, TEST_TIMEOUT_MS);

  it(
    'aceite #7 — org sintetica produz centro e no central corretos; idempotente',
    async () => {
      const first = await classifyConstellations({ clickhouse: ch, pool, topN: 10, log: () => {} });
      expect(first).toMatchObject({
        pages: 1,
        memberships: 4,
        orgsWithMembers: 2,
        orgsWithoutMembers: 0,
        topNOrgs: 2,
        cutOrgs: 0,
        withCentral: 1, // org-big (alice)
        withoutCentral: 1, // org-small (nenhum commit nos repos dela)
        positioned: 2,
        unpositioned: 0,
        withGalaxy: 1,
        withoutGalaxy: 1,
        constellations: 2,
      });

      const readConstellations = async () =>
        pool.query(
          `SELECT id, name, org_id, galaxy_id, pos_x, pos_y, pos_z,
                  member_count::text, total_commits::text, central_dev_id
           FROM constellations ORDER BY org_id`,
        );

      const rows = await readConstellations();
      expect(rows.rows).toEqual([
        {
          id: 'con_2001',
          name: 'org-big',
          org_id: '2001',
          galaxy_id: 'TypeScript', // galaxia do central (alice)
          pos_x: 20, // media de alice (10,20,30) e bob (30,40,50)
          pos_y: 30,
          pos_z: 40, // carol sem posicao nao contribui
          member_count: '3',
          total_commits: '180', // 100 + 50 + 30
          central_dev_id: '1001', // alice: 10 commits nos repos da org-big
        },
        {
          id: 'con_2002',
          name: 'org-small',
          org_id: '2002',
          galaxy_id: null,
          pos_x: 1,
          pos_y: 1,
          pos_z: 1,
          member_count: '1',
          total_commits: '10',
          central_dev_id: null, // nenhum commit nos repos da org-small
        },
      ]);

      // Idempotencia: segundo run produz o mesmo resultado e o mesmo conteudo.
      const second = await classifyConstellations({ clickhouse: ch, pool, topN: 10, log: () => {} });
      expect({ ...second, elapsedMs: 0 }).toEqual({ ...first, elapsedMs: 0 });
      const rowsAgain = await readConstellations();
      expect(rowsAgain.rows).toEqual(rows.rows);

      // pipeline_runs: done com rows = constelacoes emitidas (upsert no par).
      const runs = await pool.query(
        `SELECT stage, target, status, rows::text FROM pipeline_runs
         WHERE stage = 'classify-constellations'`,
      );
      expect(runs.rows).toHaveLength(1);
      expect(runs.rows[0]).toMatchObject({
        stage: 'classify-constellations',
        target: 'constellations',
        status: 'done',
        rows: '2',
      });
    },
    TEST_TIMEOUT_MS,
  );
});
