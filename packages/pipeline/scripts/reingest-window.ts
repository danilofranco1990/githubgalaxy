// Re-carga de uma janela de horas do GH Archive SEM re-download (GU-109).
//
// O downloader do orquestrador nao reusa arquivos locais; a re-carga da janela
// do formato novo (>= 2025-11) nao deve re-baixar ~14 GiB. Este script usa o
// loader REAL (`loadHourFile`) direto sobre os arquivos ja retidos em
// `data/gharchive/<target>.json.gz` (mesma nomenclatura do orquestrador).
//
//   pnpm --filter @gu/pipeline exec tsx scripts/reingest-window.ts \
//     --from AAAA-MM-DD --to AAAA-MM-DD [--data-dir <dir>]
//
// Retomabilidade/idempotencia sao as do loader (GU-103): hora com checkpoint
// 'done' em pipeline_runs e pulada (nao reescreve cobertura); hora parcial e
// reparada (DELETE da hora + reinsercao). Interromper e retomar nunca duplica.
// Arquivo ausente e GAP honesto: loga e segue (lacunas conhecidas do Archive).
//
// Ao final: log resumo (horas carregadas, gaps, cobertura de commits) e, se a
// MV mv_dev_totals existir no banco, refreshDevTotals (GU-107) para recomputar
// os totais correntes sobre a janela reingerida.

import { createClient, type ClickHouseClient } from '@clickhouse/client';
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Pool } from 'pg';
import { refreshDevTotals } from '../src/aggregate/totals.js';
import { pgConfigFromEnv } from '../src/db/migrate.js';
import { clickhouseConfigFromEnv, hourTarget, loadHourFile } from '../src/ingest/loader.js';

/** Uma hora = 3.600.000 ms. */
const HOUR_MS = 3600_000;

interface ReingestArgs {
  from: Date;
  to: Date;
  dataDir: string;
}

function parseArgs(argv: readonly string[]): ReingestArgs {
  let from: string | undefined;
  let to: string | undefined;
  let dataDir: string | undefined;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const value = argv[i + 1];
    switch (arg) {
      case '--from': {
        if (value === undefined) throw new RangeError('--from exige um valor (AAAA-MM-DD)');
        validateDateArg('--from', value);
        from = value;
        i += 1;
        break;
      }
      case '--to': {
        if (value === undefined) throw new RangeError('--to exige um valor (AAAA-MM-DD)');
        validateDateArg('--to', value);
        to = value;
        i += 1;
        break;
      }
      case '--data-dir': {
        if (value === undefined) throw new RangeError('--data-dir exige um valor');
        dataDir = value;
        i += 1;
        break;
      }
      default:
        throw new RangeError(`argumento desconhecido: ${JSON.stringify(arg)}`);
    }
  }
  if (from === undefined || to === undefined) {
    throw new RangeError('--from e --to sao obrigatorios (AAAA-MM-DD, UTC)');
  }
  const fromDate = parseDateArg(from);
  const toDate = parseDateArg(to);
  if (fromDate.getTime() > toDate.getTime()) {
    throw new RangeError(`--from (${from}) depois de --to (${to})`);
  }
  return { from: fromDate, to: toDate, dataDir: dataDir ?? resolveDataDir() };
}

function validateDateArg(flag: string, value: string): void {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    throw new RangeError(`${flag} deve ser AAAA-MM-DD, recebido: ${JSON.stringify(value)}`);
  }
  const parts = value.split('-').map((part) => Number(part));
  const year = parts[0] ?? 0;
  const month = parts[1] ?? 0;
  const day = parts[2] ?? 0;
  const date = new Date(Date.UTC(year, month - 1, day));
  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day
  ) {
    throw new RangeError(`${flag} nao e uma data valida: ${JSON.stringify(value)}`);
  }
}

/** 'AAAA-MM-DD' -> meia-noite UTC. O valor ja foi validado em parseArgs. */
function parseDateArg(value: string): Date {
  const parts = value.split('-').map((part) => Number(part));
  return new Date(Date.UTC(parts[0] ?? 0, (parts[1] ?? 0) - 1, parts[2] ?? 0));
}

