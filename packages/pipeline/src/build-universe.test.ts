// Testes do build-universe (GU-605): orquestracao de L3..L6 de ponta a ponta.
//
// Padrao dos fakes do coverage.test.ts: FakePool roteia por substring do SQL e
// o FakeClickHouse devolve vazio exceto onde o teste configura. As queries
// NAO roteadas lancam — divergencia de contrato aparece como teste falho, nao
// como falso verde.
//
// Cobertura planejada (aceites):
//   * parse dos argumentos (defaults, --dry-run, --threshold, invalidos);
//   * normalizeUniverseDevRow (fronteiras: u32, tuplas do schema, NaN, NULLs);
//   * lock em uso -> exit 0 e NENHUMA etapa executada;
//   * gate de cobertura: sem medicao e abaixo do threshold abortam ANTES de
//     classificar; acima passa e persiste o historico;
//   * reconcile divergente aborta (limiar 0,1%);
//   * full-flow dry-run: 12 etapas na ordem, contagens por etapa, tiles
//     decodificados byte-a-byte, sem lock e sem publish;
//   * falha no meio (classify-stars) -> UPDATE_RUN_ERROR + exit 1 + relatorio
//     PARCIAL impresso (regra 6 — nada de corte silencioso);
//   * galaxy_id NULL na fatia -> aborta na etapa octree com erro claro;
//   * modo real: publish roda (PublishDataUnavailableError sem cobertura
//     medida) e o lock e adquirido/liberado na sessao dedicada.

import { describe, expect, it } from 'vitest';
import type { Pool } from 'pg';
import type { ClickHouseClient } from '@clickhouse/client';
import { decodeTile } from '@gu/schema';
import { buildOctree, type OctreeNode } from './tile/octree.js';
import { emptyDistribution } from './classify/stars.js';
import { emptyGalaxyDistribution } from './classify/galaxy.js';
import { emptyBlackHoleDistribution } from './classify/black-holes.js';
import {
  BUILD_UNIVERSE_STAGE,
  BUILD_UNIVERSE_TARGETS,
  encodeUniverseTiles,
  formatBuildUniverseReport,
  normalizeUniverseDevRow,
  parseBuildUniverseArgs,
  runBuildUniverse,
  type BuildUniverseReport,
  type UniverseDevRecord,
  type UniverseDevRowRaw,
} from './build-universe.js';

// ---------------------------------------------------------------------------
// Fakes
// ---------------------------------------------------------------------------

interface FakePoolOptions {
  /** pg_try_advisory_lock -> locked (default true). */
  lockHeld?: boolean;
  /** repos resolvidos do coverage (repo_languages ORDER BY repo_id). */
  resolved?: Array<{ repo_id: string; language: string }>;
  /** checkpoints de ingestao 'done' (pipeline_runs stage=ingest). */
  ingestCheckpoints?: Array<{
    pushes_total: string;
    pushes_without_count: string;
    min_target: string;
    max_target: string;
  }> | null;
  /** ultima medicao do coverage (language_coverage_history). */
  latestCoverage?: Array<{ coverage_pct: number | null }> | null;
  /** linhas de UNIVERSE_DEVS_SQL (fatia para o octree). */
  universeDevs?: UniverseDevRowRaw[];
  /** ids das galaxias na ordem do manifest (GALAXIES_SQL). */
  galaxies?: string[];
  /** contagem dos excluidos (EXCLUDED_COUNTS_SQL). */
  excluded?: { not_in_universe: string; unpositioned: string };
  /** count(*) AS n ... AND galaxy_id IS NULL (UNIVERSE_DEVS_NULL_GALAXY_COUNT). */
  nullGalaxyCount?: string;
  /** contagem PG de devs (reconcile). */
  pgDevsCount?: string;
  /** primeira query que contem `sql` lanca `error`. */
  fail?: { sql: string; error: Error };
}

interface FakeCall {
  sql: string;
  params: unknown[];
}

interface PipelineRunRow {
  stage: string;
  target: string;
  status: string;
  rows: number;
  error: string | null;
}

class FakePool {
  calls: FakeCall[] = [];
  pipelineRuns: PipelineRunRow[] = [];
  releasedClients = 0;
  ended = false;
  opts: FakePoolOptions;

  constructor(opts: FakePoolOptions = {}) {
    this.opts = opts;
  }

