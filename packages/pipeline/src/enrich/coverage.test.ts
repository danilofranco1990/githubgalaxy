// Testes da cobertura de linguagem e do gate de release (GU-205).
//
// Criterios de aceite:
//   #1  calcula commits em repos com language resolvida / commits totais na
//       janela de 24 meses
//   #2  reporta cobertura global e por linguagem candidata
//   #3  exposta via CLI (pnpm pipeline coverage) e como metrica (export do
//       modulo + log)
//   #4  persistida historicamente (language_coverage_history)
//   #5  gate: build aborta com erro claro se coverage < 85% (limiar
//       configuravel); metrica de commits incompleta tambem aborta (ADR
//       re-sourcing — "nunca 85% maquiado")
//   #6  gate verificavel: 80% falha, 90% passa
//
// Persistencia:
//   - unit: fakes que executam a SEMANTICA das queries (totais agregados na MV,
//     chunk de IN por repo, resolved list do Postgres) — padrao de GU-201.
//   - integracao (#4): Postgres REAL em banco descartavel proprio
//     (universe_test_coverage, nunca o nome de outro arquivo de teste), com as
//     migrations 001-003 aplicadas pelo runner real — valida o INSERT + JSONB.
//   - nota honesta: o shape das queries do ClickHouse (sum + IN por chave
//     primaria da MV) ja foi validado contra o servidor real em GU-201; o
//     `pnpm pipeline coverage` real do verify roda contra os bancos dev.

import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { parseCoverageArgs, runCoverage, type RunCoverageDeps } from '../cli.js';
import { defaultMigrationsDir, pgConfigFromEnv, runMigrations } from '../db/migrate.js';
import {
  DEFAULT_COVERAGE_THRESHOLD_PCT,
  CoverageGateError,
  assertLanguageCoverageGate,
  computeLanguageCoverage,
  formatCoverageReport,
  recordLanguageCoverage,
  type LanguageCoverageReport,
} from './coverage.js';

// ---------------------------------------------------------------------------
// Fakes (semantica SQL real executada em TS)
// ---------------------------------------------------------------------------

class FakeClickHouse {
  calls: Array<{ query: string; params: Record<string, unknown> }> = [];
  /** Simula o ClickHouse fora do ar: toda query rejeita. */
  failQueries = false;
  /** repo_id -> soma do chunk (respondida para o id quando na lista IN). */
  private readonly repoSums: Map<number, { commits: number; pushes: number }>;
  private readonly totals: { commits: number; pushes: number };

  constructor(totals: { commits: number; pushes: number }, repoSums: Array<{ repo_id: number; commits: number; pushes: number }>) {
    this.totals = totals;
    this.repoSums = new Map(repoSums.map((r) => [r.repo_id, { commits: r.commits, pushes: r.pushes }]));
  }

  async query(opts: {
    query: string;
    query_params?: Record<string, unknown>;
  }): Promise<{ json: <T>() => Promise<T[]> }> {
    this.calls.push({ query: opts.query, params: opts.query_params ?? {} });
    if (this.failQueries) {
      throw new Error('ClickHouse fora do ar: connection refused');
    }
    let rows: unknown[];
    if (opts.query.includes('sum(commits) AS commits_total')) {
      rows = [{ commits_total: String(this.totals.commits), pushes_total: String(this.totals.pushes) }];
    } else {
      const ids = (opts.query_params?.['ids'] ?? []) as number[];
      rows = ids
        .map((id) => this.repoSums.get(Number(id)))
        .filter((sum) => sum !== undefined)
        .map((sum, index) => ({
          repo_id: String(ids[index]),
          commits: String(sum!.commits),
          pushes: String(sum!.pushes),
        }));
    }
    return { json: async <T>() => rows as T[] };
  }

  /** runCoverage encerra o client no finally. */
  close(): void {}
}

interface ResolvedRepoRow {
  repo_id: string;
  language: string;
}

interface PipelineRunsAggRow {
  pushes_total: string;
  pushes_without_count: string;
  min_target: string | null;
  max_target: string | null;
}

class FakePool {
  queries: string[] = [];
  resolved: ResolvedRepoRow[];
  pipelineRuns: PipelineRunsAggRow | null;
  inserted: Array<{ sql: string; params: unknown[] }> = [];

