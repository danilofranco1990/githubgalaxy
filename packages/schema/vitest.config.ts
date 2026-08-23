import { defineConfig } from 'vitest/config';

/**
 * Config minima: so o necessario para `vitest run` achar os testes deste pacote. Sem
 * coverage, sem UI, sem jsdom — nada disso e usado por GU-003. `vitest run` (nao `vitest`)
 * no script `test` para nao entrar em modo watch em CI/`pnpm -r test`.
 */
export default defineConfig({
  test: {
    include: ['src/**/*.test.ts'],
  },
});