  /** Roteia por substring — query nao roteada e erro de contrato (falso verde). */
  async query(
    sql: string,
    params: unknown[] = [],
  ): Promise<{ rows: unknown[]; rowCount: number }> {
    this.calls.push({ sql, params });
    if (this.opts.fail !== undefined && sql.includes(this.opts.fail.sql)) {
      throw this.opts.fail.error;
    }

        // Transacoes dos classificadores (BEGIN/ROLLBACK/COMMIT — substituicao
    // atomica, ex. opt-out e nebulas). Nao rotear quebraria o fluxo inteiro.
    if (sql.startsWith('BEGIN') || sql.startsWith('ROLLBACK') || sql.startsWith('COMMIT')) {
      return { rows: [], rowCount: 0 };
    }

    // Checkpoints do build (stage 'build-universe') e dos modulos — mesmos
    // SQLs. `includes` (nao startsWith): os template literals abrem com
    // newline (`\nINSERT INTO pipeline_runs ...`).
    if (sql.includes('INSERT INTO pipeline_runs (stage, target, status, rows, started_at, finished_at, error)')) {
      this.pipelineRuns.push({
        stage: params[0] as string,
        target: params[1] as string,
        status: 'done',
        rows: params[2] as number,
        error: null,
      });
      return { rows: [], rowCount: 1 };
    }
    if (sql.includes('INSERT INTO pipeline_runs (stage, target, status, rows, started_at)')) {
      this.pipelineRuns.push({
        stage: params[0] as string,
        target: params[1] as string,
        status: 'running',
        rows: 0,
        error: null,
      });
      return { rows: [], rowCount: 1 };
    }
    if (sql.includes('UPDATE pipeline_runs')) {
      this.pipelineRuns.push({
        stage: params[0] as string,
        target: params[1] as string,
        status: 'error',
        rows: 0,
        error: params[2] as string,
      });
      return { rows: [], rowCount: 1 };
    }

    // Lock dedicado (aceite #5).
    if (sql.includes('pg_try_advisory_lock')) {
      return { rows: [{ locked: this.opts.lockHeld ?? true }], rowCount: 1 };
    }
    if (sql.includes('pg_advisory_unlock')) {
      return { rows: [{ unlocked: true }], rowCount: 1 };
    }

    // coverage (GU-205): checkpoints de ingestao + historico + repos resolvidos.
    if (sql.includes('MIN(target) AS min_target')) {
      const rows = this.opts.ingestCheckpoints ?? [];
      return { rows, rowCount: rows.length };
    }
    if (sql.includes('SELECT repo_id, language FROM repo_languages WHERE language IS NOT NULL ORDER BY repo_id')) {
      const rows = this.opts.resolved ?? [];
      return { rows, rowCount: rows.length };
    }
    if (sql.includes('INSERT INTO language_coverage_history')) {
      return { rows: [], rowCount: 1 };
    }
    if (sql.includes('SELECT coverage_pct FROM language_coverage_history ORDER BY id DESC LIMIT 1')) {
      const rows = this.opts.latestCoverage ?? [];
      return { rows, rowCount: rows.length };
    }

    // reconcile (GU-305).
    if (sql.includes('INSERT INTO reconcile_runs')) {
      return { rows: [{ run_id: '1' }], rowCount: 1 };
    }
    if (sql.includes('SELECT count(*)::text AS n FROM devs')) {
      return { rows: [{ n: this.opts.pgDevsCount ?? '0' }], rowCount: 1 };
    }
    if (sql.includes('FROM sync_cursors')) {
      return { rows: [], rowCount: 0 };
    }
    if (sql.includes('SELECT status FROM pipeline_runs')) {
      return { rows: [], rowCount: 0 };
    }
    if (sql.includes('FROM devs WHERE dev_id = ANY')) {
      return { rows: [], rowCount: 0 };
    }

    // classify-stars (pagina vazia -> 0 devs).
    if (sql.includes('ORDER BY devs.dev_id')) {
      return { rows: [], rowCount: 0 };
    }
    if (sql.includes('SET color_class = u.color_class')) {
      return { rows: [], rowCount: 0 };
    }

    // classify-galaxies (pagina vazia; sweep sem linhas).
    if (sql.includes('CREATE TEMP TABLE')) {
      return { rows: [], rowCount: 0 };
    }
    if (sql.includes('DROP TABLE IF EXISTS')) {
      return { rows: [], rowCount: 0 };
    }
    if (sql.includes('INSERT INTO processed_devs')) {
      return { rows: [], rowCount: 0 };
    }
    if (sql.includes('SET galaxy_id = \'unknown\'')) {
      return { rows: [], rowCount: 0 };
    }
    if (sql.includes('FROM repo_languages WHERE language IS NOT NULL ORDER BY language')) {
      return { rows: [], rowCount: 0 };
    }

    // apply-opt-out (lista vazia -> nada a excluir).
    if (sql.includes('SELECT login FROM opt_outs ORDER BY login')) {
      return { rows: [], rowCount: 0 };
    }
    if (sql.includes('lower(login) = ANY($1::text[])')) {
      return { rows: [], rowCount: 0 };
    }
    if (sql.includes('DELETE FROM repos WHERE owner_dev_id = ANY')) {
      return { rows: [], rowCount: 0 };
    }
    if (sql.includes('DELETE FROM org_members')) {
      return { rows: [], rowCount: 0 };
    }
    if (sql.includes('DELETE FROM orgs WHERE org_id')) {
      return { rows: [], rowCount: 0 };
    }
    if (sql.includes('DELETE FROM devs WHERE dev_id = ANY')) {
      return { rows: [], rowCount: 0 };
    }
    if (sql.includes('UPDATE orgs SET central_dev_id')) {
      return { rows: [], rowCount: 0 };
    }

    // classify-nebulas (repos com topics vazio; totais vazio).
    if (sql.includes('cardinality(topics) > 0')) {
      return { rows: [], rowCount: 0 };
    }
    if (sql.includes('FROM repo_languages WHERE language IS NOT NULL GROUP BY language')) {
      return { rows: [], rowCount: 0 };
    }
    if (sql.includes('DELETE FROM nebulas')) {
      return { rows: [], rowCount: 0 };
    }
    if (sql.includes('INSERT INTO nebulas (id, name, tags')) {
      return { rows: [], rowCount: 0 };
    }

    // classify-constellations (org_members vazio; total de orgs 0).
    if (sql.includes('FROM org_members m JOIN devs d')) {
      return { rows: [], rowCount: 0 };
    }
    if (sql.includes('count(*) AS total FROM orgs')) {
      return { rows: [{ total: '0' }], rowCount: 1 };
    }
    if (sql.includes('SELECT org_id, login FROM orgs WHERE org_id = ANY')) {
      return { rows: [], rowCount: 0 };
    }
    if (sql.includes('DELETE FROM constellations')) {
      return { rows: [], rowCount: 0 };
    }
    if (sql.includes('INSERT INTO constellations (id, name, org_id')) {
      return { rows: [], rowCount: 0 };
    }

    // spatialize-galaxies (nenhum grupo de devs).
    if (sql.includes('count(*) AS dev_count')) {
      return { rows: [], rowCount: 0 };
    }
    if (sql.includes('DELETE FROM galaxies')) {
      return { rows: [], rowCount: 0 };
    }
    if (sql.includes('INSERT INTO galaxies (id, name')) {
      return { rows: [], rowCount: 0 };
    }

    // spatialize-stars (paralelo): galaxias posicionadas e contagens.
    if (sql.includes('SELECT id, pos_x, pos_y, pos_z, radius FROM galaxies ORDER BY id')) {
      return { rows: [], rowCount: 0 };
    }
    if (sql.includes('count(*) AS total FROM devs WHERE galaxy_id IS NOT NULL')) {
      return { rows: [], rowCount: 0 };
    }
    if (sql.includes('count(*) AS total FROM devs WHERE galaxy_id IS NULL')) {
      return { rows: [{ total: '0' }], rowCount: 1 };
    }
    if (sql.includes('count(*) AS total FROM devs')) {
      return { rows: [{ total: '3' }], rowCount: 1 };
    }
    if (sql.includes('UPDATE devs SET pos_x')) {
      return { rows: [], rowCount: 0 };
    }

    // octree (GU-601): exclusoes contadas, galaxias do manifest, fatia.
    if (sql.includes('count(*) FILTER')) {
      const row = this.opts.excluded ?? { not_in_universe: '2', unpositioned: '1' };
      return { rows: [row], rowCount: 1 };
    }
    if (sql.includes('count(*) AS n') && sql.includes('galaxy_id IS NULL')) {
      return { rows: [{ n: this.opts.nullGalaxyCount ?? '0' }], rowCount: 1 };
    }
    if (sql.includes('FROM galaxies ORDER BY id COLLATE "C"')) {
      const rows = (this.opts.galaxies ?? ['JavaScript']).map((id) => ({ id }));
      return { rows, rowCount: rows.length };
    }
    if (sql.includes('galaxy_id, color_class')) {
      const rows = this.opts.universeDevs ?? [];
      return { rows, rowCount: rows.length };
    }

    // publish (GU-604) — contagens do manifest.
    if (sql.includes('FROM nebulas ORDER BY id COLLATE "C"')) {
      return { rows: [], rowCount: 0 };
    }
    if (sql.includes('FROM constellations ORDER BY id COLLATE "C"')) {
      return { rows: [], rowCount: 0 };
    }
    if (sql.includes('SELECT count(*) AS total FROM repos')) {
      return { rows: [{ total: '4' }], rowCount: 1 };
    }
    if (sql.includes('SELECT count(*) AS total FROM nebulas')) {
      return { rows: [{ total: '0' }], rowCount: 1 };
    }

    throw new Error(`SQL inesperado no FakePool: ${sql.slice(0, 120)}...`);
  }

