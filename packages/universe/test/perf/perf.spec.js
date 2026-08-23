#!/usr/bin/env node
/**
 * GU-808 — two-tier Playwright/WebGL performance harness.
 *
 * `smoke` runs with SwiftShader on ordinary PR runners and validates the full
 * instrumentation contract without pretending software-rendered FPS is a GPU baseline.
 * `reference` renders the production visibility budget on a pinned hardware runner and
 * enforces avg >= 50 FPS and p1 >= 30 FPS at 1920x1080.
 */

import { mkdirSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import {
  REFERENCE_BUDGET,
  computeFps,
  evaluateBudget,
  isSoftwareRenderer,
} from './perf-budget.js';

const currentDirectory = dirname(fileURLToPath(import.meta.url));
const TILE_CAPACITY = 8192;

const PROFILES = Object.freeze({
  smoke: Object.freeze({
    name: 'smoke',
    starsLoaded: 5_000_000,
    starsVisible: 8_192,
    durationMs: 8_000,
    warmupFrames: 10,
    width: 1280,
    height: 720,
    enforceHardwareBudget: false,
    forceSoftwareRenderer: true,
  }),
  reference: Object.freeze({
    name: 'reference',
    starsLoaded: 5_000_000,
    starsVisible: 500_000,
    durationMs: 30_000,
    warmupFrames: 30,
    width: 1920,
    height: 1080,
    enforceHardwareBudget: true,
    forceSoftwareRenderer: false,
  }),
});

function parseProfile() {
  const profileFlag = process.argv.indexOf('--profile');
  const profileName = profileFlag >= 0 ? process.argv[profileFlag + 1] : 'reference';
  const profile = PROFILES[profileName];
  if (!profile) throw new Error(`Unknown GU-808 profile: ${profileName ?? '<missing>'}`);
  return profile;
}

async function serveUniversePackage() {
  const packageRoot = resolve(currentDirectory, '..', '..');
  const server = createServer(async (request, response) => {
    const pathname = decodeURIComponent(new URL(request.url ?? '/', 'http://localhost').pathname);
    const filePath = resolve(packageRoot, `.${pathname}`);
    const relativePath = relative(packageRoot, filePath);
    if (relativePath.startsWith('..') || isAbsolute(relativePath)) {
      response.writeHead(403).end();
      return;
    }

    try {
      const contentType = pathname.endsWith('.js')
        ? 'text/javascript'
        : pathname.endsWith('.html')
          ? 'text/html'
          : 'application/octet-stream';
      response.writeHead(200, { 'content-type': contentType });
      response.end(await readFile(filePath));
    } catch {
      if (!response.headersSent) response.writeHead(404);
      response.end();
    }
  });

  await new Promise((resolveListening, rejectListening) => {
    server.once('error', rejectListening);
    server.listen(0, '127.0.0.1', resolveListening);
  });

  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Could not start local perf server');
  return {
    url: `http://127.0.0.1:${address.port}`,
    close: () => new Promise((resolveClose, rejectClose) => {
      server.close((error) => error ? rejectClose(error) : resolveClose());
    }),
  };
}

function chromiumArgs(profile) {
  if (profile.forceSoftwareRenderer) {
    return ['--use-gl=angle', '--use-angle=swiftshader', '--disable-gpu-sandbox'];
  }
  return ['--use-gl=angle', '--enable-gpu', '--ignore-gpu-blocklist', '--disable-gpu-sandbox'];
}

async function runBenchmark(profile) {
  const server = await serveUniversePackage();
  let browser;

  try {
    console.log(`[GU-808] Launching Chromium profile=${profile.name}...`);
    browser = await chromium.launch({
      headless: true,
      channel: profile.forceSoftwareRenderer ? undefined : 'chromium',
      args: chromiumArgs(profile),
    });
    const context = await browser.newContext({
      viewport: { width: profile.width, height: profile.height },
      deviceScaleFactor: 1,
    });
    const page = await context.newPage();

    const browserErrors = [];
    page.on('pageerror', (error) => browserErrors.push(error.message));
    page.on('console', (message) => {
      if (message.type() === 'error') browserErrors.push(message.text());
    });

    const query = new URLSearchParams({
      starsLoaded: String(profile.starsLoaded),
      starsVisible: String(profile.starsVisible),
      durationMs: String(profile.durationMs),
      warmupFrames: String(profile.warmupFrames),
      width: String(profile.width),
      height: String(profile.height),
    });
    const pageUrl = `${server.url}/test/perf/synthetic-universe.html?${query}`;
    console.log(`[GU-808] Loading ${profile.starsLoaded} stars (${profile.starsVisible} visible)...`);
    await page.goto(pageUrl, { waitUntil: 'domcontentloaded' });

    try {
      await page.waitForFunction(() => {
        const perf = globalThis.__PERF__;
        return perf && (perf.status === 'running' || perf.status === 'error');
      }, undefined, { timeout: 120_000 });
    } catch (error) {
      if (browserErrors.length > 0) {
        throw new Error(`Browser failed during WebGL boot: ${browserErrors.join('; ')}`);
      }
      throw error;
    }

    await page.waitForFunction(() => {
      const status = globalThis.__PERF__?.status;
      return status === 'done' || status === 'error';
    }, undefined, { polling: 500, timeout: 120_000 });

    const raw = await page.evaluate(() => globalThis.__PERF__);
    if (!raw) throw new Error('Benchmark did not expose window.__PERF__');
    if (browserErrors.length > 0) throw new Error(`Browser emitted WebGL errors: ${browserErrors.join('; ')}`);
    if (raw.status !== 'done') throw new Error(`Benchmark failed: ${raw.error ?? raw.status}`);

    const fps = computeFps(raw.frameTimes);
    const expectedDrawCalls = Math.ceil(profile.starsVisible / TILE_CAPACITY);
    const result = {
      profile: profile.name,
      budgetEnforced: profile.enforceHardwareBudget,
      generatedAt: new Date().toISOString(),
      commitSha: process.env.GITHUB_SHA ?? process.env.GU808_COMMIT_SHA ?? 'local-working-tree',
      viewport: `${profile.width}x${profile.height}`,
      renderer: raw.renderer,
      softwareRenderer: isSoftwareRenderer(raw.renderer),
      starsLoaded: raw.starsLoaded,
      starsVisible: raw.starsVisible,
      expectedDrawCalls,
      drawCallsPerFrame: raw.drawCallsPerFrame,
      bootTimeMs: raw.bootTimeMs,
      jsMemoryPeakMB: raw.jsMemoryPeakMB,
      gpuMemoryEstimateMB: raw.gpuMemoryEstimateMB,
      totalFrames: raw.totalFrames,
      ...fps,
    };

    if (result.starsLoaded !== profile.starsLoaded) {
      throw new Error(`Loaded ${result.starsLoaded} stars; expected ${profile.starsLoaded}`);
    }
    if (result.starsVisible !== profile.starsVisible) {
      throw new Error(`Rendered ${result.starsVisible} stars; expected ${profile.starsVisible}`);
    }
    if (result.drawCallsPerFrame !== expectedDrawCalls) {
      throw new Error(`Runtime draw calls ${result.drawCallsPerFrame}; expected ${expectedDrawCalls}`);
    }
    if (!Number.isFinite(result.bootTimeMs) || result.bootTimeMs <= 0) {
      throw new Error(`Invalid first-frame boot time: ${result.bootTimeMs}`);
    }
    if (result.fpsSamples < REFERENCE_BUDGET.minSamples) {
      throw new Error(`Insufficient FPS samples: ${result.fpsSamples} < ${REFERENCE_BUDGET.minSamples}`);
    }
    return result;
  } finally {
    if (browser) await browser.close();
    await server.close();
  }
}

function writeResults(result, outputDirectory, budgetResult) {
  mkdirSync(outputDirectory, { recursive: true });
  const baseName = `perf-${result.profile}`;
  const jsonPath = join(outputDirectory, `${baseName}.json`);
  const summaryPath = join(outputDirectory, `${baseName}.md`);

  writeFileSync(jsonPath, `${JSON.stringify({ ...result, budget: budgetResult }, null, 2)}\n`, 'utf-8');
  const gate = result.profile === 'reference' ? 'enforced' : 'not enforced on software runner';
  const summary = [
    `# GU-808 — ${result.profile} performance result`,
    '',
    `Renderer: \`${result.renderer}\``,
    '',
    '| Metric | Value | Contract |',
    '|---|---:|---|',
    `| Stars loaded | ${result.starsLoaded} | 5,000,000 |`,
    `| Stars visible | ${result.starsVisible} | deterministic LOD budget |`,
    `| FPS avg | ${result.fpsAvg} | >= ${REFERENCE_BUDGET.fpsAvgMin} (${gate}) |`,
    `| FPS p1 | ${result.fpsP1} | >= ${REFERENCE_BUDGET.fpsP1Min} (${gate}) |`,
    `| FPS samples | ${result.fpsSamples} | >= ${REFERENCE_BUDGET.minSamples} |`,
    `| Boot to first frame | ${result.bootTimeMs} ms | measured |`,
    `| JS memory peak | ${result.jsMemoryPeakMB} MB | measured |`,
    `| GPU memory estimate | ${result.gpuMemoryEstimateMB} MB | measured |`,
    `| Draw calls/frame | ${result.drawCallsPerFrame} | expected ${result.expectedDrawCalls} |`,
    '',
    `Generated ${result.generatedAt} from ${result.commitSha}.`,
    '',
  ].join('\n');
  writeFileSync(summaryPath, summary, 'utf-8');
  console.log(`[GU-808] Results: ${jsonPath}`);
}

async function main() {
  const profile = parseProfile();
  const result = await runBenchmark(profile);
  const budgetResult = evaluateBudget(result);
  const outputDirectory = process.env.GU808_RESULTS_DIR
    ? resolve(process.env.GU808_RESULTS_DIR)
    : resolve(currentDirectory, '..', '..', 'test-results', 'gu808');
  writeResults(result, outputDirectory, budgetResult);

  console.log(`[GU-808] renderer=${result.renderer}`);
  console.log(`[GU-808] loaded=${result.starsLoaded} visible=${result.starsVisible}`);
  console.log(`[GU-808] fps avg=${result.fpsAvg} p1=${result.fpsP1} samples=${result.fpsSamples}`);
  console.log(`[GU-808] boot=${result.bootTimeMs}ms js=${result.jsMemoryPeakMB}MB gpu=${result.gpuMemoryEstimateMB}MB draws=${result.drawCallsPerFrame}`);

  if (profile.enforceHardwareBudget && result.softwareRenderer) {
    throw new Error(`Reference profile requires hardware rendering; got ${result.renderer}`);
  }
  if (profile.enforceHardwareBudget && !budgetResult.passed) {
    throw new Error(`Performance budget failed: ${budgetResult.failures.join('; ')}`);
  }
  console.log(`[GU-808] PASS profile=${profile.name}`);
}

main().catch((error) => {
  console.error('[GU-808] ERROR:', error);
  process.exitCode = 1;
});
