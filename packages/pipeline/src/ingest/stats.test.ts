// Unit tests do subcomando stats (GU-108): parse de argumentos e formatacao
// do relatorio com fakes — nenhuma rede, nenhum banco.

import { describe, expect, it } from 'vitest';
import { formatStatsReport, parseStatsArgs, type StatsReport } from './stats.js';

describe('parseStatsArgs', () => {
  it('aceita --report', () => {
    expect(parseStatsArgs(['--report'])).toEqual({ report: true });
  });

  it('rejeita stats sem argumento (modo obrigatorio)', () => {
    expect(() => parseStatsArgs([])).toThrow(RangeError);
  });

  it('rejeita argumentos desconhecidos', () => {
    expect(() => parseStatsArgs(['--dry-run'])).toThrow(RangeError);
    expect(() => parseStatsArgs(['--report', '--bogus'])).toThrow(RangeError);
  });
});

function sampleReport(overrides: Partial<StatsReport> = {}): StatsReport {
  return {
    archive: { files: 720, bytes: 14_400 * 1024 * 1024 },
    clickhouse: {
      tables: [
        { name: 'events_raw', rows: 115_000_000, bytes: 6_500 * 1024 * 1024 },
        { name: 'mv_dev_commits_monthly', rows: 1_200_000, bytes: 220 * 1024 * 1024 },
      ],
      eventsRows: 115_000_000,
      eventsBytes: 6_500 * 1024 * 1024,
    },
    pipeline: {
      stages: [
        { status: 'done', count: 720, rows: 115_000_000, wallSecs: 5400 },
      ],
      doneHours: 720,
      doneRows: 115_000_000,
      doneWallSecs: 5400,
      eventsPerSec: 115_000_000 / 5400,
      firstTarget: '2026-07-02-00',
      lastTarget: '2026-07-31-23',
    },
    derived: {
      mbPerArchiveHour: 20,
      eventsPerHour: 159_722,
      eventsPerDay: 3_833_333,
      kbPerEvent: 0.131,
    },
    ...overrides,
  };
}

describe('formatStatsReport', () => {
  it('reporta arquivos, bytes, tabelas, parede de tempo e derivadas', () => {
    const out = formatStatsReport(sampleReport());
    expect(out).toContain('arquivos horarios: 720');
    expect(out).toContain('bytes baixados: 14.06 GiB');
    expect(out).toContain('events_raw');
    expect(out).toContain('status done   : 720 horas | 115,000,000 linhas | 5400.0 s de parede');
    expect(out).toContain('21.3k eventos/s');
    expect(out).toContain('2026-07-02-00 .. 2026-07-31-23');
    expect(out).toContain('159,722 eventos/hora');
    expect(out).toContain('3,833,333 eventos/dia');
  });

  it('reporta vazio quando nada foi ingerido — sem erro, sem invencao', () => {
    const empty: StatsReport = {
      archive: { files: 0, bytes: 0 },
      clickhouse: { tables: [], eventsRows: 0, eventsBytes: 0 },
      pipeline: {
        stages: [],
        doneHours: 0,
        doneRows: 0,
        doneWallSecs: 0,
        eventsPerSec: 0,
        firstTarget: null,
        lastTarget: null,
      },
      derived: { mbPerArchiveHour: 0, eventsPerHour: 0, eventsPerDay: 0, kbPerEvent: 0 },
    };
    const out = formatStatsReport(empty);
    expect(out).toContain('arquivos horarios: 0');
    expect(out).toContain('bytes baixados: 0 B');
    expect(out).toContain('— .. —');
  });
});
