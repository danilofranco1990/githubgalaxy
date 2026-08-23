import assert from 'node:assert/strict';
import test from 'node:test';
import {
  REFERENCE_BUDGET,
  computeFps,
  evaluateBudget,
  isSoftwareRenderer,
} from './perf-budget.js';

test('computeFps calculates average FPS and p1 from the slowest one percent', () => {
  const frameTimes = Array.from({ length: 99 }, () => 10);
  frameTimes.push(40);

  assert.deepEqual(computeFps(frameTimes), {
    fpsAvg: 97.1,
    fpsP1: 25,
    fpsSamples: 100,
  });
});

test('computeFps rejects empty, zero, negative and non-finite samples', () => {
  assert.throws(() => computeFps([]), /At least one/);
  assert.throws(() => computeFps([0]), /finite positive/);
  assert.throws(() => computeFps([-1]), /finite positive/);
  assert.throws(() => computeFps([Number.NaN]), /finite positive/);
});

test('reference budget accepts the exact avg and p1 boundaries', () => {
  assert.deepEqual(
    evaluateBudget({ fpsAvg: 50, fpsP1: 30, fpsSamples: 100 }),
    { passed: true, failures: [] },
  );
});

test('average FPS gate fails independently', () => {
  const result = evaluateBudget({ fpsAvg: 49.9, fpsP1: 30, fpsSamples: 100 });
  assert.equal(result.passed, false);
  assert.deepEqual(result.failures, ['fps avg 49.9 < 50']);
});

test('p1 gate fails independently', () => {
  const result = evaluateBudget({ fpsAvg: 50, fpsP1: 29.9, fpsSamples: 100 });
  assert.equal(result.passed, false);
  assert.deepEqual(result.failures, ['fps p1 29.9 < 30']);
});

test('insufficient sample count fails even with high FPS', () => {
  const result = evaluateBudget({ fpsAvg: 120, fpsP1: 90, fpsSamples: 99 });
  assert.equal(result.passed, false);
  assert.deepEqual(result.failures, [`fps samples 99 < ${REFERENCE_BUDGET.minSamples}`]);
});

test('software renderer detection covers CI fallbacks without rejecting hardware', () => {
  assert.equal(isSoftwareRenderer('ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device))'), true);
  assert.equal(isSoftwareRenderer('llvmpipe (LLVM 19.1.7, 256 bits)'), true);
  assert.equal(isSoftwareRenderer('ANGLE (NVIDIA, NVIDIA GeForce RTX 3060 Direct3D11)'), false);
});
