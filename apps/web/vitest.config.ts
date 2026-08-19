import { defineConfig } from 'vitest/config';

/**
 * Config minima, mesmo padrao dos pacotes irmaos: so o necessario para `vitest run`
 * achar os testes deste pacote. Sem coverage, sem jsdom — nada disso e usado por GU-703.
 */
export default defineConfig({
  test: {
    include: ['src/**/*.test.ts'],
  },
});
