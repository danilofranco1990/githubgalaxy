/**
 * Config ESLint compartilhada do monorepo (ADR-20260728-monorepo-pnpm-typescript:
 * "packages/config — tsconfig/eslint compartilhados").
 *
 * ESLint 9 (flat config) + typescript-eslint 8. Presets SEM type-aware linting: o
 * `recommended` do plugin nao exige `projectService`/`tsconfigRootDir` por pacote, entao
 * esta base funciona em qualquer pacote sem apontar para tsconfig nenhum — e e o nivel
 * que o acceptance de GU-008 pede ("recomended do typescript-eslint, sem regras
 * inventadas de estilo — nada de prettier").
 *
 * Os imports abaixo ('@eslint/js', 'typescript-eslint') sao resolvidos a partir de
 * `packages/config/node_modules` — por isso estes pacotes sao dependencias (nao
 * devDependencies) deste pacote: quando o eslint de qualquer outro pacote carrega esta
 * base via `@gu/config/eslint`, os plugins ja vêm resolvidos.
 */
import js from '@eslint/js';
import tseslint from 'typescript-eslint';

export default tseslint.config(
  {
    ignores: ['**/node_modules/**', '**/dist/**', '**/coverage/**', '**/.next/**', '**/out/**'],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    rules: {
      // Escotilha padrao do typescript-eslint para sondas intencionais: nomes com `_`
      // (variaveis e variaveis de catch usadas SO em posicao de tipo, como as do
      // strictness-guard) sao ignoradas pelo no-unused-vars. Nao e regra de estilo
      // inventada — e o comportamento documentado da propria regra.
      '@typescript-eslint/no-unused-vars': [
        'error',
        { varsIgnorePattern: '^_', caughtErrorsIgnorePattern: '^_' },
      ],
    },
  },
);