  async connect(): Promise<{ query: typeof FakePool.prototype.query; release: () => void }> {
    return {
      query: (sql: string, params: unknown[] = []) => this.query(sql, params),
      release: () => {
        this.releasedClients += 1;
      },
    };
  }

  async end(): Promise<void> {
    this.ended = true;
  }
}

class FakeClickHouse {
  calls: Array<{ query: string; params: Record<string, unknown> }> = [];
  totals: { commits_total: string; pushes_total: string };
  repoSums: Map<number, { commits: number; pushes: number }>;
  chDevsCount: string;
  closed = false;

  constructor(opts: {
    totals?: { commits_total: string; pushes_total: string };
    repoSums?: Map<number, { commits: number; pushes: number }>;
    chDevsCount?: string;
  } = {}) {
    this.totals = opts.totals ?? { commits_total: '1000', pushes_total: '1000' };
    this.repoSums = opts.repoSums ?? new Map([[1, { commits: 1000, pushes: 1000 }]]);
    this.chDevsCount = opts.chDevsCount ?? '0';
  }

  async query(opts: {
    query: string;
    query_params?: Record<string, unknown>;
  }): Promise<{ json: <T>() => Promise<T[]> }> {
    this.calls.push({ query: opts.query, params: opts.query_params ?? {} });
    let rows: unknown[];
    if (opts.query.includes('sum(commits) AS commits_total')) {
      rows = [this.totals];
    } else if (
      opts.query.includes('sum(commits) AS commits') &&
      opts.query.includes('GROUP BY repo_id')
    ) {
      const ids = (opts.query_params?.['ids'] ?? []) as number[];
      rows = [];
      for (const id of ids) {
        const sum = this.repoSums.get(Number(id));
        if (sum !== undefined) {
          rows.push({ repo_id: String(id), commits: String(sum.commits), pushes: String(sum.pushes) });
        }
      }
    } else if (opts.query.includes('count() AS n FROM mv_dev_totals')) {
      rows = [{ n: this.chDevsCount }];
    } else if (opts.query.includes('count() AS events')) {
      rows = [{ events: '0', anchor: null }];
    } else if (
      opts.query.includes('cityHash64') ||
      opts.query.includes('argMaxMerge') ||
      opts.query.includes('mv_dev_language_monthly') ||
      opts.query.includes('mv_repo_commits_monthly') ||
      opts.query.includes('FROM events_raw')
    ) {
      rows = [];
    } else {
      throw new Error(`query inesperada no FakeClickHouse: ${opts.query.slice(0, 120)}...`);
    }
    return { json: async <T>() => rows as T[] };
  }

  close(): void {
    this.closed = true;
  }
}

interface RunResult {
  exitCode: number | undefined;
  outLines: string[];
  errLines: string[];
  pool: FakePool;
  clickhouse: FakeClickHouse;
}

/** Executa o run com fakes e captura saida/exit. `s3` fake injetado para o
 *  runBuildUniverse nunca ler env (o publish so instancia o client S3 apos o
 *  buildManifest — credencial real nunca e tocada em teste). */
async function runBuild(
  argv: readonly string[],
  pool: FakePool,
  clickhouse: FakeClickHouse = new FakeClickHouse(),
): Promise<RunResult> {
  const outLines: string[] = [];
  const errLines: string[] = [];
  let exitCode: number | undefined;
  await runBuildUniverse(argv, {
    clickhouse: clickhouse as unknown as ClickHouseClient,
    pool: pool as unknown as Pool,
    log: () => {},
    out: (message) => outLines.push(message),
    err: (message) => errLines.push(message),
    setExitCode: (code) => {
      exitCode = code;
    },
    s3: {
      bucket: 'gu-test',
      endpoint: 'http://localhost:9000',
      accessKeyId: 'test',
      secretAccessKey: 'test',
      region: 'us-east-1',
      forcePathStyle: true,
    },
    spatializeWorkers: 1,
  });
  return { exitCode, outLines, errLines, pool, clickhouse };
}

function buildRunsOf(pool: FakePool): PipelineRunRow[] {
  return pool.pipelineRuns.filter((run) => run.stage === BUILD_UNIVERSE_STAGE);
}

