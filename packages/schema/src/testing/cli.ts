/**
 * CLI do gerador de universo sintetico (GU-006, criterio 7).
 *
 *   pnpm --filter @gu/schema gen-synthetic [--stars N] [--out DIR] [--seed N] [--help]
 *
 * Escreve `manifest.json` + `tiles/0/0/0/0.bin` no diretorio de saida — um universo local
 * servivel por qualquer HTTP estatico, para o Squad Universo desenvolver sem esperar o
 * backfill do GH Archive.
 *
 * Disciplinas:
 * - Argumento invalido (desconhecido, sem valor, fora de faixa) -> usage no stderr e
 *   exit 1. `--help` -> usage no stdout e exit 0.
 * - Nada de `Math.random`/`Date.now` no caminho de dados: a seed vem do argumento
 *   (default `DEFAULT_SYNTHETIC_SEED`), e o `version` do manifest e `SYNTHETIC_VERSION`
 *   fixo — dois runs com a mesma seed produzem bytes identicos, por design.
 * - O resumo da saida declara estrelas geradas e bytes do tile: 1M pedido = 1M no tile
 *   (regra inviolavel #6, sem corte silencioso).
 */

import { existsSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import {
  DEFAULT_SYNTHETIC_SEED,
  generateSyntheticUniverse,
} from './synthetic.js';

/**
 * Resolve `--out` relativo contra a RAIZ do monorepo, nao contra o cwd.
 *
 * `pnpm --filter @gu/schema run ...` executa o script com cwd = `packages/schema`; sem esta
 * resolucao, o `--out ./tmp/universe` do aceite da task gravaria em
 * `packages/schema/tmp/universe` — fora de onde o dev olha (raiz do repo, onde o
 * `.gitignore` ja declara `tmp/`). Sobe de `cwd` ate achar `pnpm-workspace.yaml` (o marcador
 * do monorepo) e resolve o relativo contra esse diretorio; caminho absoluto passa direto;
 * sem marcador (CLI chamada fora do repo), cai no cwd.
 */
function resolveOutDir(out: string): string {
  if (isAbsolute(out)) return out;
  const dir = resolve(out);
  let cursor = process.cwd();
  for (;;) {
    if (existsSync(join(cursor, 'pnpm-workspace.yaml'))) {
      return resolve(cursor, out);
    }
    const parent = dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }
  return dir;
}

const USAGE = `uso: pnpm --filter @gu/schema gen-synthetic [opcoes]

Gera um universo sintetico (manifest + tile raiz) num diretorio local.

opcoes:
  --stars N   numero de estrelas a gerar (inteiro > 0). default: 100000
  --out DIR   diretorio de saida (criado recursivamente). default: ./tmp/universe
  --seed N    seed do PRNG (inteiro >= 0). default: ${DEFAULT_SYNTHETIC_SEED} (0x47554e49)
  --help      mostra esta ajuda e sai

exemplos:
  pnpm --filter @gu/schema gen-synthetic
  pnpm --filter @gu/schema gen-synthetic --stars 1000000 --out ./tmp/universe --seed 42`;

interface CliArgs {
  readonly stars: number;
  readonly out: string;
  readonly seed: number | undefined;
}

type ParsedArgs = { readonly kind: 'ok'; readonly args: CliArgs } | { readonly kind: 'error'; readonly message: string };

/** Le o valor do par `--chave valor`; argumento sem valor ou desconhecido e erro. */
function parseArgs(argv: readonly string[]): ParsedArgs {
  let stars: number | undefined;
  let out: string | undefined;
  let seed: number | undefined;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === undefined) break;
    const value = argv[i + 1];

    switch (arg) {
      case '--stars': {
        if (value === undefined) return { kind: 'error', message: `--stars exige um valor` };
        const parsed = Number(value);
        if (!/^\d+$/.test(value) || !Number.isSafeInteger(parsed) || parsed < 1) {
          return {
            kind: 'error',
            message: `--stars deve ser um inteiro positivo, recebido: ${JSON.stringify(value)}`,
          };
        }
        stars = parsed;
        i++;
        break;
      }
      case '--out': {
        if (value === undefined) return { kind: 'error', message: `--out exige um valor` };
        if (value.length === 0) return { kind: 'error', message: `--out nao pode ser vazio` };
        out = value;
        i++;
        break;
      }
      case '--seed': {
        if (value === undefined) return { kind: 'error', message: `--seed exige um valor` };
        const parsed = Number(value);
        // mulberry32 faz `seed >>> 0` na entrada: qualquer inteiro >= 0 vira um u32 valido.
        if (!/^\d+$/.test(value) || !Number.isSafeInteger(parsed) || parsed < 0) {
          return {
            kind: 'error',
            message: `--seed deve ser um inteiro >= 0, recebido: ${JSON.stringify(value)}`,
          };
        }
        seed = parsed;
        i++;
        break;
      }
      default:
        return { kind: 'error', message: `argumento desconhecido: ${JSON.stringify(arg)}` };
    }
  }

  return { kind: 'ok', args: { stars: stars ?? 100_000, out: out ?? './tmp/universe', seed } };
}

function main(): void {
  const argv = process.argv.slice(2);
  if (argv.includes('--help')) {
    process.stdout.write(`${USAGE}\n`);
    process.exit(0);
  }

  const parsed = parseArgs(argv);
  if (parsed.kind === 'error') {
    process.stderr.write(`erro: ${parsed.message}\n\n${USAGE}\n`);
    process.exit(1);
  }

  const { stars, out, seed } = parsed.args;
  const started = performance.now();
  const result = generateSyntheticUniverse({ stars, outDir: resolveOutDir(out), seed });
  const totalMs = performance.now() - started;

  const absoluteOut = resolve(result.dir);
  const manifestBytes = statSync(resolve(result.dir, 'manifest.json')).size;

  process.stdout.write(
    [
      `universo sintetico gravado em ${absoluteOut}`,
      `  estrelas:          ${result.stars.toLocaleString('en-US')} (sem corte — todas no tile)`,
      `  tile raiz:         tiles/0/0/0/0.bin (${result.tileBytes.toLocaleString('en-US')} bytes)`,
      `  manifest:          manifest.json (${manifestBytes.toLocaleString('en-US')} bytes)`,
      `  schema_version:    ${result.manifest.schema_version}`,
      `  cobertura lingu.:  ${result.manifest.meta.language_coverage_pct}%`,
      `  tempo:             ${totalMs.toFixed(0)} ms (geracao + escrita)`,
      `  seed:              ${seed ?? DEFAULT_SYNTHETIC_SEED}`,
      '',
    ].join('\n'),
  );
}

main();
