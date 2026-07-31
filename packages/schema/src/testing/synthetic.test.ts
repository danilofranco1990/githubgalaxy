/**
 * Testes do gerador de universo sintetico (`synthetic.ts`, GU-006).
 *
 * Convencoes herdadas de `manifest.test.ts` e `tile-codec.test.ts` (verify de GU-004):
 *
 * 1. **Nada de tautologia.** Valores esperados sao literais escritos a mao (a ordem das 12
 *    chaves de `GALAXY_COLORS`, o indice `11` de `unknown`, `'2.0.0'`, `'2026-01-01T00:00:00Z'`),
 *    nunca derivados de `Object.keys(...)`/constantes no ponto da assercao. O round-trip de
 *    encode/decode NAO re-compara o array original: asserta propriedades (ordem, faixas,
 *    contencao, contratos de `classification.ts`).
 * 2. **Nenhum codigo no corpo do `describe`.** Toda fixture e geracao acontece dentro de um
 *    `it`. Se o modulo passasse a lancar na carga, o relatorio mostra o teste certo falhando.
 * 3. **Canario de versao**: `TILE_SCHEMA_VERSION === 2` literal — se a constante subir, este
 *    arquivo falha e alguem revisa a calibracao (mesma pratica de GU-005).
 */
import { describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TILE_SCHEMA_VERSION } from '../constants.js';
import { brightnessClass, colorClass } from '../classification.js';
import {
  brightnessClassFromCode,
  colorClassFromCode,
  decodeTile,
  type DecodedTile,
} from '../tile-codec.js';
import { parseManifest, type UniverseManifest } from '../manifest.js';
import {
  DEFAULT_SYNTHETIC_SEED,
  SYNTHETIC_VERSION,
  generateSyntheticTile,
  generateSyntheticUniverse,
} from './synthetic.js';

// ---------------------------------------------------------------------------------------
// Helpers (factories — nada roda na carga do modulo)
// ---------------------------------------------------------------------------------------

/** Diretorio temporario exclusivo do teste; removido pelo chamador no `finally`. */
function universeDir(): string {
  return mkdtempSync(join(tmpdir(), 'gu-synthetic-'));
}

/** Falha o teste (nao lanca no codigo sob teste) se o parse nao passou. */
function expectOk(input: unknown): UniverseManifest {
  const result = parseManifest(input);
  if (!result.ok) {
    throw new Error(
      `esperava ok:true, veio ${result.error.code} — ${JSON.stringify(result.error.issues)}`,
    );
  }
  return result.manifest;
}

/** Le o tile do disco e decodifica com o codec REAL (nunca o buffer em memoria). */
function tileFromDisk(dir: string): DecodedTile {
  const bytes = readFileSync(join(dir, 'tiles', '0', '0', '0', '0.bin'));
  return decodeTile(
    bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
  );
}

/**
 * As 12 chaves de `GALAXY_COLORS` na ordem de insercao do literal (constants.ts),
 * TRANSCRITAS a mao. E essa ordem que define o indice `u16` do `galaxyId` no tile:
 * indice 0 = JavaScript, indice 11 = unknown. Derivar de `Object.keys(GALAXY_COLORS)`
 * tornaria o teste cego a uma reordenacao da tupla (tautologia medido em GU-004).
 */
function expectedGalaxyIds(): readonly string[] {
  return [
    'JavaScript',
    'TypeScript',
    'Python',
    'Rust',
    'Go',
    'Java',
    'C++',
    'Ruby',
    'PHP',
    'Swift',
    'other',
    'unknown',
  ];
}

/** Contagem de estrelas por `galaxyId` decodificado — caminho independente do gerador. */
function galaxyCountsFromTile(tile: DecodedTile): Map<number, number> {
  const counts = new Map<number, number>();
  for (let i = 0; i < tile.header.starCount; i++) {
    const galaxyId = tile.galaxyId[i];
    if (galaxyId === undefined) continue; // guard do noUncheckedIndexedAccess; nunca dispara
    counts.set(galaxyId, (counts.get(galaxyId) ?? 0) + 1);
  }
  return counts;
}