/** Relatorio parcial/final impresso (regra 6 — sempre, inclusive em falha). */
function reportOf(result: RunResult): string {
  return result.outLines.join('\n');
}

// ---------------------------------------------------------------------------
// parseBuildUniverseArgs
// ---------------------------------------------------------------------------

describe('parseBuildUniverseArgs — GU-605', () => {
  it('defaults: sem dry-run, threshold 85 (DEFAULT_COVERAGE_THRESHOLD_PCT)', () => {
    expect(parseBuildUniverseArgs([])).toEqual({ dryRun: false, thresholdPct: 85 });
  });

  it('--dry-run liga o modo sem efeitos colaterais', () => {
    expect(parseBuildUniverseArgs(['--dry-run'])).toEqual({ dryRun: true, thresholdPct: 85 });
  });

  it('--threshold define o gate de cobertura (0 e 100 inclusos)', () => {
    expect(parseBuildUniverseArgs(['--threshold', '90'])).toEqual({ dryRun: false, thresholdPct: 90 });
    expect(parseBuildUniverseArgs(['--dry-run', '--threshold', '0'])).toEqual({ dryRun: true, thresholdPct: 0 });
    expect(parseBuildUniverseArgs(['--threshold', '100'])).toEqual({ dryRun: false, thresholdPct: 100 });
  });

  it('valores invalidos de --threshold lancam RangeError', () => {
    expect(() => parseBuildUniverseArgs(['--threshold'])).toThrow(RangeError);
    expect(() => parseBuildUniverseArgs(['--threshold', 'abc'])).toThrow(RangeError);
    expect(() => parseBuildUniverseArgs(['--threshold', '-1'])).toThrow(RangeError);
    expect(() => parseBuildUniverseArgs(['--threshold', '101'])).toThrow(RangeError);
    expect(() => parseBuildUniverseArgs(['--threshold', 'NaN'])).toThrow(RangeError);
  });

  it('argumento desconhecido lanca RangeError (nunca engole flag)', () => {
    expect(() => parseBuildUniverseArgs(['--bogus'])).toThrow(RangeError);
  });
});

// ---------------------------------------------------------------------------
// normalizeUniverseDevRow
// ---------------------------------------------------------------------------

const GALAXY_MAP = new Map<string, number>([['JavaScript', 0]]);

function validRow(overrides: Partial<UniverseDevRowRaw> = {}): UniverseDevRowRaw {
  return {
    dev_id: '42',
    galaxy_id: 'JavaScript',
    color_class: 'dwarf_blue',
    brightness_class: 'V',
    pos_x: 1.5,
    pos_y: -2,
    pos_z: 3,
    commits_total: '1000',
    commits_12m: '120',
    stars_received: '3400',
    is_black_hole: false,
    ...overrides,
  };
}

describe('normalizeUniverseDevRow — GU-605', () => {
  it('linha valida vira record com indices ja resolvidos', () => {
    const record = normalizeUniverseDevRow(validRow(), GALAXY_MAP);
    expect(record).toEqual({
      devId: 42,
      position: [1.5, -2, 3],
      metricMass: 1000,
      galaxyIndex: 0,
      colorClass: 'dwarf_blue',
      brightnessClass: 'V',
      metricRecent: 120,
      metricImpact: 3400,
    } satisfies UniverseDevRecord);
  });

  it('dev_id fora de u32 (0 e > 4294967295) aborta com o valor', () => {
    expect(() => normalizeUniverseDevRow(validRow({ dev_id: '0' }), GALAXY_MAP)).toThrow(/u32/);
    expect(() => normalizeUniverseDevRow(validRow({ dev_id: '4294967296' }), GALAXY_MAP)).toThrow(/u32/);
    expect(() => normalizeUniverseDevRow(validRow({ dev_id: '1.5' }), GALAXY_MAP)).toThrow(/u32/);
  });

  it('galaxy_id fora da tabela aborta — nunca indice inventado', () => {
    expect(() => normalizeUniverseDevRow(validRow({ galaxy_id: 'Ruby' }), GALAXY_MAP)).toThrow(
      /fora da tabela/,
    );
  });

  it('color_class/brightness_class fora da tupla do schema abortam', () => {
    expect(() => normalizeUniverseDevRow(validRow({ color_class: 'pink' }), GALAXY_MAP)).toThrow(
      /fora da tupla/,
    );
    expect(() => normalizeUniverseDevRow(validRow({ color_class: null }), GALAXY_MAP)).toThrow(
      /fora da tupla/,
    );
    expect(() => normalizeUniverseDevRow(validRow({ brightness_class: 'IX' }), GALAXY_MAP)).toThrow(
      /fora da tupla/,
    );
    expect(() => normalizeUniverseDevRow(validRow({ brightness_class: null }), GALAXY_MAP)).toThrow(
      /fora da tupla/,
    );
  });

  it('posicao NULL ou nao finita aborta — nunca posicao fabricada', () => {
    expect(() => normalizeUniverseDevRow(validRow({ pos_x: null }), GALAXY_MAP)).toThrow(/NULL/);
    expect(() => normalizeUniverseDevRow(validRow({ pos_y: Number.NaN }), GALAXY_MAP)).toThrow(
      /nao finita/,
    );
    expect(() => normalizeUniverseDevRow(validRow({ pos_z: Number.POSITIVE_INFINITY }), GALAXY_MAP)).toThrow(
      /nao finita/,
    );
  });

  it('is_black_hole null aborta (booleano estrito)', () => {
    expect(() => normalizeUniverseDevRow(validRow({ is_black_hole: null }), GALAXY_MAP)).toThrow(
      /is_black_hole/,
    );
  });

  it('metrica negativa ou nao inteira aborta — nunca metrica inventada', () => {
    expect(() => normalizeUniverseDevRow(validRow({ commits_total: '-5' }), GALAXY_MAP)).toThrow(
      /corrompido/,
    );
    expect(() => normalizeUniverseDevRow(validRow({ commits_12m: '1.5' }), GALAXY_MAP)).toThrow(
      /corrompido/,
    );
  });
});

// ---------------------------------------------------------------------------
// encodeUniverseTiles — round-trip do codec no tile do build
// ---------------------------------------------------------------------------