  constructor(resolved: ResolvedRepoRow[], pipelineRuns: PipelineRunsAggRow | null) {
    this.resolved = resolved;
    this.pipelineRuns = pipelineRuns;
  }

  async query(sql: string, params?: unknown[]): Promise<{ rows: unknown[]; rowCount: number }> {
    this.queries.push(sql);
    if (sql.includes('FROM repo_languages')) {
      return { rows: this.resolved, rowCount: this.resolved.length };
    }
    if (sql.includes('FROM pipeline_runs')) {
      return { rows: this.pipelineRuns === null ? [] : [this.pipelineRuns], rowCount: 1 };
    }
    if (sql.includes('INSERT INTO language_coverage_history')) {
      this.inserted.push({ sql, params: params ?? [] });
      return { rows: [], rowCount: 1 };
    }
    throw new Error(`sql inesperada no fake: ${sql}`);
  }

  /** runCoverage encerra o pool no finally. */
  async end(): Promise<void> {}
}

function completeMetric(): PipelineRunsAggRow {
  return { pushes_total: '100', pushes_without_count: '0', min_target: '2026-07-03-00', max_target: '2026-08-03-00' };
}

async function computeWith(
  totals: { commits: number; pushes: number },
  repoSums: Array<{ repo_id: number; commits: number; pushes: number }>,
  resolved: ResolvedRepoRow[],
  opts: { resolvedChunkSize?: number } = {},
): Promise<{ report: LanguageCoverageReport; clickhouse: FakeClickHouse; pool: FakePool }> {
  const clickhouse = new FakeClickHouse(totals, repoSums);
  const pool = new FakePool(resolved, completeMetric());
  const logs: string[] = [];
  const report = await computeLanguageCoverage({
    clickhouse: clickhouse as unknown as Parameters<typeof computeLanguageCoverage>[0]['clickhouse'],
    pool: pool as unknown as Parameters<typeof computeLanguageCoverage>[0]['pool'],
    resolvedChunkSize: opts.resolvedChunkSize,
    log: (message) => logs.push(message),
  });
  return { report, clickhouse, pool };
}

