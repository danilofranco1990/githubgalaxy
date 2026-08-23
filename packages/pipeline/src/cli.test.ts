// Testes do wiring do build-universe e do inspect-tile no CLI (GU-605, GU-606).
//
// O cli.ts re-exporta `runBuildUniverse`/`parseBuildUniverseArgs` do
// build-universe.js e `runInspectTile`/`parseInspectTileArgs` do tile/inspect.js
// (mesmas funcoes, nao wrappers) e registra os subcomandos no dispatch. Este
// arquivo garante que os contratos estao visiveis pelo CLI — os fluxos
// completos (fakes) vivem em build-universe.test.ts e inspect.test.ts.

import { describe, expect, it } from 'vitest';
import {
  parseBuildUniverseArgs,
  parseInspectTileArgs,
  runBuildUniverse,
  runInspectTile,
} from './cli.js';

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

describe('cli — inspect-tile (GU-606)', () => {
  it('re-exporta runInspectTile (mesma funcao do tile/inspect.js)', () => {
    expect(typeof runInspectTile).toBe('function');
  });

  it('re-exporta parseInspectTileArgs com os mesmos defaults', () => {
    expect(parseInspectTileArgs(['./tmp/synthetic/tiles/0/0/0/0.bin'])).toEqual({
      target: './tmp/synthetic/tiles/0/0/0/0.bin',
      stars: 0,
      manifest: null,
    });
  });

  it('parse via CLI rejeita argumentos invalidos com RangeError', () => {
    expect(() => parseInspectTileArgs([])).toThrow(RangeError);
    expect(() => parseInspectTileArgs(['t.bin', '--stars', '-1'])).toThrow(RangeError);
    expect(() => parseInspectTileArgs(['t.bin', '--unknown'])).toThrow(RangeError);
  });
});
