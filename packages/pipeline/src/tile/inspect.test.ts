// Testes do inspetor de tiles (GU-606): parse de args, leitura crua do header, stats,
// anomalias (fronteira da tolerancia, NaN, galaxy desconhecido), formatacao, arquivo
// local (absoluto e relativo) e URL do CDN (brotli/gzip/erros) com servidor HTTP local.

import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { brotliCompressSync, gzipSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  TILE_MAGIC,
  TILE_SCHEMA_VERSION,
  encodeTile,
  generateSyntheticTile,
  generateSyntheticUniverse,
  parseManifest,
  tileArrayOffsets,
  type TileStarInput,
  type UniverseManifest,
} from '@gu/schema';
import {
  MAX_DEVIDS_PER_ANOMALY,
  OUT_OF_BBOX_TOLERANCE,
  deriveManifestUrl,
  formatInspection,
  inspectTileBuffer,
  isUrl,
  loadManifestForInspect,
  loadTileBuffer,
  parseInspectTileArgs,
  readRawTileHeader,
  resolveTilePath,
  runInspectTile,
  type RunInspectTileDeps,
} from './inspect.js';

// ---------------------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------------------

function makeTile(stars: number, seed = 42): ArrayBuffer {
  return generateSyntheticTile({ stars, seed }).buffer;
}

function cloneBuffer(buffer: ArrayBuffer): ArrayBuffer {
  return buffer.slice(0);
}

function corruptMagic(buffer: ArrayBuffer, magic = 0xdeadbeef): ArrayBuffer {
  const copy = cloneBuffer(buffer);
  new DataView(copy).setUint32(0, magic, true);
  return copy;
}

function corruptSchemaVersion(buffer: ArrayBuffer, version = 3): ArrayBuffer {
  const copy = cloneBuffer(buffer);
  new DataView(copy).setUint16(4, version, true);
  return copy;
}

function corruptStarPositionX(buffer: ArrayBuffer, starIndex: number, value: number): ArrayBuffer {
  const copy = cloneBuffer(buffer);
  new DataView(copy).setFloat32(40 + starIndex * 12, value, true);
  return copy;
}

function corruptGalaxyId(buffer: ArrayBuffer, starIndex: number, value: number): ArrayBuffer {
  const copy = cloneBuffer(buffer);
  const starCount = new DataView(copy).getUint32(8, true);
  const galaxyOffset = tileArrayOffsets(starCount).galaxyId;
  new DataView(copy).setUint16(galaxyOffset + starIndex * 2, value, true);
  return copy;
}

/** Gera um universo sintetico em `outDir` e devolve manifest + path do tile raiz. */
function writeSyntheticUniverse(
  stars: number,
  outDir: string,
): { manifest: UniverseManifest; tilePath: string } {
  const result = generateSyntheticUniverse({ stars, outDir });
  return { manifest: result.manifest, tilePath: join(outDir, 'tiles', '0', '0', '0', '0.bin') };
}

function safeFileBytes(path: string): ArrayBuffer {
  const file = readFileSync(path);
  return file.buffer.slice(file.byteOffset, file.byteOffset + file.byteLength);
}

function runDeps(collect: { out: string[]; err: string[]; exitCode: number }): RunInspectTileDeps {
  return {
    out: (message: string) => collect.out.push(message),
    err: (message: string) => collect.err.push(message),
    setExitCode: (code: number) => { collect.exitCode = code; },
  };
}

function startServer(
  handler: (req: IncomingMessage, res: ServerResponse) => void,
): Promise<{ url: string; close: () => Promise<void> }> {
  const server = createServer(handler);
  return new Promise((resolvePromise) => {
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (address === null || typeof address === 'string') {
        throw new Error('servidor sem endereco');
      }
      resolvePromise({
        url: `http://127.0.0.1:${address.port}`,
        close: () => new Promise((done) => server.close(() => done())),
      });
    });
  });
}

let tmpRoot: string;

beforeEach(() => {
  tmpRoot = mkdirSync(join(tmpdir(), `gu-inspect-${process.pid}-${Date.now()}-${Math.random()}`), {
    recursive: true,
  }) || join(tmpdir(), 'gu-inspect-fallback');
});

