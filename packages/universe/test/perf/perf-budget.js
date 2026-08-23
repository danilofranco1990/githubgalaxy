export const REFERENCE_BUDGET = Object.freeze({
  fpsAvgMin: 50,
  fpsP1Min: 30,
  minSamples: 100,
});

function roundOne(value) {
  return Math.round(value * 10) / 10;
}

export function computeFps(frameTimesMs) {
  if (!Array.isArray(frameTimesMs) || frameTimesMs.length === 0) {
    throw new TypeError('At least one frame-time sample is required');
  }
  if (frameTimesMs.some((sample) => !Number.isFinite(sample) || sample <= 0)) {
    throw new TypeError('Frame-time samples must be finite positive numbers');
  }

  const sorted = [...frameTimesMs].sort((left, right) => left - right);
  const averageFrameTime = sorted.reduce((sum, sample) => sum + sample, 0) / sorted.length;
  const slowFrameCount = Math.max(1, Math.ceil(sorted.length * 0.01));
  const slowestFrameTimes = sorted.slice(-slowFrameCount);
  const p1FrameTime = slowestFrameTimes.reduce((sum, sample) => sum + sample, 0)
    / slowestFrameTimes.length;

  return {
    fpsAvg: roundOne(1000 / averageFrameTime),
    fpsP1: roundOne(1000 / p1FrameTime),
    fpsSamples: sorted.length,
  };
}

export function evaluateBudget(metrics, budget = REFERENCE_BUDGET) {
  const failures = [];
  if (metrics.fpsSamples < budget.minSamples) {
    failures.push(`fps samples ${metrics.fpsSamples} < ${budget.minSamples}`);
  }
  if (metrics.fpsAvg < budget.fpsAvgMin) {
    failures.push(`fps avg ${metrics.fpsAvg} < ${budget.fpsAvgMin}`);
  }
  if (metrics.fpsP1 < budget.fpsP1Min) {
    failures.push(`fps p1 ${metrics.fpsP1} < ${budget.fpsP1Min}`);
  }
  return { passed: failures.length === 0, failures };
}

export function isSoftwareRenderer(renderer) {
  return /swiftshader|llvmpipe|software rasterizer|microsoft basic render/i.test(renderer);
}