/**
 * dataDir default: './data/gharchive' resolvido contra a RAIZ do monorepo.
 * Mesma logica de resolveDataDir do cli.ts (subir ate pnpm-workspace.yaml) —
 * replicada aqui para o script rodar com cwd = packages/pipeline sem importar
 * do cli (que e CLI, nao biblioteca).
 */
function resolveDataDir(): string {
  let cursor = process.cwd();
  for (;;) {
    if (existsSync(join(cursor, 'pnpm-workspace.yaml'))) {
      return join(cursor, 'data', 'gharchive');
    }
    const parent = dirname(cursor);
    if (parent === cursor) {
      break;
    }
    cursor = parent;
  }
  return resolve('data', 'gharchive');
}

async function mvDevTotalsExists(clickhouse: ClickHouseClient): Promise<boolean> {
  const result = await clickhouse.query({
    query:
      `SELECT count() AS c FROM system.tables ` +
      `WHERE database = currentDatabase() AND name = 'mv_dev_totals'`,
    format: 'JSONEachRow',
  });
  const rows = await result.json<{ c: string }>();
  const count = Number(rows[0]?.c ?? '0');
  return Number.isFinite(count) && count > 0;
}

async function run(argv: readonly string[]): Promise<void> {
  const args = parseArgs(argv);
  const log = (message: string): void => console.log(`[reingest] ${message}`);
  const startedAt = Date.now();

  const pool = new Pool({ ...pgConfigFromEnv(), max: 4 });
  const clickhouse = createClient(clickhouseConfigFromEnv());
  try {
    log(
      `janela ${args.from.toISOString().slice(0, 10)}..${args.to.toISOString().slice(0, 10)} ` +
        `| dataDir: ${args.dataDir}`,
    );

    let hoursLoaded = 0;
    let hoursSkipped = 0;
    let hoursGap = 0;
    let pushesTotal = 0;
    let pushesWithoutCount = 0;
    let inserted = 0;

    // Do inicio do dia `from` ao fim do dia `to` (23h UTC), inclusive.
    const end = new Date(
      Date.UTC(
        args.to.getUTCFullYear(),
        args.to.getUTCMonth(),
        args.to.getUTCDate(),
        23,
      ),
    );
    for (let t = args.from.getTime(); t <= end.getTime(); t += HOUR_MS) {
      const hour = new Date(t);
      const target = hourTarget(hour);
      const filePath = join(args.dataDir, `${target}.json.gz`);
      if (!existsSync(filePath)) {
        log(`hora ${target}: GAP (arquivo local ausente) — seguindo`);
        hoursGap += 1;
        continue;
      }
      const result = await loadHourFile(filePath, hour, { clickhouse, pool, log });
      if (result.skipped) {
        hoursSkipped += 1;
        continue;
      }
      hoursLoaded += 1;
      pushesTotal += result.pushesTotal;
      pushesWithoutCount += result.pushesWithoutCount;
      inserted += result.inserted;
    }

    const elapsedSec = ((Date.now() - startedAt) / 1000).toFixed(1);
    log(
      `resumo: ${hoursLoaded} horas carregadas, ${hoursSkipped} puladas (checkpoint done), ` +
        `${hoursGap} gaps, ${inserted} linhas inseridas, pushes=${pushesTotal}, ` +
        `pushes sem contagem=${pushesWithoutCount} (ADR-20260802: metrica de commits ` +
        `indisponivel para estes eventos), duracao=${elapsedSec}s`,
    );

    // mv_dev_totals (GU-107) e refresh por EXCHANGE TABLES: apos uma janela
    // reingerida, os totais correntes derivam das MVs irmais e ficam defasados.
    // Se a MV existir, recomputa; senao loga e segue (banco de testes, honesto).
    if (await mvDevTotalsExists(clickhouse)) {
      await refreshDevTotals(clickhouse, log);
    } else {
      log('mv_dev_totals nao existe neste banco — refresh de totais pulado');
    }
  } finally {
    await pool.end();
    clickhouse.close();
  }
}

const isMain = resolve(process.argv[1] ?? '') === fileURLToPath(import.meta.url);
if (isMain) {
  void run(process.argv.slice(2)).catch((error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    if (error instanceof RangeError) {
      console.error(`erro: ${message}`);
    } else {
      console.error(`erro fatal: ${message}`);
    }
    process.exitCode = 1;
  });
}