/** Soma de `metricMass` por `galaxyId` decodificado — caminho independente do gerador. */
function galaxyCommitsFromTile(tile: DecodedTile): Map<number, number> {
  const commits = new Map<number, number>();
  for (let i = 0; i < tile.header.starCount; i++) {
    const galaxyId = tile.galaxyId[i];
    const mass = tile.metricMass[i];
    if (galaxyId === undefined || mass === undefined) continue;
    commits.set(galaxyId, (commits.get(galaxyId) ?? 0) + mass);
  }
  return commits;
}

// ---------------------------------------------------------------------------------------

describe('canario — versao do schema de tile', () => {
  it('TILE_SCHEMA_VERSION e 2 (literal, nao interpolado de nada)', () => {
    // Se a constante subir, este teste falha e obriga revisar manifest + gerador
    // (mesma pratica do canario de GU-005).
    expect(TILE_SCHEMA_VERSION).toBe(2);
  });
});

describe('determinismo — criterio 2: mesma seed, mesmos bytes', () => {
  it('duas geracoes de tile com a mesma seed produzem bytes identicos', () => {
    const first = generateSyntheticTile({ stars: 5_000, seed: DEFAULT_SYNTHETIC_SEED });
    const second = generateSyntheticTile({ stars: 5_000, seed: DEFAULT_SYNTHETIC_SEED });
    expect(Buffer.from(first.buffer).equals(Buffer.from(second.buffer))).toBe(true);
  });

  it('o default de seed e 0x47554e49: chamada sem seed == chamada com a seed literal', () => {
    const implicit = generateSyntheticTile({ stars: 5_000 });
    const explicit = generateSyntheticTile({ stars: 5_000, seed: 0x47554e49 });
    expect(Buffer.from(implicit.buffer).equals(Buffer.from(explicit.buffer))).toBe(true);
  });

  it('seed diferente produz bytes diferentes (pelo menos um caso)', () => {
    const withOne = generateSyntheticTile({ stars: 5_000, seed: 1 });
    const withTwo = generateSyntheticTile({ stars: 5_000, seed: 2 });
    expect(Buffer.from(withOne.buffer).equals(Buffer.from(withTwo.buffer))).toBe(false);
  });

  it('dois universos em disco com a mesma seed sao byte-identicos (manifest e tile)', () => {
    const dirA = universeDir();
    const dirB = universeDir();
    try {
      generateSyntheticUniverse({ stars: 2_500, seed: 0x47554e49, outDir: dirA });
      generateSyntheticUniverse({ stars: 2_500, seed: 0x47554e49, outDir: dirB });

      const manifestA = readFileSync(join(dirA, 'manifest.json'));
      const manifestB = readFileSync(join(dirB, 'manifest.json'));
      const tileA = readFileSync(join(dirA, 'tiles', '0', '0', '0', '0.bin'));
      const tileB = readFileSync(join(dirB, 'tiles', '0', '0', '0', '0.bin'));

      expect(manifestA.equals(manifestB)).toBe(true);
      expect(tileA.equals(tileB)).toBe(true);
    } finally {
      rmSync(dirA, { recursive: true, force: true });
      rmSync(dirB, { recursive: true, force: true });
    }
  });

  it('re-rodar no MESMO diretorio (idempotencia) nao duplica nem corrompe arquivos', () => {
    const dir = universeDir();
    try {
      generateSyntheticUniverse({ stars: 1_000, seed: 7, outDir: dir });
      const firstManifest = readFileSync(join(dir, 'manifest.json'));
      const firstTile = readFileSync(join(dir, 'tiles', '0', '0', '0', '0.bin'));

      // Segundo run na mesma pasta: deve sobrescrever com bytes IDENTICOS.
      generateSyntheticUniverse({ stars: 1_000, seed: 7, outDir: dir });
      expect(readFileSync(join(dir, 'manifest.json')).equals(firstManifest)).toBe(true);
      expect(readFileSync(join(dir, 'tiles', '0', '0', '0', '0.bin')).equals(firstTile)).toBe(
        true,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('distribuicao de commits — lei de potencia, criterio 3', () => {
  it('200k estrelas com seed fixa: maioria de anas azuis, poucas supergigantes, ordem decrescente', () => {
    const result = generateSyntheticTile({ stars: 200_000, seed: 0x47554e49 });

    const blue = result.colorCounts.dwarf_blue;
    const white = result.colorCounts.dwarf_white;
    const yellow = result.colorCounts.giant_yellow;
    const orange = result.colorCounts.giant_orange;
    const red = result.colorCounts.supergiant_red;

    // Maioria de anas azuis (> 60%; calibracao mira 70%).
    expect(blue).toBeGreaterThan(200_000 * 0.6);
    // Poucas supergigantes (< 5%; calibracao mira 1%).
    expect(red).toBeLessThan(200_000 * 0.05);
    // Contagem estritamente decrescente entre classes adjacentes.
    expect(blue).toBeGreaterThan(white);
    expect(white).toBeGreaterThan(yellow);
    expect(yellow).toBeGreaterThan(orange);
    expect(orange).toBeGreaterThan(red);
    // Todas as 5 classes presentes.
    expect(blue).toBeGreaterThan(0);
    expect(white).toBeGreaterThan(0);
    expect(yellow).toBeGreaterThan(0);
    expect(orange).toBeGreaterThan(0);
    expect(red).toBeGreaterThan(0);
    // E a soma fecha o total: 1M pedido = 1M no tile (sem corte silencioso).
    expect(blue + white + yellow + orange + red).toBe(200_000);
  });

  it('contrato com classification.ts: classe decodificada === classificação dos limiares reais', () => {
    // O tile carrega exatamente o que `colorClass`/`brightnessClass` produzem — a classe
    // do tile DERIVA das metricas gravadas; o gerador nao tem limiar proprio.
    const result = generateSyntheticTile({ stars: 50_000, seed: 0x47554e49 });
    const tile = decodeTile(result.buffer);

    for (let i = 0; i < tile.header.starCount; i++) {
      const mass = tile.metricMass[i];
      const recent = tile.metricRecent[i];
      const colorCode = tile.colorClass[i];
      const brightnessCode = tile.brightnessClass[i];
      if (mass === undefined || recent === undefined || colorCode === undefined || brightnessCode === undefined) {
        continue;
      }
      expect(colorClassFromCode(colorCode)).toBe(colorClass(mass));
      expect(brightnessClassFromCode(brightnessCode)).toBe(brightnessClass(recent));
    }
  });
});

describe('galaxias — GALAXY_COLORS e a fatia unknown, criterio 4', () => {
  it('o manifest tem as 12 chaves de GALAXY_COLORS na ordem exata, com id = chave e cor real', () => {
    const dir = universeDir();
    try {
      generateSyntheticUniverse({ stars: 2_500, seed: 0x47554e49, outDir: dir });
      const manifest = expectOk(readFileSync(join(dir, 'manifest.json'), 'utf8'));

      expect(manifest.galaxies.map((galaxy) => galaxy.id)).toEqual(expectedGalaxyIds());
      expect(manifest.galaxies.map((galaxy) => galaxy.name)).toEqual(expectedGalaxyIds());
      // Cores de duas galaxias transcritas de constants.ts (nao derivadas no teste).
      expect(manifest.galaxies[0]?.color).toBe('#f7df1e'); // JavaScript
      expect(manifest.galaxies[11]?.color).toBe('#52525b'); // unknown
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('toda estrela tem galaxyId valido e a contagem do tile fecha com os stats do manifest', () => {
    const dir = universeDir();
    try {
      generateSyntheticUniverse({ stars: 2_500, seed: 0x47554e49, outDir: dir });
      const manifest = expectOk(readFileSync(join(dir, 'manifest.json'), 'utf8'));
      const tile = tileFromDisk(dir);

      const counts = galaxyCountsFromTile(tile);
      const commits = galaxyCommitsFromTile(tile);

      let counted = 0;
      for (const [index, galaxy] of manifest.galaxies.entries()) {
        // Indice u16 do tile == indice do array do manifest (ordem de GALAXY_COLORS).
        expect(counts.get(index) ?? 0).toBe(galaxy.stats.dev_count);
        expect(commits.get(index) ?? 0).toBe(galaxy.stats.total_commits);
        counted += counts.get(index) ?? 0;
      }
      expect(counted).toBe(tile.header.starCount);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('unknown existe e recebe uma fatia de estrelas (indice 11, literal)', () => {
    const result = generateSyntheticTile({ stars: 50_000, seed: 0x47554e49 });
    // 7% de calibracao -> ~3500 esperadas; qualquer valor > 0 prova a fatia.
    expect(result.galaxyCounts.unknown).toBeGreaterThan(0);
    // O indice 11 do tile corresponde a unknown na ordem literal de GALAXY_COLORS.
    const tile = decodeTile(result.buffer);
    let unknownStars = 0;
    for (let i = 0; i < tile.header.starCount; i++) {
      if (tile.galaxyId[i] === 11) unknownStars += 1;
    }
    expect(unknownStars).toBe(result.galaxyCounts.unknown);
    expect(unknownStars).toBeGreaterThan(0);
  });

  it('toda estrela decodificada esta DENTRO da esfera da galaxia que o manifest declara', () => {
    // Propriedade geometrica: posicao (f32) vs centro/raio do manifest — dois artefatos
    // independentes. Tolerancia folgada para o arredondamento f32 (~3e-4 na escala ~2600).
    const dir = universeDir();
    try {
      generateSyntheticUniverse({ stars: 2_500, seed: 0x47554e49, outDir: dir });
      const manifest = expectOk(readFileSync(join(dir, 'manifest.json'), 'utf8'));
      const tile = tileFromDisk(dir);

      for (let i = 0; i < tile.header.starCount; i++) {
        const galaxyId = tile.galaxyId[i];
        const galaxy = galaxyId === undefined ? undefined : manifest.galaxies[galaxyId];
        if (galaxy === undefined) {
          throw new Error(`estrela ${i} aponta para galaxia inexistente ${String(galaxyId)}`);
        }
        const dx = (tile.position[i * 3] ?? 0) - galaxy.position[0];
        const dy = (tile.position[i * 3 + 1] ?? 0) - galaxy.position[1];
        const dz = (tile.position[i * 3 + 2] ?? 0) - galaxy.position[2];
        const distance = Math.sqrt(dx * dx + dy * dy + dz * dz);
        expect(distance).toBeLessThanOrEqual(galaxy.radius + 0.5);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('posicoes das galaxias sao FIXAS: independentes da seed (SDD Secao 5)', () => {
    const galaxyById = (seed: number, index: number) =>
      generateSyntheticTile({ stars: 100, seed }).galaxies[index];
    expect(galaxyById(1, 0)?.position).toEqual(galaxyById(99, 0)?.position);
    expect(galaxyById(1, 11)?.position).toEqual(galaxyById(99, 11)?.position);
    expect(galaxyById(1, 0)?.radius).toBe(galaxyById(99, 0)?.radius);
  });
});

describe('generateSyntheticUniverse — universo em disco servivel por HTTP estatico, criterio 5', () => {
  it('escreve manifest.json + tiles/0/0/0/0.bin; o manifest parseia e o tile decodifica', () => {
    const dir = universeDir();
    try {
      const result = generateSyntheticUniverse({ stars: 2_500, seed: 0x47554e49, outDir: dir });
      const manifest = expectOk(readFileSync(join(dir, 'manifest.json'), 'utf8'));
      const tile = tileFromDisk(dir);

      expect(tile.header.starCount).toBe(2_500);
      expect(manifest.meta.total_devs).toBe(2_500);
      // galaxyId dentro do intervalo das galaxias do manifest.
      for (let i = 0; i < tile.header.starCount; i++) {
        const galaxyId = tile.galaxyId[i];
        expect(galaxyId).toBeGreaterThanOrEqual(0);
        expect(galaxyId).toBeLessThan(manifest.galaxies.length);
      }
      // bbox do header contem todas as posicoes do tile.
      for (let i = 0; i < tile.header.starCount; i++) {
        expect(tile.position[i * 3] ?? 0).toBeGreaterThanOrEqual(tile.header.bboxMin[0]);
        expect(tile.position[i * 3] ?? 0).toBeLessThanOrEqual(tile.header.bboxMax[0]);
        expect(tile.position[i * 3 + 1] ?? 0).toBeGreaterThanOrEqual(tile.header.bboxMin[1]);
        expect(tile.position[i * 3 + 1] ?? 0).toBeLessThanOrEqual(tile.header.bboxMax[1]);
        expect(tile.position[i * 3 + 2] ?? 0).toBeGreaterThanOrEqual(tile.header.bboxMin[2]);
        expect(tile.position[i * 3 + 2] ?? 0).toBeLessThanOrEqual(tile.header.bboxMax[2]);
      }
      // bounds do manifest === bbox do header (mesmos valores, espacos diferentes).
      expect(manifest.bounds.min).toEqual(tile.header.bboxMin);
      expect(manifest.bounds.max).toEqual(tile.header.bboxMax);

      // Resumo do result confere com o que o disco tem.
      expect(result.tileBytes).toBe(40 + 2_500 * 36);
      expect(result.manifestBytes).toBeGreaterThan(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('stats das galaxias e language_coverage_pct sao honestos (calculados do tile decodificado)', () => {
    const dir = universeDir();
    try {
      generateSyntheticUniverse({ stars: 2_500, seed: 0x47554e49, outDir: dir });
      const manifest = expectOk(readFileSync(join(dir, 'manifest.json'), 'utf8'));
      const tile = tileFromDisk(dir);

      const counts = galaxyCountsFromTile(tile);
      const commits = galaxyCommitsFromTile(tile);

      let totalCommits = 0;
      let resolvedCommits = 0;
      for (const [galaxyId, mass] of commits) {
        totalCommits += mass;
        // unknown e o indice 11 (literal) — a unica galaxia fora da cobertura.
        if (galaxyId !== 11) resolvedCommits += mass;
      }

      const expectedCoverage =
        totalCommits === 0 ? 100 : Math.round(100 * (resolvedCommits / totalCommits));
      expect(manifest.meta.language_coverage_pct).toBe(expectedCoverage);
      // Sanidade: com 7% das estrelas em unknown e cauda pesada, a cobertura fica entre 80 e 99.
      expect(manifest.meta.language_coverage_pct).toBeGreaterThanOrEqual(80);
      expect(manifest.meta.language_coverage_pct).toBeLessThanOrEqual(99);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('manifest declara os campos do contrato com os valores literais do universo sintetico', () => {
    const dir = universeDir();
    try {
      generateSyntheticUniverse({ stars: 1_000, seed: 0x47554e49, outDir: dir });
      const manifest = expectOk(readFileSync(join(dir, 'manifest.json'), 'utf8'));

      expect(manifest.version).toBe('2026-01-01T00:00:00Z'); // SYNTHETIC_VERSION, literal
      expect(manifest.schema_version).toBe('2.0.0'); // major == TILE_SCHEMA_VERSION, literal
      expect(manifest.octree.max_depth).toBe(0);
      expect(manifest.octree.root_tile).toBe('0/0/0/0');
      expect(manifest.octree.tile_capacity).toBe(1_000); // sem corte: 1k pedidas, 1k declaradas
      expect(manifest.tile_index_url).toBe('tile_index.bin');
      // O universo sintetico nao fabrica repos/orgs/nebulas: honestamente 0.
      expect(manifest.meta.total_repos).toBe(0);
      expect(manifest.meta.total_orgs).toBe(0);
      expect(manifest.meta.total_nebulas).toBe(0);
      expect(manifest.meta.constellations_included).toBe(0);
      expect(manifest.meta.nebulas_included).toBe(0);
      expect(manifest.nebulas).toEqual([]);
      expect(manifest.constellations).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('version sobreponivel por opts.version — o resto do manifest continua identico', () => {
    const dirA = universeDir();
    const dirB = universeDir();
    try {
      generateSyntheticUniverse({ stars: 500, seed: 3, outDir: dirA });
      generateSyntheticUniverse({ stars: 500, seed: 3, outDir: dirB, version: '2026-07-28T03:00:00Z' });
      const a = expectOk(readFileSync(join(dirA, 'manifest.json'), 'utf8'));
      const b = expectOk(readFileSync(join(dirB, 'manifest.json'), 'utf8'));
      expect(a.version).toBe('2026-01-01T00:00:00Z');
      expect(b.version).toBe('2026-07-28T03:00:00Z');
      // So o version muda: o resto do universo e o mesmo.
      expect(b.schema_version).toBe(a.schema_version);
      expect(b.bounds).toEqual(a.bounds);
      expect(b.meta).toEqual(a.meta);
      expect(b.galaxies).toEqual(a.galaxies);
    } finally {
      rmSync(dirA, { recursive: true, force: true });
      rmSync(dirB, { recursive: true, force: true });
    }
  });

  it('caso degenerado: 0 estrelas gera tile vazio valido e manifest aceito', () => {
    const dir = universeDir();
    try {
      const result = generateSyntheticUniverse({ stars: 0, seed: 0x47554e49, outDir: dir });
      expect(result.tileBytes).toBe(40); // 40 + 36*0
      const tile = tileFromDisk(dir);
      expect(tile.header.starCount).toBe(0);
      const manifest = expectOk(readFileSync(join(dir, 'manifest.json'), 'utf8'));
      expect(manifest.meta.total_devs).toBe(0);
      expect(manifest.meta.language_coverage_pct).toBe(100); // sem commits, cobertura vacua
      expect(manifest.octree.tile_capacity).toBe(1); // schema exige >= 1
      for (const galaxy of manifest.galaxies) {
        expect(galaxy.stats.dev_count).toBe(0);
        expect(galaxy.stats.total_commits).toBe(0);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('entradas invalidas sao rejeitadas: stars negativo/fracionario e pesos fora do dominio', () => {
    expect(() => generateSyntheticTile({ stars: -1 })).toThrow();
    expect(() => generateSyntheticTile({ stars: 1.5 })).toThrow();
    expect(() => generateSyntheticTile({ stars: Number.NaN })).toThrow();
    expect(() => generateSyntheticTile({ stars: 10, weights: { JavaScript: -0.5 } })).toThrow();
    expect(() => generateSyntheticTile({ stars: 10, weights: { unknown: Number.NaN } })).toThrow();
  });

  it('weights parciais sobrescrevem os defaults sem eliminar a fatia unknown', () => {
    const result = generateSyntheticTile({
      stars: 10_000,
      seed: 0x47554e49,
      weights: { JavaScript: 0.5 },
    });
    // 0.5 / (0.5 + soma dos outros 11 defaults = 0.78) = ~0.39 normalizado, contra 0.22
    // do default — JavaScript sobe de ~22% para ~39% das estrelas. Assercao com folga
    // de desvio (39% de 10k = ~3900; 3500 e ~8 desvios abaixo da media).
    expect(result.galaxyCounts.JavaScript).toBeGreaterThan(3_500);
    // A fatia unknown continua existindo (default preservado pela sobrescrita parcial).
    expect(result.galaxyCounts.unknown).toBeGreaterThan(0);
  });
});

describe('round-trip encode/decode — propriedades sobre uma seed pequena e conhecida', () => {
  it('decodifica o universo amostrado: ordem, faixas, metricas e contencao', () => {
    const stars = 100;
    const result = generateSyntheticTile({ stars, seed: 0x47554e49 });
    const tile = decodeTile(result.buffer);

    expect(tile.header.starCount).toBe(stars);
    expect(tile.header.depth).toBe(0);
    expect(tile.header.schemaVersion).toBe(2);

    for (let i = 0; i < stars; i++) {
      const devId = tile.devId[i];
      const galaxyId = tile.galaxyId[i];
      const colorCode = tile.colorClass[i];
      const brightnessCode = tile.brightnessClass[i];
      const radius = tile.radius[i];
      const mass = tile.metricMass[i];
      const recent = tile.metricRecent[i];
      const impact = tile.metricImpact[i];
      // Guard do `noUncheckedIndexedAccess` em TypedArray: `i < starCount` garante que
      // todos os valores existem; o guard nunca dispara.
      if (
        devId === undefined ||
        galaxyId === undefined ||
        colorCode === undefined ||
        brightnessCode === undefined ||
        radius === undefined ||
        mass === undefined ||
        recent === undefined ||
        impact === undefined
      ) {
        continue;
      }

      // devId sequencial 1..N (ordem de escrita, nao o array original re-comparado).
      expect(devId).toBe(i + 1);
      // galaxyId e as classes ficam nas faixas dos encodings u8/u16.
      expect(galaxyId).toBeGreaterThanOrEqual(0);
      expect(galaxyId).toBeLessThan(12);
      expect(colorCode).toBeGreaterThanOrEqual(0);
      expect(colorCode).toBeLessThan(5);
      expect(brightnessCode).toBeGreaterThanOrEqual(0);
      expect(brightnessCode).toBeLessThan(6);

      // Radius e a raiz quadrada da massa: starRadius(mass) == sqrt(mass) gravado em f32.
      expect(Math.abs(radius - Math.sqrt(mass))).toBeLessThan(1e-3);
      // Atividade recente nunca supera a massa (fator 0.6*sqrt(u) da calibracao).
      expect(recent).toBeLessThanOrEqual(mass);
      // starsReceived fica no cap u32 do tile (1e6) — o Box-Muller extremo nao vaza.
      expect(impact).toBeGreaterThanOrEqual(0);
      expect(impact).toBeLessThanOrEqual(1_000_000);
    }

    // Posicoes dentro do bbox do header (f32, comparacao exata: floor/ceil para fora).
    for (let i = 0; i < stars; i++) {
      // Indices literais: `bboxMin`/`bboxMax` sao tuplas (Vec3) e indexar com variavel
      // sob `noUncheckedIndexedAccess` devolveria `number | undefined`.
      const x = tile.position[i * 3] ?? 0;
      const y = tile.position[i * 3 + 1] ?? 0;
      const z = tile.position[i * 3 + 2] ?? 0;
      expect(x).toBeGreaterThanOrEqual(tile.header.bboxMin[0]);
      expect(x).toBeLessThanOrEqual(tile.header.bboxMax[0]);
      expect(y).toBeGreaterThanOrEqual(tile.header.bboxMin[1]);
      expect(y).toBeLessThanOrEqual(tile.header.bboxMax[1]);
      expect(z).toBeGreaterThanOrEqual(tile.header.bboxMin[2]);
      expect(z).toBeLessThanOrEqual(tile.header.bboxMax[2]);
    }

    // Tamanho exato do layout da errata (40 + 36N), aritmetica literal.
    expect(result.buffer.byteLength).toBe(40 + stars * 36);
  });
});

describe('performance — criterio 6: 1M estrelas em menos de 30s', () => {
  it(
    'generateSyntheticTile com 1.000.000 estrelas termina em menos de 30.000 ms',
    { timeout: 35_000 },
    () => {
      const started = performance.now();
      const result = generateSyntheticTile({ stars: 1_000_000, seed: 0x47554e49 });
      const elapsedMs = performance.now() - started;

      expect(elapsedMs).toBeLessThan(30_000);
      // Sem corte silencioso: 1M pedido = 1M no tile (40 + 36 * 1M = 36.000.040 bytes).
      expect(result.buffer.byteLength).toBe(40 + 1_000_000 * 36);
      // Sanidade da soma: as contagens fecham o total.
      const totalCounted = Object.values(result.colorCounts).reduce((a, b) => a + b, 0);
      expect(totalCounted).toBe(1_000_000);
    },
  );
});
