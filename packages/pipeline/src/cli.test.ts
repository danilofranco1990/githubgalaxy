// Testes do wiring do build-universe no CLI (GU-605).
//
// O cli.ts re-exporta `runBuildUniverse`/`parseBuildUniverseArgs` do
// build-universe.js (mesma funcao, nao wrapper) e registra o subcomando no
// dispatch. Este arquivo garante que o contrato esta visivel pelo CLI — o
// fluxo completo (fakes) vive em build-universe.test.ts.

import { describe, expect, it } from 'vitest';
import { parseBuildUniverseArgs, runBuildUniverse } from './cli.js';

describe('cli — build-universe (GU-605)', () => {
  it('re-exporta runBuildUniverse (mesma funcao do build-universe.js)', () => {
    expect(typeof runBuildUniverse).toBe('function');
  });

  it('re-exporta parseBuildUniverseArgs com os mesmos defaults', () => {
    expect(parseBuildUniverseArgs([])).toEqual({ dryRun: false, thresholdPct: 85 });
    expect(parseBuildUniverseArgs(['--dry-run', '--threshold', '90'])).toEqual({
      dryRun: true,
      thresholdPct: 90,
    });
  });

  it('parse via CLI rejeita argumentos invalidos com RangeError', () => {
    expect(() => parseBuildUniverseArgs(['--threshold', '101'])).toThrow(RangeError);
    expect(() => parseBuildUniverseArgs(['--unknown'])).toThrow(RangeError);
  });
});