afterEach(() => {
  rmSync(tmpRoot, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------------------
// parseInspectTileArgs
// ---------------------------------------------------------------------------------------

describe('parseInspectTileArgs — parse puro (GU-606)', () => {
  it('target posicional obrigatorio', () => {
    expect(() => parseInspectTileArgs([])).toThrow(RangeError);
    expect(() => parseInspectTileArgs(['--stars', '3'])).toThrow(RangeError);
    expect(() => parseInspectTileArgs(['--manifest', 'm.json'])).toThrow(RangeError);
  });

  it('--stars: inteiro >= 0; 0 = sem tabela', () => {
    expect(parseInspectTileArgs(['t.bin', '--stars', '0']).stars).toBe(0);
    expect(parseInspectTileArgs(['t.bin', '--stars', '3']).stars).toBe(3);
    expect(() => parseInspectTileArgs(['t.bin', '--stars', '-1'])).toThrow(RangeError);
    expect(() => parseInspectTileArgs(['t.bin', '--stars', '1.5'])).toThrow(RangeError);
    expect(() => parseInspectTileArgs(['t.bin', '--stars', 'abc'])).toThrow(RangeError);
    expect(() => parseInspectTileArgs(['t.bin', '--stars'])).toThrow(RangeError);
  });

  it('--manifest: exige valor (path ou URL)', () => {
    expect(() => parseInspectTileArgs(['t.bin', '--manifest'])).toThrow(RangeError);
    expect(parseInspectTileArgs(['t.bin', '--manifest', 'm.json']).manifest).toBe('m.json');
    expect(parseInspectTileArgs(['t.bin', '--manifest', 'https://cdn.example.com/manifest.json']).manifest).toBe(
      'https://cdn.example.com/manifest.json',
    );
  });

  it('flag desconhecida e segundo posicional sao erro', () => {
    expect(() => parseInspectTileArgs(['t.bin', '--bogus'])).toThrow(RangeError);
    expect(() => parseInspectTileArgs(['a.bin', 'b.bin'])).toThrow(RangeError);
  });

  it('URL como target e aceita; flags em qualquer ordem', () => {
    const args = parseInspectTileArgs(['--manifest', 'm.json', 'https://cdn.example.com/tiles/v1/0/0/0/0.bin', '--stars', '2']);
    expect(args.target).toBe('https://cdn.example.com/tiles/v1/0/0/0/0.bin');
    expect(args.stars).toBe(2);
    expect(args.manifest).toBe('m.json');
  });
});

// ---------------------------------------------------------------------------------------
// resolveTilePath — path relativo contra a raiz do monorepo
// ---------------------------------------------------------------------------------------

describe('resolveTilePath — caminho relativo e absoluto (GU-606)', () => {
  it('absoluto passa direto', () => {
    const abs = resolve(tmpRoot, 'tile.bin');
    expect(resolveTilePath(abs, tmpRoot)).toBe(abs);
  });

  it('relativo com cwd do pacote resolve contra a raiz do monorepo (pnpm-workspace.yaml)', () => {
    const fakeRoot = join(tmpRoot, 'repo');
    mkdirSync(join(fakeRoot, 'packages', 'pipeline'), { recursive: true });
    writeFileSync(join(fakeRoot, 'pnpm-workspace.yaml'), '');
    // `pnpm pipeline` roda com cwd = packages/pipeline (medido no GU-006); um
    // `./tmp/...` relativo a raiz precisa do walk para nao cair em packages/pipeline/tmp.
    const resolved = resolveTilePath('./tmp/tiles/0/0/0/0.bin', join(fakeRoot, 'packages', 'pipeline'));
    expect(resolved).toBe(resolve(fakeRoot, 'tmp', 'tiles', '0', '0', '0', '0.bin'));
  });

  it('fora do monorepo (sem pnpm-workspace.yaml na ascendencia) cai no cwd', () => {
    const elsewhere = join(tmpRoot, 'fora');
    mkdirSync(elsewhere, { recursive: true });
    expect(resolveTilePath('./tile.bin', elsewhere)).toBe(resolve(elsewhere, 'tile.bin'));
  });

  it('isUrl reconhece http/https e rejeita path', () => {
    expect(isUrl('https://cdn.example.com/t.bin')).toBe(true);
    expect(isUrl('http://localhost:8080/t.bin')).toBe(true);
    expect(isUrl('./tmp/t.bin')).toBe(false);
    expect(isUrl('C:\\tmp\\t.bin')).toBe(false);
  });
});

// ---------------------------------------------------------------------------------------
// readRawTileHeader + inspecao de tile valido
// ---------------------------------------------------------------------------------------

describe('readRawTileHeader e inspectTileBuffer — tile valido (GU-606)', () => {
  it('header cru: magic, schemaVersion, depth, starCount, bbox e reserved exatos', () => {
    const result = generateSyntheticTile({ stars: 1000, seed: 7 });
    const header = readRawTileHeader(result.buffer);
    expect(header.magic).toBe(TILE_MAGIC);
    expect(header.schemaVersion).toBe(TILE_SCHEMA_VERSION);
    expect(header.depth).toBe(0);
    expect(header.starCount).toBe(1000);
    expect(header.bboxMin).toEqual(result.bounds.min);
    expect(header.bboxMax).toEqual(result.bounds.max);
    expect(header.reserved).toBe(0);
  });

  it('estatisticas: distribuicoes somam starCount, min/max batem com as estrelas geradas', () => {
    const result = generateSyntheticTile({ stars: 1000, seed: 7 });
    const report = inspectTileBuffer(result.buffer, null);
    if (report.kind !== 'ok') throw new Error(`esperado ok, veio ${report.kind}`);
    const colorTotal = report.stats.colorDistribution.reduce((acc, e) => acc + e.count, 0);
    const brightnessTotal = report.stats.brightnessDistribution.reduce((acc, e) => acc + e.count, 0);
    expect(colorTotal).toBe(1000);
    expect(brightnessTotal).toBe(1000);
    const masses = result.stars.map((s) => s.metricMass);
    const recents = result.stars.map((s) => s.metricRecent);
    const radii = result.stars.map((s) => Math.fround(s.radius)); // radius viaja como f32 no tile
    expect(report.stats.metricMass).toEqual({ min: Math.min(...masses), max: Math.max(...masses) });
    expect(report.stats.metricRecent).toEqual({ min: Math.min(...recents), max: Math.max(...recents) });
    expect(report.stats.radius).toEqual({ min: Math.min(...radii), max: Math.max(...radii) });
    expect(report.anomalies.total).toBe(0);
    expect(report.galaxy.validated).toBe(false);
    expect(report.galaxy.reason).toBe('sem manifest');
    for (const id of report.galaxy.distinctIds) {
      expect(id).toBeGreaterThanOrEqual(0);
      expect(id).toBeLessThan(12);
    }
  });

  it('tile vazio (0 estrelas): min/max nulos, distribuicoes zeradas, sem anomalias', () => {
    const report = inspectTileBuffer(makeTile(0), null);
    if (report.kind !== 'ok') throw new Error(`esperado ok, veio ${report.kind}`);
    expect(report.stats.metricMass).toBeNull();
    expect(report.stats.metricRecent).toBeNull();
    expect(report.stats.metricImpact).toBeNull();
    expect(report.stats.radius).toBeNull();
    expect(report.stats.colorDistribution.every((e) => e.count === 0)).toBe(true);
    expect(report.anomalies.total).toBe(0);
    expect(report.galaxy.distinctIds).toEqual([]);
    expect(report.rawHeader.starCount).toBe(0);
  });
});

// ---------------------------------------------------------------------------------------
// Tiles corrompidos — o caso de uso central da ferramenta
// ---------------------------------------------------------------------------------------

describe('tile corrompido — reporta o que da para ler + erro claro (GU-606)', () => {
  it('magic invalido: header cru com o magic real + erro de decode', () => {
    const report = inspectTileBuffer(corruptMagic(makeTile(3)), null);
    expect(report.kind).toBe('decode-failed');
    if (report.kind !== 'decode-failed') return;
    expect(report.rawHeader.magic).toBe(0xdeadbeef);
    expect(report.rawHeader.starCount).toBe(3);
    expect(report.decodeError).toMatch(/magic 0xdeadbeef/);
    const text = formatInspection(report, { stars: 0, manifest: null });
    expect(text).toContain('magic 0xdeadbeef (....)');
    expect(text).toContain('erro de decode:');
    expect(text).toContain('anomalias: nao calculadas (decode falhou)');
  });

  it('schemaVersion diferente: header cru com a versao real + erro claro', () => {
    const report = inspectTileBuffer(corruptSchemaVersion(makeTile(3)), null);
    expect(report.kind).toBe('decode-failed');
    if (report.kind !== 'decode-failed') return;
    expect(report.rawHeader.schemaVersion).toBe(3);
    expect(report.decodeError).toMatch(/schemaVersion 3 != 2/);
  });

  it('buffer menor que o header: caso unreadable-header, sem dados inventados', () => {
    const truncated = makeTile(3).slice(0, 10);
    const report = inspectTileBuffer(truncated, null);
    expect(report.kind).toBe('unreadable-header');
    if (report.kind !== 'unreadable-header') return;
    expect(report.decodeError).toMatch(/menor que o header de 40/);
  });

  it('classe u8 fora da tupla aparece como "code N" na distribuicao (nunca some)', () => {
    const buffer = makeTile(10);
    const copy = cloneBuffer(buffer);
    // colorClass da estrela 0 (offset 40 + 18N) -> 255
    new DataView(copy).setUint8(40 + 18 * 10, 255);
    const report = inspectTileBuffer(copy, null);
    if (report.kind !== 'ok') throw new Error(`esperado ok, veio ${report.kind}`);
    const text = formatInspection(report, { stars: 0, manifest: null });
    expect(text).toContain('code 255 1');
  });
});

// ---------------------------------------------------------------------------------------
// Anomalias: OUT_OF_BBOX (fronteira da tolerancia), POSITION_NAN, GALAXY_UNKNOWN
// ---------------------------------------------------------------------------------------

describe('anomalias — fronteiras e casos degenerados (GU-606, aceite #4)', () => {
  it('OUT_OF_BBOX: dentro da tolerancia nao e anomalia; alem dela e', () => {
    const stars: TileStarInput[] = [
      { devId: 1, position: [1 + OUT_OF_BBOX_TOLERANCE * 0.5, 1, 1], galaxyId: 0, colorClass: 'dwarf_blue', brightnessClass: 'V', radius: 1, metricMass: 1, metricRecent: 0, metricImpact: 0 },
      { devId: 2, position: [1 + OUT_OF_BBOX_TOLERANCE * 2, 1, 1], galaxyId: 0, colorClass: 'dwarf_blue', brightnessClass: 'V', radius: 1, metricMass: 1, metricRecent: 0, metricImpact: 0 },
      { devId: 3, position: [0.5, -OUT_OF_BBOX_TOLERANCE * 0.5, 0.5], galaxyId: 0, colorClass: 'dwarf_blue', brightnessClass: 'V', radius: 1, metricMass: 1, metricRecent: 0, metricImpact: 0 },
    ];
    const buffer = encodeTile({ depth: 0, bboxMin: [0, 0, 0], bboxMax: [1, 1, 1], stars });
    const report = inspectTileBuffer(buffer, null);
    if (report.kind !== 'ok') throw new Error(`esperado ok, veio ${report.kind}`);
    expect(report.anomalies.counts.OUT_OF_BBOX).toBe(1);
    expect(report.anomalies.devIds.OUT_OF_BBOX).toEqual([2]);
    expect(report.anomalies.total).toBe(1);
  });

  it('POSITION_NAN: eixo NaN conta uma vez e nao vira tambem OUT_OF_BBOX', () => {
    const buffer = corruptStarPositionX(makeTile(5), 2, Number.NaN);
    const report = inspectTileBuffer(buffer, null);
    if (report.kind !== 'ok') throw new Error(`esperado ok, veio ${report.kind}`);
    expect(report.anomalies.counts.POSITION_NAN).toBe(1);
    expect(report.anomalies.devIds.POSITION_NAN).toEqual([3]); // devId = indice + 1
    expect(report.anomalies.counts.OUT_OF_BBOX).toBe(0);
  });

  it('GALAXY_UNKNOWN: com manifest, galaxyId fora de 0..length-1 e anomalia', () => {
    const dir = join(tmpRoot, 'univ-galaxy');
    const { manifest, tilePath } = writeSyntheticUniverse(100, dir);
    const buffer = corruptGalaxyId(safeFileBytes(tilePath), 0, 99);
    const report = inspectTileBuffer(buffer, manifest);
    if (report.kind !== 'ok') throw new Error(`esperado ok, veio ${report.kind}`);
    expect(report.anomalies.counts.GALAXY_UNKNOWN).toBe(1);
    expect(report.anomalies.devIds.GALAXY_UNKNOWN).toEqual([1]);
    expect(report.galaxy.validated).toBe(true);
    expect(report.galaxy.unknownIds).toEqual([99]);
    const text = formatInspection(report, { stars: 0, manifest });
    expect(text).toContain('galaxy: validado contra manifest (12 galaxias)');
    expect(text).toContain('GALAXY_UNKNOWN: 1 — devIds: [1] (todos os 1) — galaxyIds: [99]');
  });

  it('sem manifest: galaxia reportada como nao validada com ids distintos', () => {
    const report = inspectTileBuffer(makeTile(1000), null);
    if (report.kind !== 'ok') throw new Error(`esperado ok, veio ${report.kind}`);
    expect(report.galaxy.validated).toBe(false);
    expect(report.galaxy.reason).toBe('sem manifest');
    expect(report.galaxy.unknownIds).toEqual([]);
    const text = formatInspection(report, { stars: 0, manifest: null });
    expect(text).toContain('galaxy: nao validado (sem manifest) — ids distintos: ');
    expect(text).toMatch(/ids distintos: [0-9]+(,[0-9]+)+/);
  });

  it('lista de devIds truncada conta o resto (regra #6: corte nunca silencioso)', () => {
    const stars: TileStarInput[] = [];
    for (let i = 0; i < MAX_DEVIDS_PER_ANOMALY + 5; i += 1) {
      stars.push({
        devId: i + 1,
        position: [10, 10, 10],
        galaxyId: 0,
        colorClass: 'dwarf_blue',
        brightnessClass: 'V',
        radius: 1,
        metricMass: 1,
        metricRecent: 0,
        metricImpact: 0,
      });
    }
    const buffer = encodeTile({ depth: 0, bboxMin: [0, 0, 0], bboxMax: [1, 1, 1], stars });
    const report = inspectTileBuffer(buffer, null);
    if (report.kind !== 'ok') throw new Error(`esperado ok, veio ${report.kind}`);
    expect(report.anomalies.counts.OUT_OF_BBOX).toBe(MAX_DEVIDS_PER_ANOMALY + 5);
    expect(report.anomalies.truncated.OUT_OF_BBOX).toBe(5);
    const text = formatInspection(report, { stars: 0, manifest: null });
    expect(text).toContain('devIds: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20] ... e mais 5 (total 25)');
  });
});

// ---------------------------------------------------------------------------------------
// formatInspection — formato legivel
// ---------------------------------------------------------------------------------------

describe('formatInspection — formato legivel (GU-606, aceites #1/#2/#3)', () => {
  it('relatorio completo com header, bbox, distribuicoes, metricas e tabela', () => {
    const buffer = makeTile(100, 1);
    const report = inspectTileBuffer(buffer, null, null, './tile.bin');
    const text = formatInspection(report, { stars: 3, manifest: null });
    expect(text).toContain('tile: ./tile.bin');
    expect(text).toContain('magic 0x47554e49 (INUG) | schema v2 | depth 0 | stars 100 | reserved 0');
    expect(text).toContain('bbox: min [');
    expect(text).toContain('color: dwarf_blue ');
    expect(text).toContain('brightness: Ia ');
    expect(text).toContain('metricMass: min ');
    expect(text).toContain('metricRecent: min ');
    expect(text).toContain('metricImpact: min ');
    expect(text).toContain('radius: min ');
    expect(text).toContain('(u32)');
    expect(text).toContain('(f32)');
    expect(text).toContain('estrelas (3 de 100):');
    expect(text).toContain('devId   pos');
    expect(text).toContain('anomalias: 0');
  });

  it('--stars N maior que starCount mostra todas (contado no cabecalho)', () => {
    const buffer = makeTile(2, 1);
    const report = inspectTileBuffer(buffer, null, null, 't');
    const text = formatInspection(report, { stars: 50, manifest: null });
    expect(text).toContain('estrelas (2):');
  });

  it('tabela com manifest mostra nome da galaxia', () => {
    const dir = join(tmpRoot, 'univ-tabela');
    const { manifest, tilePath } = writeSyntheticUniverse(50, dir);
    const report = inspectTileBuffer(safeFileBytes(tilePath), manifest, null, 't');
    const text = formatInspection(report, { stars: 1, manifest });
    expect(text).toMatch(/JavaScript|TypeScript|Python|Rust|Go|Java|C\+\+|Ruby|PHP|Swift|other|unknown/);
  });
});

// ---------------------------------------------------------------------------------------
// Arquivo local — runInspectTile completo
// ---------------------------------------------------------------------------------------

describe('runInspectTile — arquivo local (GU-606, aceites #1/#2)', () => {
  it('path absoluto: relatorio completo e exit 0', async () => {
    const dir = join(tmpRoot, 'univ-abs');
    writeSyntheticUniverse(100, dir);
    const tilePath = join(dir, 'tiles', '0', '0', '0', '0.bin');
    const collected = { out: [] as string[], err: [] as string[], exitCode: 0 };
    await runInspectTile([tilePath, '--stars', '2'], runDeps(collected));
    expect(collected.exitCode).toBe(0);
    expect(collected.err).toEqual([]);
    const text = collected.out.join('\n');
    expect(text).toContain(`tile: ${tilePath}`);
    expect(text).toContain('magic 0x47554e49 (INUG) | schema v2 | depth 0 | stars 100 | reserved 0');
    expect(text).toContain('estrelas (2 de 100):');
    expect(text).toContain('anomalias: 0');
  });

  const repoRootForRel = resolveTilePath('.', process.cwd());

it.skipIf(!existsSync(join(repoRootForRel, 'pnpm-workspace.yaml')))(
  'path relativo: resolvido contra a raiz do monorepo (cwd do pacote no pnpm)',
  async () => {
    // O walk de resolveTilePath usa process.cwd() do teste (= packages/pipeline no
    // vitest), entao ./tmp/... grava na raiz do repo — o MESMO contrato do verify.
    const relDir = join('tmp', `gu-inspect-e2e-${process.pid}`);
    const absDir = join(repoRootForRel, relDir);
    rmSync(absDir, { recursive: true, force: true });
    try {
      writeSyntheticUniverse(10, absDir);
      const collected = { out: [] as string[], err: [] as string[], exitCode: 0 };
      await runInspectTile([`./${relDir}/tiles/0/0/0/0.bin`], runDeps(collected));
      expect(collected.exitCode).toBe(0);
      expect(collected.out.join('\n')).toContain('stars 10');
    } finally {
      rmSync(absDir, { recursive: true, force: true });
    }
  },
);

  it('arquivo inexistente: erro claro e exit 1', async () => {
    const missing = join(tmpRoot, 'nao-existe.bin');
    const collected = { out: [] as string[], err: [] as string[], exitCode: 0 };
    await runInspectTile([missing], runDeps(collected));
    expect(collected.exitCode).toBe(1);
    expect(collected.err.join('\n')).toMatch(/erro ao ler .*nao-existe\.bin: .*ENOENT/);
    expect(collected.out).toEqual([]);
  });

  it('--manifest local: valida galaxyIds (aceite #4) e nao reporta GALAXY_UNKNOWN', async () => {
    const dir = join(tmpRoot, 'univ-manifest');
    const { tilePath } = writeSyntheticUniverse(500, dir);
    const collected = { out: [] as string[], err: [] as string[], exitCode: 0 };
    await runInspectTile([tilePath, '--manifest', join(dir, 'manifest.json')], runDeps(collected));
    expect(collected.exitCode).toBe(0);
    const text = collected.out.join('\n');
    expect(text).toContain('galaxy: validado contra manifest (12 galaxias)');
    expect(text).toContain('anomalias: 0');
  });

  it('--manifest invalido: inspecao continua com secao "nao validado" e razao', async () => {
    const dir = join(tmpRoot, 'univ-manifest-ruim');
    const { tilePath } = writeSyntheticUniverse(10, dir);
    writeFileSync(join(dir, 'manifest-ruim.json'), '{ nao e json', 'utf8');
    const collected = { out: [] as string[], err: [] as string[], exitCode: 0 };
    await runInspectTile([tilePath, '--manifest', join(dir, 'manifest-ruim.json')], runDeps(collected));
    expect(collected.exitCode).toBe(0);
    const text = collected.out.join('\n');
    expect(text).toContain('galaxy: nao validado (manifest (');
    expect(text).toContain('indisponivel: manifest invalido: entrada nao e JSON valido');
    expect(text).toContain('anomalias: 0');
  });
});

// ---------------------------------------------------------------------------------------
// URL do CDN — servidor HTTP local com e sem brotli
// ---------------------------------------------------------------------------------------

describe('URL do CDN — fetch com brotli/gzip/erros (GU-606, aceite #5)', () => {
  it('baixa tile sem content-encoding (bytes crus)', async () => {
    const tile = makeTile(10);
    const { url, close } = await startServer((req, res) => {
      if (req.url === '/tiles/v1/0/0/0/0.bin') {
        res.writeHead(200, { 'content-type': 'application/octet-stream' });
        res.end(new Uint8Array(tile));
      } else {
        res.writeHead(404);
        res.end();
      }
    });
    try {
      const bytes = await loadTileBuffer(`${url}/tiles/v1/0/0/0/0.bin`);
      expect(bytes.byteLength).toBe(tile.byteLength);
      expect(Buffer.from(bytes).equals(Buffer.from(tile))).toBe(true);
    } finally {
      await close();
    }
  });

  it('baixa tile com content-encoding: br (o R2 serve brotli — descomprime)', async () => {
    const tile = makeTile(10);
    const { url, close } = await startServer((req, res) => {
      if (req.url === '/tiles/v1/0/0/0/0.bin') {
        res.writeHead(200, { 'content-encoding': 'br', 'content-type': 'application/octet-stream' });
        res.end(brotliCompressSync(new Uint8Array(tile)));
      } else {
        res.writeHead(404);
        res.end();
      }
    });
    try {
      const bytes = await loadTileBuffer(`${url}/tiles/v1/0/0/0/0.bin`);
      expect(bytes.byteLength).toBe(tile.byteLength);
      expect(Buffer.from(bytes).equals(Buffer.from(tile))).toBe(true);
    } finally {
      await close();
    }
  });

  it('content-encoding: gzip chega descomprimido pelo fetch do Node (nao tratar)', async () => {
    const tile = makeTile(10);
    const { url, close } = await startServer((req, res) => {
      if (req.url === '/tiles/v1/0/0/0/0.bin') {
        res.writeHead(200, { 'content-encoding': 'gzip', 'content-type': 'application/octet-stream' });
        res.end(gzipSync(new Uint8Array(tile)));
      } else {
        res.writeHead(404);
        res.end();
      }
    });
    try {
      const bytes = await loadTileBuffer(`${url}/tiles/v1/0/0/0/0.bin`);
      expect(bytes.byteLength).toBe(tile.byteLength);
      expect(Buffer.from(bytes).equals(Buffer.from(tile))).toBe(true);
    } finally {
      await close();
    }
  });

  it('status != 200: erro claro com o status', async () => {
    const { url, close } = await startServer((req, res) => {
      res.writeHead(404);
      res.end();
    });
    try {
      await expect(loadTileBuffer(`${url}/tiles/v1/0/0/0/0.bin`)).rejects.toThrow(/HTTP 404/);
    } finally {
      await close();
    }
  });

  it('content-encoding: br com bytes que nao sao brotli: erro claro', async () => {
    const { url, close } = await startServer((req, res) => {
      res.writeHead(200, { 'content-encoding': 'br' });
      res.end(new Uint8Array([1, 2, 3, 4]));
    });
    try {
      await expect(loadTileBuffer(`${url}/tiles/v1/0/0/0/0.bin`)).rejects.toThrow(/falha ao descomprimir brotli/);
    } finally {
      await close();
    }
  });

  it('content-encoding desconhecido: erro claro, nunca bytes interpretados errado', async () => {
    const { url, close } = await startServer((req, res) => {
      res.writeHead(200, { 'content-encoding': 'deflate' });
      res.end(new Uint8Array([1, 2, 3, 4]));
    });
    try {
      await expect(loadTileBuffer(`${url}/tiles/v1/0/0/0/0.bin`)).rejects.toThrow(/content-encoding inesperado "deflate"/);
    } finally {
      await close();
    }
  });

  it('deriveManifestUrl: /tiles/{version}/ -> /universe/{version}/manifest.json', () => {
    expect(deriveManifestUrl('https://cdn.example.com/tiles/2026-01-01T00:00:00Z/0/0/0/0.bin')).toBe(
      'https://cdn.example.com/universe/2026-01-01T00:00:00Z/manifest.json',
    );
    expect(deriveManifestUrl('https://cdn.example.com/foo.bin')).toBeNull();
    expect(deriveManifestUrl('./local.bin')).toBeNull();
  });

  it('fluxo completo via URL: tile br + manifest derivado br -> galaxy validada', async () => {
    const dir = join(tmpRoot, 'cdn-full');
    const { manifest, tilePath } = writeSyntheticUniverse(50, dir);
    const tileBytes = safeFileBytes(tilePath);
    const manifestJson = JSON.stringify(manifest);
    const { url, close } = await startServer((req, res) => {
      if (req.url === '/tiles/v1/0/0/0/0.bin') {
        res.writeHead(200, { 'content-encoding': 'br', 'content-type': 'application/octet-stream' });
        res.end(brotliCompressSync(new Uint8Array(tileBytes)));
      } else if (req.url === '/universe/v1/manifest.json') {
        res.writeHead(200, { 'content-encoding': 'br', 'content-type': 'application/json; charset=utf-8' });
        res.end(brotliCompressSync(Buffer.from(manifestJson, 'utf8')));
      } else {
        res.writeHead(404);
        res.end();
      }
    });
    try {
      const collected = { out: [] as string[], err: [] as string[], exitCode: 0 };
      await runInspectTile([`${url}/tiles/v1/0/0/0/0.bin`], runDeps(collected));
      expect(collected.exitCode).toBe(0);
      const text = collected.out.join('\n');
      expect(text).toContain(`tile: ${url}/tiles/v1/0/0/0/0.bin`);
      expect(text).toContain('galaxy: validado contra manifest (12 galaxias)');
      expect(text).toContain('anomalias: 0');
    } finally {
      await close();
    }
  });

  it('tile URL sem manifest no servidor: secao honesta "nao validado (indisponivel)"', async () => {
    const tile = makeTile(10);
    const { url, close } = await startServer((req, res) => {
      if (req.url === '/tiles/v1/0/0/0/0.bin') {
        res.writeHead(200);
        res.end(new Uint8Array(tile));
      } else {
        res.writeHead(404);
        res.end();
      }
    });
    try {
      const outcome = await loadManifestForInspect(null, `${url}/tiles/v1/0/0/0/0.bin`);
      expect(outcome.status).toBe('failed');
      if (outcome.status !== 'failed') return;
      expect(outcome.reason).toMatch(/HTTP 404/);
      const collected = { out: [] as string[], err: [] as string[], exitCode: 0 };
      await runInspectTile([`${url}/tiles/v1/0/0/0/0.bin`], runDeps(collected));
      expect(collected.exitCode).toBe(0);
      expect(collected.out.join('\n')).toContain('galaxy: nao validado (manifest (');
      expect(collected.out.join('\n')).toContain('HTTP 404');
    } finally {
      await close();
    }
  });

  it('loadManifestForInspect: arquivo valido -> loaded; inexistente -> failed com razao', async () => {
    const dir = join(tmpRoot, 'manifest-files');
    const { manifest } = writeSyntheticUniverse(10, dir);
    const loaded = await loadManifestForInspect(join(dir, 'manifest.json'), 'tile.bin');
    expect(loaded.status).toBe('loaded');
    if (loaded.status === 'loaded') {
      expect(loaded.manifest.galaxies.length).toBe(manifest.galaxies.length);
    }
    const failed = await loadManifestForInspect(join(tmpRoot, 'nope.json'), 'tile.bin');
    expect(failed.status).toBe('failed');
    if (failed.status === 'failed') {
      expect(failed.reason).toMatch(/ENOENT/);
    }
    const none = await loadManifestForInspect(null, './tile.bin');
    expect(none.status).toBe('none');
  });

  it('manifest JSON invalido: parseManifest do schema rejeita (nunca reimplementado)', async () => {
    const dir = join(tmpRoot, 'manifest-invalido');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'manifest.json'), '{"version": "quebrado"', 'utf8');
    const outcome = await loadManifestForInspect(join(dir, 'manifest.json'), 'tile.bin');
    expect(outcome.status).toBe('failed');
    if (outcome.status === 'failed') {
      expect(outcome.reason).toMatch(/manifest invalido: entrada nao e JSON valido/);
    }
    // O parseManifest de @gu/schema e o contrato — importado e usado, nunca duplicado.
    const parsed = parseManifest('{"not": "a manifest"}');
    expect(parsed.ok).toBe(false);
  });
});