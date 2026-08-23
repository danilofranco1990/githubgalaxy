// Relatorio de stats da ingestao (GU-108): mede o que o gate financeiro do
// projeto precisa ANTES de liberar o backfill completo.
//
//   pnpm pipeline stats --report
//
// Mede de fontes reais (nada e estimado no relatorio — a extrapolacao para a
// janela completa fica em cost-projection.md, analise de quem executa):
//
//   * GH Archive local (data/gharchive): bytes baixados e contagem de arquivos
//     — a fatia de arquivos horarios que o pipeline tem em disco;
//   * ClickHouse: linhas e bytes em disco (system.parts, partes ativas, DEPOIS
//     dos merges) de events_raw e das 4 MVs — a medicao do criterio 1 e so
//     honesta com merges ja rodados (disco "frio");
//   * Postgres: pipeline_runs por status, soma de linhas, parede de tempo de
//     carga (soma de finished_at - started_at das horas 'done') e taxa de
//     eventos/s derivada — tempo de parse+insert real, sem download;
//   * Derivadas: MB/hora medio do archive, eventos/hora, MB por evento.
//
// Decisoes:
//   * O relatorio NAO computa o custo mensal projetado — a projecao depende do
//     teto do owner (criterio 4 de GU-108) e mora em cost-projection.md.
//   * `count()` de events_raw varre as marcas da particao (segundos em 100M+)
//     — aceitavel para um comando de relatorio, nunca para runtime.
//   * Horas com checkpoint 'error' contam na parede de tempo do dia em que
//     falharam? NAO: so horas 'done' entram (falha nao e carga concluida).

import type { ClickHouseClient } from '@clickhouse/client';
import { promises as fs } from 'node:fs';
import { join } from 'node:path';
import type { Pool } from 'pg';
import { INGEST_STAGE } from './loader.js';

export interface StatsArgs {
  report: boolean;
}

/** Parse dos argumentos do subcomando stats. Apenas --report existe hoje. */
export function parseStatsArgs(argv: readonly string[]): StatsArgs {
  if (argv.length === 0) {
    throw new RangeError(`stats exige um modo: 'stats --report'`);
  }
  for (const arg of argv) {
    if (arg !== '--report') {
      throw new RangeError(`argumento desconhecido para stats: ${JSON.stringify(arg)} (esperado --report)`);
    }
  }
  return { report: true };
}

export interface PipelineStats {
  status: string;
  count: number;
  rows: number;
  wallSecs: number;
}

export interface StatsReport {
  archive: { files: number; bytes: number };
  clickhouse: {
    tables: { name: string; rows: number; bytes: number }[];
    eventsRows: number;
    eventsBytes: number;
  };
  pipeline: {
    stages: PipelineStats[];
    doneHours: number;
    doneRows: number;
    doneWallSecs: number;
    eventsPerSec: number;
    firstTarget: string | null;
    lastTarget: string | null;
  };
  derived: {
    mbPerArchiveHour: number;
    eventsPerHour: number;
    eventsPerDay: number;
    kbPerEvent: number;
  };
}

interface PipelineRowDb {
  status: string;
  count: string;
  rows: string;
  wall_secs: string;
}

interface ClickHouseTableRow {
  name: string;
  rows: string;
  bytes: string;
}

/** Soma do tamanho dos arquivos horarios do GH Archive em dataDir. */
export async function collectArchiveStats(dataDir: string): Promise<{ files: number; bytes: number }> {
  try {
    const entries = await fs.readdir(dataDir);
    let bytes = 0;
    let files = 0;
    for (const entry of entries) {
      if (!entry.endsWith('.json.gz')) {
        continue;
      }
      const stat = await fs.stat(join(dataDir, entry));
      bytes += stat.size;
      files += 1;
    }
    return { files, bytes };
  } catch {
    // dataDir ausente = nada baixado ainda — relatorio honesto, nao erro.
    return { files: 0, bytes: 0 };
  }
}

/**
 * Coleta as metricas reais. `pool` e o Postgres (pipeline_runs); `clickhouse`
 * aponta para o banco de dados do ambiente (default no dev local).
 */