function recordOf(devId: number, pos: [number, number, number], commits: number): UniverseDevRecord {
  return {
    devId,
    position: pos,
    metricMass: commits,
    galaxyIndex: 0,
    colorClass: 'dwarf_blue',
    brightnessClass: 'V',
    metricRecent: Math.floor(commits / 10),
    metricImpact: commits * 2,
  };
}

describe('encodeUniverseTiles — GU-605', () => {
  it('3 estrelas: 1 tile raiz, round-trip byte a byte com o codec compartilhado', () => {
    const records = [
      recordOf(1, [1, 2, 3], 100),
      recordOf(2, [-1, 0, 2], 200),
      recordOf(3, [0, 0, 0], 500),
    ];
    const octree = buildOctree(records, { tileCapacity: 8192, maxDepth: 9 });
    const tiles = [...encodeUniverseTiles(octree, records)()];

    expect(tiles).toHaveLength(1);
    expect(tiles[0]).toMatchObject({ depth: 0, x: 0, y: 0, z: 0 });

    const decoded = decodeTile(tiles[0]!.buffer as ArrayBuffer);
    expect(decoded.header.starCount).toBe(3);
    expect(decoded.header.depth).toBe(0);
    expect(decoded.header.bboxMin).toEqual([-1, 0, 0]);
    expect(decoded.header.bboxMax).toEqual([1, 2, 3]);
    expect([...decoded.devId].sort()).toEqual([1, 2, 3]);
    expect([...decoded.galaxyId].every((index) => index === 0)).toBe(true);
    // starRadius vem de classification.ts (regra inviolavel #2) — nunca recalculado.
    expect(decoded.metricMass[0]).toBe(100);
    expect(decoded.radius[0]).toBeCloseTo(Math.sqrt(100), 5);
    expect(decoded.metricImpact[0]).toBe(200);
  });

  it('e re-iteravel (factory): duas passadas produzem os mesmos bytes', () => {
    const records = [recordOf(7, [0, 0, 0], 1)];
    const octree = buildOctree(records, { tileCapacity: 8192, maxDepth: 9 });
    const makeTiles = encodeUniverseTiles(octree, records);
    const first = [...makeTiles()];
    const second = [...makeTiles()];
    expect(second).toHaveLength(first.length);
    expect(second[0]!.buffer).toEqual(first[0]!.buffer);
  });
});

// ---------------------------------------------------------------------------
// runBuildUniverse — fluxos
// ---------------------------------------------------------------------------

const FULL_FLOW_DEV_ROWS: UniverseDevRowRaw[] = [
  {
    dev_id: '1',
    galaxy_id: 'JavaScript',
    color_class: 'dwarf_blue',
    brightness_class: 'V',
    pos_x: 1,
    pos_y: 2,
    pos_z: 3,
    commits_total: '100',
    commits_12m: '10',
    stars_received: '50',
    is_black_hole: false,
  },
  {
    dev_id: '2',
    galaxy_id: 'JavaScript',
    color_class: 'dwarf_white',
    brightness_class: 'IV',
    pos_x: -1,
    pos_y: 0,
    pos_z: 2,
    commits_total: '200',
    commits_12m: '20',
    stars_received: '60',
    is_black_hole: true,
  },
  {
    dev_id: '3',
    galaxy_id: 'JavaScript',
    color_class: 'giant_yellow',
    brightness_class: 'III',
    pos_x: 0,
    pos_y: 0,
    pos_z: 0,
    commits_total: '500',
    commits_12m: '50',
    stars_received: '70',
    is_black_hole: false,
  },
];

const COMPLETE_INGEST_CHECKPOINTS = [
  {
    pushes_total: '1000',
    pushes_without_count: '0',
    min_target: '2026-08-01-00',
    max_target: '2026-08-16-23',
  },
];

const DRY_RUN_TARGETS = BUILD_UNIVERSE_TARGETS.filter((target) => target !== 'publish');

describe('runBuildUniverse — lock (aceite #5)', () => {
  it('lock em uso: exit 0, NENHUMA etapa executada, relatorio NAO EXECUTADO', async () => {
    const pool = fakePool({ lockHeld: false });
    const result = await runBuild([], pool);
    expect(result.exitCode).toBeUndefined();
    expect(buildRunsOf(pool)).toHaveLength(0);
    expect(pool.calls.some((call) => call.sql.includes('UNIVERSE_DEVS'))).toBe(false);
    expect(reportOf(result)).toContain('NAO EXECUTADO');
    expect(reportOf(result)).toContain('EM USO por outro run');
    expect(pool.ended).toBe(true);
  });

  it('dry-run nao adquire o lock (nenhum efeito colateral)', async () => {
    const pool = fakePool();
    await runBuild(['--dry-run'], pool);
    expect(pool.calls.some((call) => call.sql.includes('pg_try_advisory_lock'))).toBe(false);
    expect(pool.calls.some((call) => call.sql.includes('pg_advisory_unlock'))).toBe(false);
  });

  it('modo real adquire e LIBERA o lock na mesma sessao (unlock no finally, mesmo com falha)', async () => {
    // Sem cobertura medida o publish aborta ANTES do S3 — o lock ainda precisa
    // ser liberado no finally. O gate passa (checkpoints completos) para o
    // fluxo chegar ao publish.
    const pool = fakePool({
      ingestCheckpoints: COMPLETE_INGEST_CHECKPOINTS,
      resolved: [{ repo_id: '1', language: 'JavaScript' }],
      latestCoverage: [],
    });
    const result = await runBuild([], pool);
    expect(result.exitCode).toBe(1);
    const lockCalls = pool.calls.filter(
      (call) => call.sql.includes('advisory_lock') || call.sql.includes('advisory_unlock'),
    );
    expect(lockCalls).toHaveLength(2);
    expect(lockCalls[0]!.sql).toContain('pg_try_advisory_lock');
    expect(lockCalls[1]!.sql).toContain('pg_advisory_unlock');
    expect(pool.ended).toBe(true);
  });
});