function fakeReport(overrides: Partial<LanguageCoverageReport>): LanguageCoverageReport {
  return {
    window_start: '2024-08',
    window_end: '2026-08',
    window_months: 24,
    commits_total: 100,
    commits_resolved: 90,
    commits_unresolved: 10,
    coverage_pct: 90,
    pushes_total: 300,
    pushes_resolved: 270,
    by_language: [{ language: 'TypeScript', commits: 90, pushes: 270 }],
    repos_resolved_with_language: 1,
    commit_metric_status: 'complete',
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// #1/#2 — calculo e breakdown por linguagem
// ---------------------------------------------------------------------------

describe('computeLanguageCoverage', () => {
  it('#1/#2 cobertura global e por linguagem: repos resolvidos contam o peso dos seus commits', async () => {
    const { report, clickhouse } = await computeWith(
      { commits: 100, pushes: 300 },
      [
        { repo_id: 1, commits: 40, pushes: 10 },
        { repo_id: 2, commits: 20, pushes: 5 },
      ],
      [
        { repo_id: '1', language: 'TypeScript' },
        { repo_id: '2', language: 'Rust' },
        // Repo resolvido SEM commits na janela: nao contribui e nao ganha
        // linha de linguagem (0 e 0 — reportar 0 commits seria spam).
        { repo_id: '3', language: 'Go' },
      ],
    );
    expect(report.commits_total).toBe(100);
    expect(report.commits_resolved).toBe(60);
    expect(report.commits_unresolved).toBe(40);
    expect(report.coverage_pct).toBe(60);
    expect(report.pushes_resolved).toBe(15);
    expect(report.by_language).toEqual([
      { language: 'TypeScript', commits: 40, pushes: 10 },
      { language: 'Rust', commits: 20, pushes: 5 },
    ]);
    expect(report.repos_resolved_with_language).toBe(3);
    expect(report.commit_metric_status).toBe('complete');
    expect(report.window_start).toBe('2024-08');
    expect(report.window_end).toBe('2026-08');
    expect(report.window_months).toBe(24);
    // 1 query de totais + 1 chunk.
    expect(clickhouse.calls.length).toBe(2);
  });

  it('chunking: resolved maior que o chunk vira varias queries IN, somas acumulam, progresso logado', async () => {
    const repoSums = [1, 2, 3, 4, 5].map((id) => ({ repo_id: id, commits: 10, pushes: 1 }));
    const resolved = repoSums.map((r) => ({ repo_id: String(r.repo_id), language: 'TypeScript' }));
    const { report, clickhouse } = await computeWith(
      { commits: 50, pushes: 5 },
      repoSums,
      resolved,
      { resolvedChunkSize: 2 },
    );
    expect(report.commits_resolved).toBe(50);
    expect(report.coverage_pct).toBe(100);
    const chunkCalls = clickhouse.calls.filter((c) => c.query.includes('repo_id IN'));
    expect(chunkCalls.length).toBe(3);
    expect(chunkCalls.map((c) => (c.params['ids'] as number[]).length)).toEqual([2, 2, 1]);
  });

  it('metrica indisponivel: commits_total = 0 vira coverage_pct null, nunca numero inventado', async () => {
    const { report } = await computeWith(
      { commits: 0, pushes: 50 },
      [{ repo_id: 1, commits: 0, pushes: 5 }],
      [{ repo_id: '1', language: 'TypeScript' }],
    );
    expect(report.coverage_pct).toBeNull();
    expect(report.commits_total).toBe(0);
    expect(report.commits_resolved).toBe(0);
  });

  it('sem nenhum repo resolvido: cobertura 0 com commits disponiveis, breakdown vazio', async () => {
    const { report } = await computeWith({ commits: 100, pushes: 300 }, [], []);
    expect(report.commits_resolved).toBe(0);
    expect(report.coverage_pct).toBe(0);
    expect(report.by_language).toEqual([]);
  });

  it('repo resolvido sem linha na MV (0 commits na janela) nao soma nem entra no breakdown', async () => {
    const { report } = await computeWith(
      { commits: 30, pushes: 9 },
      [{ repo_id: 1, commits: 30, pushes: 9 }],
      [
        { repo_id: '1', language: 'TypeScript' },
        { repo_id: '999', language: 'Rust' },
      ],
    );
    expect(report.commits_resolved).toBe(30);
    expect(report.by_language).toEqual([{ language: 'TypeScript', commits: 30, pushes: 9 }]);
    expect(report.repos_resolved_with_language).toBe(2);
  });

  it('status da metrica de commits vem do mecanismo GU-109 (commitCoverageFromRuns)', async () => {
    const clickhouse = new FakeClickHouse({ commits: 10, pushes: 1 }, []);
    const pool = new FakePool([], {
      pushes_total: '100',
      pushes_without_count: '100',
      min_target: '2026-07-03-00',
      max_target: '2026-08-03-00',
    });
    const report = await computeLanguageCoverage({
      clickhouse: clickhouse as unknown as Parameters<typeof computeLanguageCoverage>[0]['clickhouse'],
      pool: pool as unknown as Parameters<typeof computeLanguageCoverage>[0]['pool'],
    });
    expect(report.commit_metric_status).toBe('unavailable');
  });
});

// ---------------------------------------------------------------------------
// #5/#6 — gate
// ---------------------------------------------------------------------------

describe('assertLanguageCoverageGate', () => {
  it('#6 coverage 80% com metrica completa: gate falha com erro claro (REPROVADO)', () => {
    const report = fakeReport({ coverage_pct: 80 });
    let thrown: unknown;
    try {
      assertLanguageCoverageGate(report);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(CoverageGateError);
    expect((thrown as Error).message).toContain('REPROVADO');
    expect((thrown as Error).message).toContain('80');
    expect((thrown as Error).message).toContain('85');
  });

  it('#6 coverage 90% com metrica completa: gate passa sem lancar', () => {
    const report = fakeReport({ coverage_pct: 90 });
    expect(() => assertLanguageCoverageGate(report)).not.toThrow();
  });

  it('limiar configuravel: 95 falha para 90, 80 passa para 90', () => {
    const report = fakeReport({ coverage_pct: 90 });
    expect(() => assertLanguageCoverageGate(report, { thresholdPct: 95 })).toThrow(CoverageGateError);
    expect(() => assertLanguageCoverageGate(report, { thresholdPct: 80 })).not.toThrow();
  });

  it('metrica parcial/unavailable: gate NAO VERIFICADO (ADR re-sourcing — nunca 85% maquiado)', () => {
    for (const status of ['partial', 'unavailable'] as const) {
      const report = fakeReport({ coverage_pct: 95, commit_metric_status: status });
      let thrown: unknown;
      try {
        assertLanguageCoverageGate(report);
      } catch (error) {
        thrown = error;
      }
      expect(thrown, `status ${status}`).toBeInstanceOf(CoverageGateError);
      expect((thrown as Error).message).toContain('NAO VERIFICADO');
    }
  });

  it('coverage_pct null (commits indisponiveis): gate NAO VERIFICADO', () => {
    const report = fakeReport({ coverage_pct: null });
    expect(() => assertLanguageCoverageGate(report)).toThrow(CoverageGateError);
  });

  it('threshold invalido fora de 0..100: erro', () => {
    expect(() => assertLanguageCoverageGate(fakeReport({}), { thresholdPct: 150 })).toThrow(CoverageGateError);
    expect(() => assertLanguageCoverageGate(fakeReport({}), { thresholdPct: Number.NaN })).toThrow(CoverageGateError);
  });

  it('requireCompleteCommitMetric: false desliga a exigencia (uso interno/observabilidade)', () => {
    const report = fakeReport({ coverage_pct: 95, commit_metric_status: 'partial' });
    expect(() =>
      assertLanguageCoverageGate(report, { requireCompleteCommitMetric: false }),
    ).not.toThrow();
  });
});

// ---------------------------------------------------------------------------
// #4 — persistencia historica
// ---------------------------------------------------------------------------

describe('recordLanguageCoverage', () => {
  it('grava a linha completa no language_coverage_history (unit)', async () => {
    const pool = new FakePool([], null);
    const report = fakeReport({});
    await recordLanguageCoverage(pool as unknown as Pool, report);
    expect(pool.inserted.length).toBe(1);
    const params = pool.inserted[0]!.params;
    expect(params[0]).toBe('2024-08-01');
    expect(params[1]).toBe('2026-08-01');
    expect(params[2]).toBe(24);
    expect(params[3]).toBe('complete');
    expect(params[4]).toBe(100);
    expect(params[5]).toBe(90);
    expect(params[6]).toBe(90);
    expect(params[8]).toBe(270);
    expect(params[10]).toBe('[{"language":"TypeScript","commits":90,"pushes":270}]');
  });
});

// ---------------------------------------------------------------------------
// #3 — CLI: parse + formato
// ---------------------------------------------------------------------------

describe('parseCoverageArgs', () => {
  it('defaults: sem gate, limiar 85', () => {
    expect(parseCoverageArgs([])).toEqual({ gate: false, thresholdPct: DEFAULT_COVERAGE_THRESHOLD_PCT });
  });

  it('--gate e --threshold', () => {
    expect(parseCoverageArgs(['--gate', '--threshold', '90'])).toEqual({ gate: true, thresholdPct: 90 });
  });

  it('threshold invalido ou flag desconhecida lancam RangeError', () => {
    expect(() => parseCoverageArgs(['--threshold'])).toThrow(RangeError);
    expect(() => parseCoverageArgs(['--threshold', 'abc'])).toThrow(RangeError);
    expect(() => parseCoverageArgs(['--threshold', '-5'])).toThrow(RangeError);
    expect(() => parseCoverageArgs(['--nope'])).toThrow(RangeError);
  });
});

describe('formatCoverageReport', () => {
  it('exibe a cobertura, os pesos e o breakdown por linguagem', () => {
    const text = formatCoverageReport(fakeReport({}));
    expect(text).toContain('90.00%');
    expect(text).toContain('90/100');
    expect(text).toContain('270/300');
    expect(text).toContain('complete');
    expect(text).toContain('TypeScript: 90 commits');
  });

  it('cobertura indisponivel e dita INDISPONIVEL, nao 0%', () => {
    const text = formatCoverageReport(fakeReport({ coverage_pct: null, commits_total: 0 }));
    expect(text).toContain('INDISPONIVEL');
    expect(text).not.toContain('0%');
  });
});

// ---------------------------------------------------------------------------
// #3/#5 — fiacao do gate no CLI (follow-up ALTO do verify: mutacao M10 —
// trocar `setExitCode(1)` por `setExitCode(0)` no catch do gate nao tinha
// nenhum teste para morrer). runCoverage roda com fakes + sink de exit code;
// sem bancos reais, sem processo.
// ---------------------------------------------------------------------------

function makeRunCoverageDeps(
  clickhouse: FakeClickHouse,
  pool: FakePool,
): { deps: RunCoverageDeps; exitCodes: number[]; stdout: string[]; stderr: string[]; logs: string[] } {
  const exitCodes: number[] = [];
  const stdout: string[] = [];
  const stderr: string[] = [];
  const logs: string[] = [];
  return {
    deps: {
      clickhouse: clickhouse as unknown as RunCoverageDeps['clickhouse'],
      pool: pool as unknown as RunCoverageDeps['pool'],
      log: (message) => logs.push(message),
      out: (message) => stdout.push(message),
      err: (message) => stderr.push(message),
      setExitCode: (code) => exitCodes.push(code),
    },
    exitCodes,
    stdout,
    stderr,
    logs,
  };
}

describe('runCoverage — fiacao do gate e do exit code (M10)', () => {
  it('#5 gate REPROVADO (coverage 80% < 85%): setExitCode(1) e mensagem de erro clara', async () => {
    const { deps, exitCodes, stderr } = makeRunCoverageDeps(
      new FakeClickHouse(
        { commits: 100, pushes: 300 },
        [
          { repo_id: 1, commits: 80, pushes: 240 },
          { repo_id: 2, commits: 20, pushes: 60 },
        ],
      ),
      new FakePool([{ repo_id: '1', language: 'TypeScript' }], completeMetric()),
    );
    await runCoverage(['--gate'], deps);
    expect(exitCodes).toEqual([1]);
    expect(stderr.join('\n')).toContain('REPROVADO');
    expect(stderr.join('\n')).toContain('80.00%');
    expect(stderr.join('\n')).toContain('85%');
  });

  it('#6 gate PASS (coverage 90% >= 85%): sem exit code e com a linha de PASS', async () => {
    const { deps, exitCodes, stdout } = makeRunCoverageDeps(
      new FakeClickHouse(
        { commits: 100, pushes: 300 },
        [
          { repo_id: 1, commits: 90, pushes: 270 },
          { repo_id: 2, commits: 10, pushes: 30 },
        ],
      ),
      new FakePool([{ repo_id: '1', language: 'TypeScript' }], completeMetric()),
    );
    await runCoverage(['--gate'], deps);
    expect(exitCodes).toEqual([]);
    expect(stdout.join('\n')).toContain('gate PASS: coverage >= 85%');
  });

  it('#5 metrica de commits unavailable: NAO VERIFICADO com exit 1, sem chegar ao limiar', async () => {
    const { deps, exitCodes, stderr } = makeRunCoverageDeps(
      new FakeClickHouse({ commits: 0, pushes: 50 }, []),
      new FakePool([], {
        pushes_total: '100',
        pushes_without_count: '100',
        min_target: '2026-07-03-00',
        max_target: '2026-08-03-00',
      }),
    );
    await runCoverage(['--gate'], deps);
    expect(exitCodes).toEqual([1]);
    expect(stderr.join('\n')).toContain('NAO VERIFICADO');
  });

  it('sem --gate: reporta e persiste sem abortar (exit code intocado)', async () => {
    const { deps, exitCodes, stdout } = makeRunCoverageDeps(
      new FakeClickHouse(
        { commits: 100, pushes: 300 },
        [{ repo_id: 1, commits: 80, pushes: 240 }],
      ),
      new FakePool([{ repo_id: '1', language: 'TypeScript' }], completeMetric()),
    );
    await runCoverage([], deps);
    expect(exitCodes).toEqual([]);
    expect(stdout.join('\n')).toContain('80.00%');
  });

  it('limiar configuravel --threshold 90: coverage 85% fica REPROVADO', async () => {
    const { deps, exitCodes, stderr } = makeRunCoverageDeps(
      new FakeClickHouse(
        { commits: 100, pushes: 300 },
        [
          { repo_id: 1, commits: 85, pushes: 255 },
          { repo_id: 2, commits: 15, pushes: 45 },
        ],
      ),
      new FakePool([{ repo_id: '1', language: 'TypeScript' }], completeMetric()),
    );
    await runCoverage(['--gate', '--threshold', '90'], deps);
    expect(exitCodes).toEqual([1]);
    expect(stderr.join('\n')).toContain('85.00%');
    expect(stderr.join('\n')).toContain('90%');
  });

  it('falha ao calcular (ClickHouse fora): exit 1 com erro claro, sem gate', async () => {
    const failing = new FakeClickHouse({ commits: 100, pushes: 300 }, []);
    failing.failQueries = true;
    const { deps, exitCodes, logs } = makeRunCoverageDeps(
      failing,
      new FakePool([], completeMetric()),
    );
    await runCoverage(['--gate'], deps);
    expect(exitCodes).toEqual([1]);
    expect(logs.join('\n')).toContain('falha ao calcular');
  });
});

// ---------------------------------------------------------------------------
// #4 — integracao: migrations 001-003 + INSERT real no Postgres
// ---------------------------------------------------------------------------

const TEST_DATABASE = 'universe_test_coverage';
const TEST_TIMEOUT_MS = 60_000;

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

describe.skipIf(!postgresAvailable)('persistencia historica no Postgres real', () => {
  let adminPool: Pool;

  beforeAll(() => {
    adminPool = new Pool({ ...pgConfigFromEnv(), database: 'postgres', max: 1 });
  });

  afterAll(async () => {
    await adminPool.query(`DROP DATABASE IF EXISTS ${TEST_DATABASE} WITH (FORCE)`);
    await adminPool.end();
  });

  it(
    '#4 migration 003 aplicada e a linha sobrevive a round-trip (JSONB incluido)',
    async () => {
      await adminPool.query(`DROP DATABASE IF EXISTS ${TEST_DATABASE} WITH (FORCE)`);
      await adminPool.query(`CREATE DATABASE ${TEST_DATABASE}`);
      const pool = new Pool({ ...pgConfigFromEnv(), database: TEST_DATABASE, max: 2 });
      try {
        await runMigrations(pool, defaultMigrationsDir(import.meta.url));
        const migrations = await pool.query('SELECT version FROM schema_migrations ORDER BY version');
        expect(migrations.rows.map((r) => r.version)).toEqual([
          '001_initial.sql',
          '002_commit_coverage.sql',
          '003_language_coverage.sql',
          '004_core_entities.sql',
          '005_dev_metrics_monthly.sql',
          '006_sync_devs.sql',
          '007_sync_repos_orgs.sql',
          '008_reconcile_runs.sql',
          '009_languages_percentages.sql',
          '010_black_holes.sql',
          '011_opt_outs.sql',
          '012_nebulas.sql',
          '013_constellations.sql',
          '014_galaxies.sql',
          '015_repo_moons.sql',
        ]);

        await recordLanguageCoverage(pool, fakeReport({}));

        const row = await pool.query(
          `SELECT to_char(window_start, 'YYYY-MM-DD') AS window_start, coverage_pct, by_language FROM language_coverage_history`,
        );
        expect(row.rowCount).toBe(1);
        expect(row.rows[0]).toMatchObject({
          window_start: '2024-08-01',
          coverage_pct: 90,
        });
        expect(JSON.parse(JSON.stringify(row.rows[0]!.by_language))).toEqual([
          { language: 'TypeScript', commits: 90, pushes: 270 },
        ]);

        // coverage_pct NULL com metrica indisponivel tambem persiste (honesto).
        await recordLanguageCoverage(pool, fakeReport({ coverage_pct: null, commits_total: 0, commits_resolved: 0 }));
        const second = await pool.query(
          `SELECT coverage_pct FROM language_coverage_history ORDER BY id DESC LIMIT 1`,
        );
        expect(second.rows[0]).toEqual({ coverage_pct: null });
      } finally {
        await pool.end();
      }
    },
    TEST_TIMEOUT_MS,
  );
});