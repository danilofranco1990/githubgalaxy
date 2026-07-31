#!/usr/bin/env node
/**
 * Guardas de estrutura do workspace (follow-ups do verify de GU-001, prazo=GU-008).
 * Roda no CI sem depender de node_modules.
 *
 *  1. Regra inviolavel #1 (CLAUDE.md): `apps/api` NAO existe. O ADR-20260728-hospedagem
 *     eliminou o servidor de aplicacao; o verify de GU-001 mediu que a mutacao que cria
 *     `apps/api` passava verde em tudo. Aqui morre.
 *  2. O workspace tem EXATAMENTE os 5 pacotes esperados: apps/{web},
 *     packages/{config,pipeline,schema,universe}. Mutacao 5 do verify de GU-001 removeu
 *     `apps/web` do escopo com exit 0; aqui morre.
 *  3. Toda dependencia interna `@gu/*` (em qualquer package.json do workspace, incluindo
 *     a raiz) e `workspace:*`/`workspace:^`/`workspace:~`. Mutacao 6 trocou por semver e
 *     so quebrou o install por acidente; aqui morre de forma explicita.
 *
 * Exit 0 = estrutura esperada. Exit 1 com a lista do que viola.
 */
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';

const root = fileURLToPath(new URL('..', import.meta.url));

const EXPECTED = {
  apps: ['web'],
  packages: ['config', 'pipeline', 'schema', 'universe'],
};

const errors = [];

/** Le texto e remove BOM (\uFEFF) — editores/scripts Windows gravam BOM em UTF-8. */
function readText(path) {
  return readFileSync(path, 'utf8').replace(/^\uFEFF/, '');
}

// 1. apps/api nao existe (regra inviolavel #1).
if (existsSync(join(root, 'apps', 'api'))) {
  errors.push('apps/api existe — regra inviolavel #1: nao ha servidor de aplicacao (ADR-20260728-hospedagem)');
}

// 2. Exatamente os 5 pacotes esperados.
for (const scope of ['apps', 'packages']) {
  const dir = join(root, scope);
  if (!existsSync(dir)) {
    errors.push(`${scope}/ nao existe`);
    continue;
  }
  const actual = readdirSync(dir)
    .filter((entry) => statSync(join(dir, entry)).isDirectory())
    .sort();
  const expected = [...EXPECTED[scope]].sort();
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    errors.push(
      `${scope}/ tem ${JSON.stringify(actual)} — esperado ${JSON.stringify(expected)} (mutacao 5 de GU-001: pacote removido do escopo passava verde)`,
    );
  }
}

// 3. Toda dependencia @gu/* e workspace:*.
const workspacePkgs = [
  join(root, 'package.json'),
  ...['apps', 'packages'].flatMap((scope) => EXPECTED[scope].map((name) => join(root, scope, name, 'package.json'))),
];
for (const pkgPath of workspacePkgs) {
  if (!existsSync(pkgPath)) {
    errors.push(`${pkgPath.replace(root, '.')} nao existe`);
    continue;
  }
  const pkg = JSON.parse(readText(pkgPath));
  for (const section of ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies']) {
    for (const [name, range] of Object.entries(pkg[section] ?? {})) {
      if (name.startsWith('@gu/') && !/^workspace:/.test(range)) {
        errors.push(`${pkgPath.replace(root, '.')}: ${section} ${name}@${range} — dep interna precisa ser workspace:*`);
      }
    }
  }
}

// 4. Scripts de gate presentes e NAO-vazios nos 5 pacotes do workspace.
// Motivo (medido nesta task): `pnpm --filter <pkg> <script>` SILENCIA pacote sem o
// script (exit 0, sem output). Se um PR removesse o script `lint` de um pacote, o passo
// de lint do CI passaria verde sem lintar nada — o mesmo buraco do "lint que so faz
// echo" condenado no verify de GU-001. Aqui a remocao morre. `test` so e exigido de
// @gu/schema (unico pacote com testes hoje; pipeline/universe/web ganham testes com as
// tasks deles e devem estender esta guarda).
const GATE_SCRIPTS = {
  '@gu/schema': ['lint', 'typecheck', 'test'],
  '@gu/config': ['lint', 'typecheck'],
  '@gu/pipeline': ['lint', 'typecheck'],
  '@gu/universe': ['lint', 'typecheck'],
  web: ['lint', 'typecheck'],
};
for (const pkgPath of workspacePkgs.slice(1)) {
  const pkg = JSON.parse(readText(pkgPath));
  const expected = GATE_SCRIPTS[pkg.name];
  if (!expected) {
    errors.push(`${pkgPath.replace(root, '.')}: pacote ${pkg.name} fora do mapa de scripts de gate`);
    continue;
  }
  for (const script of expected) {
    const value = pkg.scripts?.[script];
    if (typeof value !== 'string' || value.trim() === '') {
      errors.push(`${pkgPath.replace(root, '.')}: script '${script}' ausente ou vazio — pnpm silenciaria o gate no --filter`);
    }
  }
}

if (errors.length > 0) {
  console.error('FALHA nas guardas de workspace:');
  for (const err of errors) console.error(`  - ${err}`);
  process.exit(1);
}

console.log('OK: workspace com estrutura esperada — sem apps/api, 5 pacotes, deps internas em workspace:*.');