describe('runBuildUniverse — gate de cobertura (GU-205)', () => {
  it('sem medicao (status unavailable): aborta ANTES de classificar, exit 1', async () => {
    const pool = fakePool({ ingestCheckpoints: null });
    const result = await runBuild([], pool);
    expect(result.exitCode).toBe(1);
    expect(result.errLines.join('\n')).toContain('NAO VERIFICADO');
    expect(result.errLines.join('\n')).toContain('gate de cobertura');
    const runs = buildRunsOf(pool);
    // running (INSERT) + error (UPDATE) — a etapa abriu e fechou com falha.
    expect(runs.map((run) => run.target)).toEqual(['coverage-gate', 'coverage-gate']);
    expect(runs[0]!.status).toBe('running');
    expect(runs[1]!.status).toBe('error');
    // Nenhuma etapa seguinte executou.
    expect(pool.calls.some((call) => call.sql.includes('ORDER BY devs.dev_id'))).toBe(false);
  });

  it('coverage 0% < 85%: aborta com os numeros (nunca 85% maquiado)', async () => {
    const pool = fakePool({
      ingestCheckpoints: COMPLETE_INGEST_CHECKPOINTS,
      resolved: [{ repo_id: '1', language: 'JavaScript' }],
    });
    const clickhouse = new FakeClickHouse({ repoSums: new Map() }); // repo 1 sem commits na janela
    const result = await runBuild([], pool, clickhouse);
    expect(result.exitCode).toBe(1);
    expect(result.errLines.join('\n')).toContain('REPROVADO');
    expect(result.errLines.join('\n')).toContain('0.00% < 85%');
    expect(buildRunsOf(pool).map((run) => run.target)).toEqual(['coverage-gate', 'coverage-gate']);
    // O gate 0% ainda grava o historico honesto (regra 6).
    expect(pool.calls.some((call) => call.sql.includes('INSERT INTO language_coverage_history'))).toBe(true);
  });

  it('coverage 100%: gate PASS, historico persistido, fluxo segue', async () => {
    const pool = happyPool();
    const result = await runBuild(['--dry-run'], pool);
    expect(result.exitCode).toBeUndefined();
    expect(reportOf(result)).toContain('gate de cobertura PASS: coverage 100% >= 85%');
    expect(buildRunsOf(pool).map((run) => run.target)).toContain('reconcile');
  });
});

describe('runBuildUniverse — reconcile (GU-305)', () => {
  it('divergente (100 PG vs 0 CH): aborta antes de classificar, exit 1', async () => {
    const pool = happyPool({ pgDevsCount: '100' });
    const clickhouse = new FakeClickHouse({ chDevsCount: '0' });
    const result = await runBuild([], pool, clickhouse);
    expect(result.exitCode).toBe(1);
    expect(result.errLines.join('\n')).toContain('reconcile DIVERGENTE');
    const runs = buildRunsOf(pool);
    expect(runs.map((run) => run.target)).toEqual([
      'coverage-gate',
      'coverage-gate',
      'reconcile',
      'reconcile',
    ]);
    expect(runs[2]!.status).toBe('running');
    expect(runs[3]!.status).toBe('error');
  });

  it('0 vs 0: PASS (fatia vazia e consistente)', async () => {
    const pool = happyPool({ pgDevsCount: '0' });
    const clickhouse = new FakeClickHouse({ chDevsCount: '0' });
    const result = await runBuild(['--dry-run'], pool, clickhouse);
    expect(result.exitCode).toBeUndefined();
    expect(reportOf(result)).toContain('reconcile: PASS');
  });
});

