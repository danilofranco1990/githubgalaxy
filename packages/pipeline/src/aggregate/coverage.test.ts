// Testes de commitCoverageFromRuns (GU-109): consolida a cobertura da metrica
// de commits a partir dos checkpoints de ingestao em pipeline_runs. Unit com
// pool fake (mesmo padrao dos fakes de orchestrator.test.ts) — sem rede.

import { describe, expect, it } from 'vitest';
import type { Pool } from 'pg';
import {
  commitCoverageFromRuns,
  type CommitCoverage,
} from './coverage.js';

interface FakeCoverageRow {
  pushes_total: string;
  pushes_without_count: string;
  min_target: string | null;
  max_target: string | null;
}

/** Pool fake que devolve uma unica linha da agregacao (ou nenhuma). */
class FakePool {
  row: FakeCoverageRow | null;

  constructor(row: FakeCoverageRow | null) {
    this.row = row;
  }

  async query(): Promise<{ rows: FakeCoverageRow[] }> {
    return { rows: this.row === null ? [] : [this.row] };
  }
}

function fakePoolOf(row: FakeCoverageRow | null): Pool {
  return new FakePool(row) as unknown as Pool;
}

describe('commitCoverageFromRuns — GU-109', () => {
  it('sem checkpoints done: janela vazia e status unavailable, sem inventar nada', async () => {
    const coverage = await commitCoverageFromRuns(fakePoolOf(null));
    expect(coverage).toEqual({
      window_start: '',
      window_end: '',
      pushes_with_commit_count: 0,
      pushes_without_commit_count: 0,
      status: 'unavailable',
    } satisfies CommitCoverage);
  });

  it('tudo sem contagem (janela 100% formato novo >= 2025-11) -> unavailable', async () => {
    const coverage = await commitCoverageFromRuns(
      fakePoolOf({
        pushes_total: '116931380',
        pushes_without_count: '116931380',
        min_target: '2026-07-03-14',
        max_target: '2026-08-02-14',
      }),
    );
    expect(coverage).toEqual({
      window_start: '2026-07-03',
      window_end: '2026-08-02',
      pushes_with_commit_count: 0,
      pushes_without_commit_count: 116_931_380,
      status: 'unavailable',
    } satisfies CommitCoverage);
  });

  it('tudo com contagem (formato antigo) -> complete', async () => {
    const coverage = await commitCoverageFromRuns(
      fakePoolOf({
        pushes_total: '95000000000',
        pushes_without_count: '0',
        min_target: '2011-02-12-00',
        max_target: '2025-10-31-23',
      }),
    );
    expect(coverage).toEqual({
      window_start: '2011-02-12',
      window_end: '2025-10-31',
      pushes_with_commit_count: 95_000_000_000,
      pushes_without_commit_count: 0,
      status: 'complete',
    } satisfies CommitCoverage);
  });

  it('mistura (janela atravessa a virada de formato) -> partial', async () => {
    const coverage = await commitCoverageFromRuns(
      fakePoolOf({
        pushes_total: '100000000000',
        pushes_without_count: '5000000000',
        min_target: '2011-02-12-00',
        max_target: '2026-08-02-14',
      }),
    );
    expect(coverage).toEqual({
      window_start: '2011-02-12',
      window_end: '2026-08-02',
      pushes_with_commit_count: 95_000_000_000,
      pushes_without_commit_count: 5_000_000_000,
      status: 'partial',
    } satisfies CommitCoverage);
  });

  it('checkpoints done com sum 0 (runs pre-migration 002) -> unavailable', async () => {
    // 721 checkpoints 'done' do GU-108 gravados antes da migration 002 tem
    // pushes_total = 0 por default — o estado honesto e 'unavailable' (a
    // metrica nao foi medida), nao 'complete'.
    const coverage = await commitCoverageFromRuns(
      fakePoolOf({
        pushes_total: '0',
        pushes_without_count: '0',
        min_target: '2026-07-03-14',
        max_target: '2026-08-02-14',
      }),
    );
    expect(coverage.status).toBe('unavailable');
    expect(coverage.pushes_with_commit_count).toBe(0);
  });

  it('only-without (with==0, without>0) -> unavailable', async () => {
    const coverage = await commitCoverageFromRuns(
      fakePoolOf({
        pushes_total: '5',
        pushes_without_count: '5',
        min_target: '2026-07-03-14',
        max_target: '2026-07-03-14',
      }),
    );
    expect(coverage.status).toBe('unavailable');
  });
});
