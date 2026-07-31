#!/usr/bin/env node
/**
 * Valida que `@gu/schema` compila isolado (criterio 6 de GU-008) e que o contrato nao
 * depende de nenhum outro pacote do monorepo.
 *
 * Tres verificacoes, todas sem depender de node_modules:
 *  1. `dependencies`/`devDependencies`/`peerDependencies` do package.json do schema nao
 *     podem conter NENHUM `@gu/*` exceto `@gu/config` — permitido e documentado porque
 *     `@gu/config` so carrega tsconfig/eslint compartilhados (ADR-monorepo), nunca codigo
 *     de dominio; o codigo do contrato nao pode depender do codigo de outro pacote.
 *  2. Nenhum arquivo em `packages/schema/src/` importa de `@gu/*` (o typecheck isolado
 *     tambem pegaria — modulo nao instalado nao resolve —, mas este grep roda sem
 *     node_modules e da a mensagem de erro certa).
 *  3. `packages/schema/tsconfig.json` continua estendendo `@gu/config/tsconfig.base.json`.
 *     E o fechamento da mutacao 4 do verify de GU-001: remover o `extends` deixa o pacote
 *     compilar com os defaults do tsc (verde); aqui o CI fica vermelho, e o tsconfig base
 *     referenciado precisa existir (nada de cheque vacuo).
 *
 * Exit 0 = contrato isolado. Exit 1 com a lista do que viola.
 */
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';

const root = fileURLToPath(new URL('..', import.meta.url));
const schemaDir = join(root, 'packages', 'schema');
const baseTsconfigPath = join(root, 'packages', 'config', 'tsconfig.base.json');

const errors = [];

/** Le texto e remove BOM (\uFEFF) — editores/scripts Windows gravam BOM em UTF-8. */
function readText(path) {
  return readFileSync(path, 'utf8').replace(/^\uFEFF/, '');
}

// 1. Dependencias do schema: nenhuma @gu/* fora de @gu/config.
const pkg = JSON.parse(readText(join(schemaDir, 'package.json')));
for (const section of ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies']) {
  for (const [name, range] of Object.entries(pkg[section] ?? {})) {
    if (name.startsWith('@gu/') && name !== '@gu/config') {
      errors.push(
        `package.json: ${section} declara ${name}@${range} — @gu/schema so pode depender de @gu/config (tsconfig/eslint-only)`,
      );
    }
  }
}

// 2. Imports de @gu/* em src/ (import default/named/naked e dynamic import).
const importRe = /(?:from\s*|import\s*\(\s*)['"](@gu\/[^'"]+)['"]/g;
function walk(dir, files) {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      walk(full, files);
    } else if (full.endsWith('.ts') || full.endsWith('.mts') || full.endsWith('.cts')) {
      files.push(full);
    }
  }
}
const srcFiles = [];
walk(join(schemaDir, 'src'), srcFiles);
for (const file of srcFiles) {
  const content = readText(file);
  for (const match of content.matchAll(importRe)) {
    errors.push(`${file.replace(root, '.')}: importa de ${match[1]} — src do schema nao pode importar de outro pacote`);
  }
}

// 3. tsconfig extends a base compartilhada, e a base existe.
const tsconfig = JSON.parse(readText(join(schemaDir, 'tsconfig.json')));
if (tsconfig.extends !== '@gu/config/tsconfig.base.json') {
  errors.push(
    `tsconfig.json: extends deve ser '@gu/config/tsconfig.base.json' (recebido: ${JSON.stringify(tsconfig.extends)})`,
  );
}
if (!existsSync(baseTsconfigPath)) {
  errors.push(`tsconfig base referenciado nao existe: ${baseTsconfigPath}`);
}

if (errors.length > 0) {
  console.error('FALHA: @gu/schema nao esta isolado como contrato:');
  for (const err of errors) console.error(`  - ${err}`);
  process.exit(1);
}

console.log('OK: @gu/schema isolado — deps (so @gu/config, tsconfig-only), src sem imports @gu/*, extends presente.');