describe('runBuildUniverse — full-flow dry-run', () => {
  it('12 etapas na ordem, contagens por etapa, sem lock e sem publish', async () => {
    const pool = happyPool();
    const result = await runBuild(['--dry-run'], pool);

    expect(result.exitCode).toBeUndefined();
    expect(pool.ended).toBe(true);

    // Ordem E contrato: cada etapa grava running + done (checkpoint completo).
    // Sequencia: [etapa1 running, etapa1 done, etapa2 running, etapa2 done, ...].
    const runs = buildRunsOf(pool);
    expect(runs.map((run) => run.target)).toEqual(
      DRY_RUN_TARGETS.flatMap((target) => [target, target]),
    );
    for (let i = 0; i < DRY_RUN_TARGETS.length; i += 1) {
      expect(runs[i * 2]!.status).toBe('running');
      expect(runs[i * 2 + 1]!.status).toBe('done');
    }
    // Contagens honestas por etapa (aceite de auditoria).
    const byTarget = new Map<string, PipelineRunRow[]>();
    for (const run of runs) {
      byTarget.set(run.target, [...(byTarget.get(run.target) ?? []), run]);
    }
    expect(byTarget.get('coverage-gate')![1]!.rows).toBe(1000); // commits_total
    expect(byTarget.get('reconcile')![1]!.rows).toBe(0); // sample comparado
    expect(byTarget.get('octree')![1]!.rows).toBe(3); // estrelas na arvore
    expect(byTarget.get('tiles')![1]!.rows).toBe(1); // nos encodados

    // Relatorio final: numeros ao lado (regra 6).
    const report = reportOf(result);
    expect(report).toContain('dry-run — sem upload nem ponteiro');
    expect(report).toContain('coverage-gate: 100% (commits resolvidos 1000 de 1000; gate >= 85%)');
    expect(report).toContain('reconcile: PASS');
    expect(report).toContain('apply-opt-out: 0 devs, 0 orgs, 0 repos');
    expect(report).toContain('octree: 3 estrelas, profundidade max 0');
    expect(report).toContain('excluidos do octree: 2 fora do universo (in_universe=false), 1 sem posicao');
    expect(report).toContain('tiles: 1 (');
    expect(report).toContain('publish: dry-run — 1 tiles seriam subidos');

    // Sem publish no dry-run (nenhum efeito colateral).
    expect(byTarget.has('publish')).toBe(false);
    expect(
      pool.calls.some((call) => call.sql.includes('SELECT coverage_pct FROM language_coverage_history')),
    ).toBe(false);
  });

  it('falha no meio (classify-stars): UPDATE_RUN_ERROR + exit 1 + relatorio PARCIAL', async () => {
    const pool = happyPool({ fail: { sql: 'ORDER BY devs.dev_id', error: new Error('boom do classify') } });
    const result = await runBuild([], pool);
    expect(result.exitCode).toBe(1);
    expect(result.errLines.join('\n')).toContain('boom do classify');
    const runs = buildRunsOf(pool);
    // As etapas anteriores fecharam done; a que falhou gravou 'error' com a mensagem.
    expect(runs.map((run) => run.target)).toEqual([
      'coverage-gate',
      'coverage-gate',
      'reconcile',
      'reconcile',
      'classify-stars',
      'classify-stars',
    ]);
    expect(runs[4]!.status).toBe('running');
    expect(runs[5]!.status).toBe('error');
    expect(runs[5]!.error).toBe('boom do classify');
    // Relatorio parcial com as contagens das etapas concluidas (regra 6).
    const report = reportOf(result);
    expect(report).toContain('coverage-gate: 100%');
    expect(report).toContain('reconcile: PASS');
    expect(report).toContain('build-universe ok (');
  });

  it('galaxy_id NULL na fatia: aborta na etapa octree com erro claro', async () => {
    const pool = happyPool({ nullGalaxyCount: '5' });
    const result = await runBuild([], pool);
    expect(result.exitCode).toBe(1);
    expect(result.errLines.join('\n')).toContain('5 dev(s) posicionado(s) sem galaxy_id');
    expect(result.errLines.join('\n')).toContain('GU-402');
    const runs = buildRunsOf(pool);
    expect(runs[runs.length - 2]!.target).toBe('octree');
    expect(runs[runs.length - 1]!.status).toBe('error');
    // Nao chegou a montar a arvore.
    expect(pool.calls.some((call) => call.sql.includes('galaxy_id, color_class'))).toBe(false);
  });

  it('linha da fatia corrompida (galaxy fora da tabela): aborta com o dev_id', async () => {
    const rows: UniverseDevRowRaw[] = [
      { ...FULL_FLOW_DEV_ROWS[0]!, galaxy_id: 'Ruby' },
      ...FULL_FLOW_DEV_ROWS.slice(1),
    ];
    const pool = happyPool({ universeDevs: rows });
    const result = await runBuild([], pool);
    expect(result.exitCode).toBe(1);
    expect(result.errLines.join('\n')).toContain('galaxy_id "Ruby" fora da tabela');
    expect(result.errLines.join('\n')).toContain('dev 1');
  });

  it('EXCLUDED_COUNTS_SQL sem linha: aborta (tabela devs sumiu — dado, nao silencio)', async () => {
    const pool = happyPool();
    const original = pool.query.bind(pool);
    pool.query = async (sql: string, params: unknown[] = []) => {
      if (sql.includes('count(*) FILTER')) {
        return { rows: [], rowCount: 0 };
      }
      return original(sql, params);
    };
    const result = await runBuild([], pool);
    expect(result.exitCode).toBe(1);
    expect(result.errLines.join('\n')).toContain('devolveu zero linhas');
  });
});

describe('runBuildUniverse — modo real (publish)', () => {
  it('sem cobertura medida: publish aborta com PublishDataUnavailableError, exit 1', async () => {
    const pool = happyPool({ latestCoverage: [] });
    const result = await runBuild([], pool);
    expect(result.exitCode).toBe(1);
    expect(result.errLines.join('\n')).toContain('build-universe abortado');
    const runs = buildRunsOf(pool);
    expect(runs[runs.length - 1]!.target).toBe('publish');
    expect(runs[runs.length - 1]!.status).toBe('error');
    // Todas as 13 etapas abriram e 12 fecharam done (publish ficou em error).
    expect(runs.filter((run) => run.status === 'done')).toHaveLength(12);
    // O lock foi adquirido E liberado mesmo com a falha (finally).
    expect(pool.calls.some((call) => call.sql.includes('pg_try_advisory_lock'))).toBe(true);
    expect(pool.calls.some((call) => call.sql.includes('pg_advisory_unlock'))).toBe(true);
    expect(pool.ended).toBe(true);
  });
});

