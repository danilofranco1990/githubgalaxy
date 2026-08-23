import { defineConfig } from 'vitest/config';

/**
 * jsdom: GU-801 testa fallback sem WebGL2 e montagem do <Canvas> via mock do R3F —
 * nenhum dos dois exige browser real; jsdom cobre o criterio 6 e o caminho feliz.
 * FPS real e medido so em GU-808 (Playwright headless); jsdom nao mede fps (criterio 7).
 */
export default defineConfig({
  test: {
    environment: 'jsdom',
    include: ['src/**/*.test.{ts,tsx}'],
    setupFiles: ['src/test-setup.ts'],
  },
});