export async function collectStats(
  clickhouse: ClickHouseClient,
  pool: Pool,
  dataDir: string,
): Promise<StatsReport> {
  const archive = await collectArchiveStats(dataDir);

  const chTablesResult = await clickhouse.query({
    query: `SELECT
        t.name AS name,
        coalesce(sum(p.rows), 0) AS rows,
        coalesce(sum(p.bytes_on_disk), 0) AS bytes
      FROM system.tables AS t
      LEFT JOIN system.parts AS p
        ON p.database = t.database AND p.table = t.name AND p.active = 1
      WHERE t.database = currentDatabase()
      GROUP BY t.name
      HAVING sum(p.rows) > 0 OR sum(p.bytes_on_disk) > 0
      ORDER BY sum(p.bytes_on_disk) DESC`,
    format: 'JSONEachRow',
  });
  // As MVs guardam dados na tabela interna '.inner_id.<uuid>'; mapeia de volta
  // para o nome da MV para o relatorio falar a lingua do operador.
  const mvResult = await clickhouse.query({
    query: `SELECT name, toString(uuid) AS uuid
      FROM system.tables
      WHERE database = currentDatabase() AND engine = 'MaterializedView'`,
    format: 'JSONEachRow',
  });
  const mvRows = await mvResult.json<{ name: string; uuid: string }>();
  const mvNameByInner = new Map(mvRows.map((row) => [`.inner_id.${row.uuid}`, row.name]));
  const chRows = await chTablesResult.json<ClickHouseTableRow>();
  const tables = chRows.map((row) => ({
    name: mvNameByInner.get(row.name) ?? row.name,
    rows: Number(row.rows),
    bytes: Number(row.bytes),
  }));
  const eventsRow = tables.find((table) => table.name === 'events_raw');
  const eventsBytes = eventsRow?.bytes ?? 0;

  const chCountResult = await clickhouse.query({
    query: 'SELECT count() AS n FROM events_raw',
    format: 'JSONEachRow',
  });
  const countRows = await chCountResult.json<{ n: string }>();
  const realEventsRows = Number(countRows[0]?.n ?? 0);

  const pgResult = await pool.query<PipelineRowDb>(
    `SELECT
       status,
       count(*) AS count,
       coalesce(sum(rows), 0) AS rows,
       coalesce(sum(EXTRACT(EPOCH FROM (finished_at - started_at))), 0) AS wall_secs
     FROM pipeline_runs
     WHERE stage = $1
     GROUP BY status
     ORDER BY status`,
    [INGEST_STAGE],
  );
  const stages = pgResult.rows.map((row) => ({
    status: row.status,
    count: Number(row.count),
    rows: Number(row.rows),
    wallSecs: Number(row.wall_secs),
  }));
  const done = stages.find((stage) => stage.status === 'done');
  const doneHours = done?.count ?? 0;
  const doneRows = done?.rows ?? 0;
  const doneWallSecs = done?.wallSecs ?? 0;

  const boundsResult = await pool.query<{ first: string | null; last: string | null }>(
    `SELECT min(target) AS first, max(target) AS last
     FROM pipeline_runs
     WHERE stage = $1 AND status = 'done'`,
    [INGEST_STAGE],
  );
  const bounds = boundsResult.rows[0];

  const mbPerArchiveHour = archive.files > 0 ? archive.bytes / archive.files / (1024 * 1024) : 0;
  const eventsPerHour = doneHours > 0 ? realEventsRows / doneHours : 0;
  const eventsPerDay = eventsPerHour * 24;
  const kbPerEvent = realEventsRows > 0 ? archive.bytes / realEventsRows / 1024 : 0;

  return {
    archive,
    clickhouse: { tables, eventsRows: realEventsRows, eventsBytes },
    pipeline: {
      stages,
      doneHours,
      doneRows,
      doneWallSecs,
      eventsPerSec: doneWallSecs > 0 ? realEventsRows / doneWallSecs : 0,
      firstTarget: bounds?.first ?? null,
      lastTarget: bounds?.last ?? null,
    },
    derived: { mbPerArchiveHour, eventsPerHour, eventsPerDay, kbPerEvent },
  };
}

function formatBytes(bytes: number): string {
  if (bytes >= 1024 * 1024 * 1024) {
    return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GiB`;
  }
  if (bytes >= 1024 * 1024) {
    return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
  }
  if (bytes >= 1024) {
    return `${(bytes / 1024).toFixed(1)} KiB`;
  }
  return `${bytes} B`;
}

function formatRate(perSec: number): string {
  return perSec >= 1000 ? `${(perSec / 1000).toFixed(1)}k` : perSec.toFixed(1);
}

/** Renderiza o relatorio em texto plano (sem dependencias). */
export function formatStatsReport(report: StatsReport): string {
  const lines: string[] = [];
  lines.push('=== relatorio de stats da ingestao (GU-108) ===');
  lines.push('GH Archive local (data/gharchive):');
  lines.push(`  arquivos horarios: ${report.archive.files}`);
  lines.push(`  bytes baixados: ${formatBytes(report.archive.bytes)}`);
  lines.push('ClickHouse (disco real, system.parts, partes ativas):');
  for (const table of report.clickhouse.tables) {
    lines.push(
      `  ${table.name.padEnd(32)} ${table.rows.toLocaleString('en-US').padStart(14)} linhas  ${formatBytes(table.bytes)}`,
    );
  }
  lines.push(`  events_raw (count() real): ${report.clickhouse.eventsRows.toLocaleString('en-US')}`);
  lines.push('Postgres (pipeline_runs, stage=ingest):');
  for (const stage of report.pipeline.stages) {
    lines.push(
      `  status ${stage.status.padEnd(7)}: ${stage.count} horas | ${stage.rows.toLocaleString('en-US')} linhas | ` +
        `${stage.wallSecs.toFixed(1)} s de parede`,
    );
  }
  lines.push(`  horas done: ${report.pipeline.doneHours}`);
  lines.push(`  linhas done: ${report.pipeline.doneRows.toLocaleString('en-US')}`);
  lines.push(`  parede de carga (done): ${report.pipeline.doneWallSecs.toFixed(1)} s`);
  lines.push(`  taxa: ${formatRate(report.pipeline.eventsPerSec)} eventos/s (parse+insert, sem download)`);
  lines.push(`  janela: ${report.pipeline.firstTarget ?? '—'} .. ${report.pipeline.lastTarget ?? '—'}`);
  lines.push('Derivadas:');
  lines.push(`  ${report.derived.mbPerArchiveHour.toFixed(1)} MB/hora medio no archive`);
  lines.push(
    `  ${Math.round(report.derived.eventsPerHour).toLocaleString('en-US')} eventos/hora | ` +
      `${Math.round(report.derived.eventsPerDay).toLocaleString('en-US')} eventos/dia`,
  );
  lines.push(`  ${report.derived.kbPerEvent.toFixed(2)} KiB de archive por evento`);
  return lines.join('\n');
}
