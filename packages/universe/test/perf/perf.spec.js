#!/usr/bin/env node
/**
 * GU-808 — Performance budget as automated test.
 *
 * Standalone Node.js script using Playwright to open a synthetic universe
 * of 5M stars and measure performance metrics.
 *
 * GATE: fails if avg fps < 50 or p1 < 30 at 1080p on CI reference machine.
 *
 * Usage: node test/perf/perf.spec.js
 * Or via: pnpm --filter @gu/universe test:perf
 */

import { chromium } from 'playwright';
import { writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));

// ---------------------------------------------------------------------------
// Gates — what constitutes a pass
// ---------------------------------------------------------------------------
const GATES = {
  /** Minimum average FPS over the scripted camera path. */
  fpsAvgMin: 50,
  /** Minimum p1 (worst 1%) FPS — prevents silent stutter. */
  fpsP1Min: 30,
};

// ---------------------------------------------------------------------------
// Performance result type
// ---------------------------------------------------------------------------
/** @typedef {{ status: string; bootTimeMs: number; fpsAvg: number; fpsP1: number; fpsSamples: number; jsMemoryPeakMB: number; gpuMemoryEstimateMB: number; drawCallsPerFrame: number; totalFrames: number; }} PerfResult */

// ---------------------------------------------------------------------------
// Run the performance test
// ---------------------------------------------------------------------------
async function runPerfTest() {
  console.log('[GU-808] Launching headless Chromium with WebGL2...');
  const browser = await chromium.launch({
    headless: true,
    args: [
      '--use-gl=angle',
      '--use-angle=swiftshader',
      '--enable-webgl2-compute-context',
      '--disable-gpu-sandbox',
    ],
  });

  const context = await browser.newContext({
    viewport: { width: 1920, height: 1080 },
    deviceScaleFactor: 1,
  });

  const page = await context.newPage();

  // Navigate to the synthetic universe HTML
  const htmlPath = join(__dirname, 'synthetic-universe.html');
  const fileUrl = `file:///${htmlPath.replace(/\\/g, '/')}`;
  console.log(`[GU-808] Loading ${fileUrl}`);

  await page.goto(fileUrl, { waitUntil: 'domcontentloaded' });

  // Wait for the renderer to boot
  console.log('[GU-808] Waiting for boot...');
  await page.waitForFunction(() => {
    const perf = /** @type {any} */ (window).__PERF__;
    return perf && perf.status !== 'booting';
  }, { timeout: 30_000 });

  console.log('[GU-808] Boot complete, running camera path (10s)...');

  // Wait for completion
  await page.waitForFunction(() => {
    const perf = /** @type {any} */ (window).__PERF__;
    return perf && perf.status === 'done';
  }, { timeout: 60_000 });

  // Extract results
  const result = /** @type {PerfResult} */ (await page.evaluate(() => {
    const perf = /** @type {any} */ (window).__PERF__;
    return {
      status: perf.status,
      bootTimeMs: perf.bootTimeMs,
      fpsAvg: perf.fpsAvg,
      fpsP1: perf.fpsP1,
      fpsSamples: perf.fpsSamples,
      jsMemoryPeakMB: perf.jsMemoryPeakMB,
      gpuMemoryEstimateMB: perf.gpuMemoryEstimateMB,
      drawCallsPerFrame: perf.drawCallsPerFrame,
      totalFrames: perf.totalFrames,
    };
  }));

  await browser.close();
  return result;
}

// ---------------------------------------------------------------------------
// Write results to disk for versioning
// ---------------------------------------------------------------------------
function writeResults(result, outputDir) {
  mkdirSync(outputDir, { recursive: true });

  // JSON result
  const jsonPath = join(outputDir, 'perf-results.json');
  writeFileSync(jsonPath, JSON.stringify(result, null, 2), 'utf-8');
  console.log(`[GU-808] Results written to ${jsonPath}`);

  // Human-readable summary
  const summaryLines = [
    '# GU-808 — Performance Budget Results',
    '',
    '| Metric | Value | Gate | Status |',
    '|--------|-------|------|--------|',
    `| FPS avg | ${result.fpsAvg} | >= ${GATES.fpsAvgMin} | ${result.fpsAvg >= GATES.fpsAvgMin ? 'PASS' : 'FAIL'} |`,
    `| FPS p1 (worst 1%) | ${result.fpsP1} | >= ${GATES.fpsP1Min} | ${result.fpsP1 >= GATES.fpsP1Min ? 'PASS' : 'FAIL'} |`,
    `| Boot time | ${result.bootTimeMs}ms | — | — |`,
    `| JS memory peak | ${result.jsMemoryPeakMB}MB | — | — |`,
    `| GPU memory est. | ${result.gpuMemoryEstimateMB}MB | — | — |`,
    `| Draw calls/frame | ${result.drawCallsPerFrame} | — | — |`,
    `| Total frames | ${result.totalFrames} | — | — |`,
    `| FPS samples | ${result.fpsSamples} | — | — |`,
    '',
    `* Generated: ${new Date().toISOString()} *`,
  ];
  const summaryPath = join(outputDir, 'perf-summary.md');
  writeFileSync(summaryPath, summaryLines.join('\n'), 'utf-8');
  console.log(`[GU-808] Summary written to ${summaryPath}`);
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------
async function main() {
  const result = await runPerfTest();

  console.log('');
  console.log('[GU-808] ═══════════════════════════════════════');
  console.log(`[GU-808] FPS avg:   ${result.fpsAvg}`);
  console.log(`[GU-808] FPS p1:    ${result.fpsP1}`);
  console.log(`[GU-808] Boot:      ${result.bootTimeMs}ms`);
  console.log(`[GU-808] JS peak:   ${result.jsMemoryPeakMB}MB`);
  console.log(`[GU-808] GPU est:   ${result.gpuMemoryEstimateMB}MB`);
  console.log(`[GU-808] Draw calls: ${result.drawCallsPerFrame}`);
  console.log(`[GU-808] Frames:    ${result.totalFrames}`);
  console.log('[GU-808] ═══════════════════════════════════════');
  console.log('');

  // Write results for versioning
  const outputDir = join(
    __dirname,
    '..', '..', '..', 'docs', 'progress', 'github-universe', 'GU-808', 'outputs',
  );
  writeResults(result, outputDir);

  // Gate check
  const fpsAvgPass = result.fpsAvg >= GATES.fpsAvgMin;
  const fpsP1Pass = result.fpsP1 >= GATES.fpsP1Min;

  if (!fpsAvgPass || !fpsP1Pass) {
    console.error(`[GU-808] FAIL — fps avg ${result.fpsAvg} < ${GATES.fpsAvgMin} or p1 ${result.fpsP1} < ${GATES.fpsP1Min}`);
    process.exit(1);
  }

  console.log('[GU-808] PASS — all gates satisfied');
}

main().catch((err) => {
  console.error('[GU-808] ERROR:', err);
  process.exit(1);
});