describe('formatBuildUniverseReport — GU-605', () => {
  it('relatorio com tudo preenchido lista TODAS as contagens (regra 6)', () => {
    const rootNode = {
      depth: 0,
      x: 0,
      y: 0,
      z: 0,
      cellMin: [0, 0, 0] as const,
      cellMax: [100, 100, 100] as const,
      regionMin: [0, 0, 0] as const,
      regionMax: [100, 100, 100] as const,
      regionCount: 29_999_998,
      tileStars: new Uint32Array(0),
      children: [],
    } satisfies OctreeNode;
    const report: BuildUniverseReport = {
      dryRun: false,
      locked: true,
      lockHeldByOther: false,
      thresholdPct: 85,
      coverage: { commitsTotal: 1000, commitsResolved: 1000, coveragePct: 100 },
      reconcile: { passed: true, threshold: 0.001, compared: 500, divergence: 0 },
      classifyStars: {
        scanned: 30_000_000,
        changed: 1_200_000,
        unchanged: 28_800_000,
        pages: 3_750,
        lastCursor: 29_999_999,
        resumedFrom: 0,
        distribution: emptyDistribution(),
        elapsedMs: 12,
      },
      classifyGalaxies: {
        scanned: 30_000_000,
        changed: 400_000,
        unchanged: 29_600_000,
        sweptUnknown: 12,
        missingInDevs: 0,
        pages: 3_750,
        lastCursor: 29_999_999,
        resumedFrom: 0,
        distribution: emptyGalaxyDistribution(),
        elapsedMs: 12,
      },
      classifyBlackHoles: {
        scanned: 30_000_000,
        changed: 90,
        unchanged: 29_999_910,
        sweptOut: 5_000,
        missingInDevs: 0,
        pages: 3_750,
        anchor: null,
        distribution: emptyBlackHoleDistribution(),
        elapsedMs: 12,
      },
      optOut: {
        optOutLogins: 4,
        matchedLogins: 4,
        deletedDevs: 3,
        deletedOrgs: 1,
        deletedRepos: 12,
        deletedMemberships: 9,
        detachedCentrals: 1,
        unmatchedLogins: 0,
        elapsedMs: 12,
      },
      classifyNebulas: {
        pages: 40,
        reposWithTopics: 400,
        reposWithoutLanguage: 10,
        reposWithoutOwner: 3,
        reposUnpositioned: 2,
        topicsSeen: 1_200,
        topicsBlocked: 300,
        topicsBelowMin: 800,
        galaxyCount: 5,
        nebulas: 7,
        unpositionedNebulas: 1,
        distribution: {},
        elapsedMs: 12,
      },
      classifyConstellations: {
        pages: 120,
        memberships: 1_200,
        orgsWithMembers: 9,
        orgsWithoutMembers: 1,
        topNOrgs: 4,
        cutOrgs: 5,
        withCentral: 4,
        withoutCentral: 0,
        positioned: 4,
        unpositioned: 0,
        withGalaxy: 4,
        withoutGalaxy: 0,
        constellations: 4,
        elapsedMs: 12,
      },
      spatializeGalaxies: {
        galaxyCount: 50,
        devs: 30_000_000,
        devsWithoutGalaxy: 0,
        unknownDevs: 1,
        mixedDevs: 2,
        overlapsResolved: 3,
        collisionIterations: 2,
        maxNormalRadius: 100,
        elapsedMs: 12,
      },
      spatializeStars: {
        galaxyCount: 50,
        emptyGalaxyCount: 0,
        positioned: 29_999_998,
        devsWithoutGalaxy: 0,
        devsInUnknownGalaxies: 0,
        devsWithoutSecondary: 1_000,
        devsWithConstellation: 500,
        devsWithoutConstellation: 2,
        nonConvergedGalaxies: 0,
        iterationsTotal: 25_000,
        finalMeanDisplacementFrac: 0.002,
        elapsedMs: 12,
      },
      excluded: { notInUniverse: 1_500_000, unpositioned: 250 },
      octree: {
        totalStars: 29_999_998,
        nodes: [rootNode],
        maxDepth: 9,
        bounds: { min: [0, 0, 0], max: [100, 100, 100] },
        root: rootNode,
      },
      tiles: { count: 12_345, bytes: 456_000_000 },
      publish: {
        version: '2026-08-17T00:00:00.000Z',
        tileUpload: {
          uploaded: 12_345,
          skipped: 0,
          failed: [],
          bytesRaw: 456_000_000,
          bytesCompressed: 120_000_000,
          elapsedMs: 12,
        },
        manifestKey: 'versions/2026-08-17T00:00:00.000Z/manifest.json',
        latestKey: 'latest/manifest.json',
        galaxiesIncluded: 50,
        nebulasIncluded: 6,
        nebulasSkippedNoPosition: 1,
        constellationsIncluded: 4,
        constellationsSkippedNoPosition: 0,
        constellationsSkippedNoCentral: 0,
        versionsRetained: 5,
        versionsDeleted: ['versions/2026-07-10T00:00:00.000Z'],
      },
      elapsedMs: 1234,
    };
    const lines = formatBuildUniverseReport(report);
    expect(lines).toContain('build-universe ok (1234ms)');
    expect(lines).toContain('lock: adquirido (chave 0x47554e42 "GUNB")');
    expect(lines).toContain('coverage-gate: 100%');
    expect(lines).toContain('reconcile: PASS');
    expect(lines).toContain('classify-stars: 30000000 devs (1200000 alterados)');
    expect(lines).toContain('apply-opt-out: 3 devs, 1 orgs, 12 repos');
    expect(lines).toContain('classify-nebulas: 7 nebulosas em 5 galaxias');
    expect(lines).toContain('classify-constellations: 4 constelacoes (5 orgs cortadas)');
    expect(lines).toContain('spatialize-galaxies: 50 galaxias (30000000 devs; unknown 1; mixed 2)');
    expect(lines).toContain(
      'spatialize-stars: 29999998 devs posicionados (50 galaxias; 0 sem galaxy_id; 0 fora da tabela; 0 no teto de iteracoes)',
    );
    expect(lines).toContain('excluidos do octree: 1500000 fora do universo (in_universe=false), 250 sem posicao');
    expect(lines).toContain('octree: 29999998 estrelas, profundidade max 9');
    expect(lines).toContain('tiles: 12345 (434.9 MB crus, capacidade 8192/tile)');
    expect(lines).toContain(
      'publish: versao 2026-08-17T00:00:00.000Z — 12345 tiles subidos (434.9 MB crus / 114.4 MB brotli, 0 ja presentes), 50 galaxias, manifest + tile_index + ponteiro trocado',
    );
  });

  it('relatorio de lock em uso sai cedo e honesto', () => {
    const report: BuildUniverseReport = {
      dryRun: false,
      locked: false,
      lockHeldByOther: true,
      thresholdPct: 85,
      coverage: null,
      reconcile: null,
      classifyStars: null,
      classifyGalaxies: null,
      classifyBlackHoles: null,
      optOut: null,
      classifyNebulas: null,
      classifyConstellations: null,
      spatializeGalaxies: null,
      spatializeStars: null,
      excluded: null,
      octree: null,
      tiles: null,
      publish: null,
      elapsedMs: 42,
    };
    const lines = formatBuildUniverseReport(report);
    expect(lines).toContain('NAO EXECUTADO');
    expect(lines).toContain('EM USO por outro run');
    expect(lines).not.toContain('octree:');
  });
});

function fakePool(opts: FakePoolOptions = {}): FakePool {
  return new FakePool(opts);
}

/** Pool com o minimo para o build COMPLETAR as etapas anteriores ao alvo do
 *  teste: gate 100% (checkpoints 'complete' + 1 repo resolvido com commits) e
 *  fatia de 3 devs posicionados. Os testes de gate/reconcile montam o proprio. */
function happyPool(opts: FakePoolOptions = {}): FakePool {
  return fakePool({
    ingestCheckpoints: COMPLETE_INGEST_CHECKPOINTS,
    resolved: [{ repo_id: '1', language: 'JavaScript' }],
    universeDevs: FULL_FLOW_DEV_ROWS,
    ...opts,
  });
}
