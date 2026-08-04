/**
 * Gerador de universo sintetico para desenvolvimento (GU-006).
 *
 * O proposito deste modulo e DESACOPLAR o Squad Universo do Squad Dados: `@gu/universe` e
 * `apps/web` precisam de tiles + manifest para renderizar, e eles nao podem esperar o
 * backfill completo do GH Archive (~9B eventos, gate GU-108). Com o gerador, um dev roda
 *
 *   pnpm --filter @gu/schema gen-synthetic --stars 1000000 --out ./tmp/universe
 *
 * e ganha um universo local servivel por HTTP estatico, com a MESMA forma dos dados de
 * producao (o codec binario e o schema do manifest sao os reais).
 *
 * ## Regras inviolaveis respeitadas aqui
 *
 * - **Limiares em `classification.ts` (regra #2):** o gerador amostra `commitsTotal` e
 *   `commits12m` e chama `colorClass`/`brightnessClass`/`starRadius` — nunca reimplementa
 *   os limiares, nem "para otimizar". Se a calibracao de distribuicao mudar, os limiares
 *   continuam sendo os do projeto.
 * - **`encodeTile` e o unico writer (regra #4):** nenhum byte de tile e escrito a mao aqui.
 * - **Determinismo:** PRNG proprio (mulberry32), seed fixa por default, `version` do
 *   manifest fixo por default. Mesma seed -> mesmos bytes, sempre. `Math.random()` e
 *   `Date.now()` estao proibidos neste arquivo (o `performance.now()` do CLI/testes so mede
 *   tempo, nao alimenta nenhum byte).
 * - **Sem corte silencioso (regra #6):** 1M de estrelas pedidas = 1M no tile. O
 *   `tile_capacity` do manifest declara o numero exato gerado.
 * - **Metica honesta (regra #7):** `language_coverage_pct` e calculado dos commits reais
 *   gerados (excluindo a galaxia `unknown`), nao um numero inventado.
 *
 * ## O universo sintetico diverge do de producao (deliberado, registrado)
 *
 * - **Octree de profundidade 0**: um unico tile raiz `0/0/0/0.bin`. `max_depth: 0` e
 *   `tile_capacity === stars` (nao 8192 do ADR): o ADR descreve o octree de producao de
 *   30M devs; aqui o manifest declara a verdade do universo sintetico, sem corte.
 * - **`tile_index_url: "tile_index.bin"` aponta para um arquivo que NAO e criado.** O
 *   formato do indice de tiles e contrato de GU-601 (a arvore de bboxes); inventar um
 *   formato agora criaria uma segunda fonte de verdade. O cliente de dev que tentar
 *   carregar o indice recebe 404, e o universo de 1 tile nao precisa dele — `root_tile` e
 *   conhecido do manifest.
 * - **Sem repos/orgs/nebulas**: `meta.total_repos`, `total_orgs`, `total_nebulas` e os
 *   arrays `nebulas[]`/`constellations[]` sao honestamente `0`/vazios — o gerador nao
 *   fabrica dados que nao tem.
 *
 * ## Calibracao da distribuicao de commits (lei de potencia piecewise)
 *
 * O GH Archive real mostra cauda pesada (poucos devs com milhares de commits). Cada faixa
 * de `colorClass` e uma lei de potencia truncada `p(x) ~ x^exponent` amostrada por CDF
 * inversa (com `exponent < -1` para concentrar massa perto do limite inferior):
 *
 * | faixa (commits)      | classe         | fracao | expoente |
 * |----------------------|----------------|--------|----------|
 * | [0, 99]              | dwarf_blue     | 0.70   | -1.5     |
 * | [100, 499]           | dwarf_white    | 0.17   | -2.0     |
 * | [500, 1999]          | giant_yellow   | 0.08   | -2.5     |
 * | [2000, 9999]         | giant_orange   | 0.04   | -2.5     |
 * | [10000, 500000]      | supergiant_red | 0.01   | -2.5     |
 *
 * Resultado esperado em 200k estrelas: ~70% anas azuis, ~17% brancas, ~8% amarelas, ~4%
 * laranjas, ~1% vermelhas — os limiares de `colorClass()` (GU-003) decidem a classe FINAL,
 * a calibracao acima so decide o que amostrar. O teto de 500k existe porque o GH Archive
 * nao tem devs com muito mais que isso em commits publicos desde 2011-02-12, e mantem as
 * metricas dentro do `u32` do tile.
 *
 * Nota: uma lei de potencia com `exponent < -1` nao e normalizavel a partir de 0 (a
 * integral impropria diverge), entao a faixa azul amostra de [1, 100] e subtrai 1 — mesma
 * forma, eixo deslocado.
 *
 * `commits12m` e correlacionado com a massa (fator `u^(1/2) * 0.6`): um dev de 1000
 * commits totais tem em media 600 na janela de 12 meses, e `commits12m <= commitsTotal`
 * sempre. `starsReceived` e lognormal-ish independente (`exp(-1 + 2.5*g)` com gaussiana
 * de Box-Muller, cap 1e6) — ~34% das estrelas ficam com 0 stars, como no mundo real.
 */

import { dirname, join } from 'node:path';
import { mkdirSync, writeFileSync } from 'node:fs';
import {
  GALAXY_COLORS,
  TILE_SCHEMA_VERSION,
  type ColorClass,
  type GalaxyLanguage,
} from '../constants.js';
import { brightnessClass, colorClass, starRadius } from '../classification.js';
import type { Vec3 } from '../entities.js';
import { encodeTile, type TileStarInput } from '../tile-codec.js';
import {
  UniverseManifestSchema,
  type ManifestBounds,
  type UniverseManifest,
} from '../manifest.js';

// ---------------------------------------------------------------------------------------
// PRNG deterministico
// ---------------------------------------------------------------------------------------

/**
 * Seed padrao das geracoes: `0x47554e49` = bytes "GUNI" (mesmo valor de `TILE_MAGIC`, por
 * coincidencia intencional). Fixa para que dois devs rodando o CLI sem `--seed` gerem o
 * MESMO universo byte a byte.
 */
export const DEFAULT_SYNTHETIC_SEED = 0x47554e49;

/**
 * mulberry32: PRNG de 32 bits deterministico por seed, sem dependencia externa. Funcao
 * pura — mesma seed, mesma sequencia, em qualquer maquina/Node. Retorna valores em
 * `[0, 1)`. E o MESMO algoritmo que `tile-codec.test.ts` usa para seus dados de teste.
 */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ---------------------------------------------------------------------------------------
// Lei de potencia piecewise (calibracao acima, no cabecalho)
// ---------------------------------------------------------------------------------------

interface CommitBand {
  /** Limite inferior INCLUSIVE da faixa. */
  readonly min: number;
  /** Limite superior INCLUSIVE da faixa. */
  readonly max: number;
  /** Fracao das estrelas amostrada nesta faixa. Soma de todas: 1.0. */
  readonly weight: number;
  /** Expoente da lei de potencia truncada (sempre < -1: cauda pesada). */
  readonly exponent: number;
}

/**
 * Calibracao da distribuicao de commits (ver cabecalho). Ordem irrelevante para a
 * matematica (a faixa e escolhida por CDF cumulativa), mas mantida crescente por legibilidade.
 */
const COMMIT_BANDS: readonly CommitBand[] = [
  { min: 0, max: 99, weight: 0.7, exponent: -1.5 },
  { min: 100, max: 499, weight: 0.17, exponent: -2.0 },
  { min: 500, max: 1999, weight: 0.08, exponent: -2.5 },
  { min: 2000, max: 9999, weight: 0.04, exponent: -2.5 },
  { min: 10000, max: 500_000, weight: 0.01, exponent: -2.5 },
];

// Guarda-corpo do modulo: se alguem recalibrar as faixas e a soma dos pesos deixar de ser
// 1, o modulo falha ao carregar (fail fast) em vez de o laco `sampleCommits` engolir a
// ultima faixa em silencio. Tolerancia de float para 0.7+0.17+... != 1.0 exato em binario.
const COMMIT_BANDS_TOTAL = COMMIT_BANDS.reduce((acc, band) => acc + band.weight, 0);
if (Math.abs(COMMIT_BANDS_TOTAL - 1) > 1e-9) {
  throw new Error(
    `calibracao de faixas de commits invalida: pesos somam ${COMMIT_BANDS_TOTAL}, esperado 1`,
  );
}

/**
 * Amostra uma lei de potencia truncada em [lo, hi] por CDF inversa.
 *
 * Para expoente `alpha < -1`, seja `gamma = -(alpha+1) > 0`; a CDF inversa fica
 * `x = (lo^-gamma + u * (hi^-gamma - lo^-gamma))^(-1/gamma)`, sempre positiva para
 * `u in [0,1]` (o termo interno decresce de `lo^-gamma` a `hi^-gamma`). `Math.floor` + clamp
 * garantem resultado inteiro dentro da faixa (o caso `u` -> 1 pode dar `hi` exato).
 */
function samplePowerLawBand(rand: () => number, lo: number, hi: number, exponent: number): number {
  const gamma = -(exponent + 1);
  const loG = Math.pow(lo, -gamma);
  const hiG = Math.pow(hi, -gamma);
  const u = rand();
  const raw = Math.pow(loG + u * (hiG - loG), -1 / gamma);
  return Math.min(hi, Math.max(lo, Math.floor(raw)));
}

/** Amostra `commitsTotal` escolhendo a faixa por CDF cumulativa e a faixa por CDF inversa. */
function sampleCommits(rand: () => number): number {
  const u = rand();
  let acc = 0;
  for (const band of COMMIT_BANDS) {
    acc += band.weight;
    if (u < acc) {
      // Faixa que comeca em 0 nao aceita lei de potencia com expoente < -1 (integral
      // impropria diverge): amostra de [1, max+1] e desloca o eixo em -1.
      const lo = band.min === 0 ? 1 : band.min;
      const hi = band.min === 0 ? band.max + 1 : band.max;
      return samplePowerLawBand(rand, lo, hi, band.exponent) - (band.min === 0 ? 1 : 0);
    }
  }
  // Inalcancavel: `rand()` < 1 sempre e a soma dos pesos e exatamente 1 (validada na
  // carga do modulo acima). O fallback so satisfaz a analise de fluxo do TS.
  return 0;
}

/**
 * Amostra `commits12m` correlacionado com a massa: `round(commitsTotal * 0.6 * sqrt(u))`.
 * O fator nunca passa de 0.6, entao a janela de 12 meses nunca supera o total — a classe
 * de brilho (GU-003, secoes 3/4 independentes) sai sempre coerente com a massa.
 */
function sampleCommits12m(rand: () => number, commitsTotal: number): number {
  return Math.round(commitsTotal * 0.6 * Math.sqrt(rand()));
}

/**
 * Gaussiana padrao por Box-Muller, alimentada pelo PRNG (nunca `Math.random`). Consome
 * EXATAMENTE 2 valores da sequencia — a ordem de consumo documentada em
 * `generateSyntheticTile` depende disso.
 */
function gaussian(rand: () => number): number {
  // `u1 === 0` daria `Math.log(0) = -Infinity`; o EPSILON preserva a forma e so desloca
  // a cauda em ~8.5 sigma, que o cap de `sampleStarsReceived` absorve de qualquer forma.
  const u1 = rand();
  const u2 = rand();
  const safe = u1 === 0 ? Number.EPSILON : u1;
  return Math.sqrt(-2 * Math.log(safe)) * Math.cos(2 * Math.PI * u2);
}

/**
 * Amostra `starsReceived` (metricImpact): lognormal-ish independente da massa,
 * `floor(exp(-1 + 2.5*g))` com cap de 1e6 (u32 do tile). `g < 0.4` (~34% dos casos)
 * produz `exp(...) < 1`, logo `floor = 0` — uma fracao de estrelas sem stars, como no
 * mundo real. O `Math.min` absorve `Infinity` (caso extremo do Box-Muller) e qualquer
 * valor acima do cap — `metricImpact` nunca chega truncado ao `setUint32` do codec.
 */
function sampleStarsReceived(rand: () => number): number {
  const raw = Math.exp(-1 + 2.5 * gaussian(rand));
  return Math.min(1_000_000, Math.floor(raw));
}

// ---------------------------------------------------------------------------------------
// Galaxias: pesos, posicoes fixas, raios
// ---------------------------------------------------------------------------------------

/**
 * Fracao de estrelas por galaxia (ordem irrelevante; a normalizacao acontece em
 * `resolveGalaxyWeights`). Soma 1.0 (modulo float). `unknown` e uma fatia REAL de 7% — o
 * universo sintetico exercita a galaxia cinza de "linguagem nao resolvida", que a ADR de
 * atribuicao de linguagem manda nunca esconder.
 */
export const DEFAULT_GALAXY_WEIGHTS: Readonly<Record<GalaxyLanguage, number>> = {
  JavaScript: 0.22,
  TypeScript: 0.15,
  Python: 0.12,
  Java: 0.08,
  Rust: 0.06,
  Go: 0.05,
  'C++': 0.05,
  PHP: 0.04,
  Ruby: 0.03,
  Swift: 0.03,
  other: 0.1,
  unknown: 0.07,
};

/** Galaxia sintetica: chave de `GALAXY_COLORS` + layout espacial fixo. */
export interface SyntheticGalaxy {
  /** Chave de `GALAXY_COLORS` — vira `id` e `name` no manifest. */
  readonly language: GalaxyLanguage;
  /** Peso normalizado (soma 1.0 entre as 12). */
  readonly weight: number;
  /** Posicao FIXA no espaco (SDD Secao 5): independente da seed. */
  readonly position: Vec3;
  /** Raio da esfera que contem as estrelas da galaxia. Fixo, independente da seed. */
  readonly radius: number;
}

/**
 * Posicao da galaxia `i`: espiral com angulo dourado (SDD Secao 5, "posicoes fixas entre
 * snapshots" — o gerador sintetico e o primeiro cliente dessa regra). `radius_i = 400 +
 * i*180`, `angle = i*2.39996`, `z` fino e centralizado.
 */
function galaxyPosition(i: number): Vec3 {
  const radius = 400 + i * 180;
  const angle = i * 2.39996;
  const z = (i - 5.5) * 20;
  return [radius * Math.cos(angle), radius * Math.sin(angle), z];
}

/**
 * Raio da galaxia: cresce com a raiz quadrada do peso (densidade superficial constante —
 * galaxia com o dobro de estrelas tem raio ~1.41x). Fixo por construcao, pois os pesos
 * default sao fixos.
 */
function galaxyRadius(weight: number): number {
  return 100 + 260 * Math.sqrt(weight);
}

/**
 * Resolve os pesos de galaxia: defaults + sobrescritas parciais de `opts.weights`,
 * normalizados para somar 1.0. A ordem e a de `Object.keys(GALAXY_COLORS)` (ordem de
 * insercao de um literal, estavel) — e ESSA ordem que define o indice `u16` de `galaxyId`
 * no tile: indice 0 = JavaScript, indice 11 = unknown.
 */
function resolveGalaxyWeights(
  overrides: Partial<Record<GalaxyLanguage, number>> | undefined,
): readonly SyntheticGalaxy[] {
  const merged: Record<GalaxyLanguage, number> = { ...DEFAULT_GALAXY_WEIGHTS, ...overrides };
  const languages = Object.keys(GALAXY_COLORS) as readonly GalaxyLanguage[];

  let total = 0;
  for (const language of languages) {
    const weight = merged[language];
    if (weight === undefined || !Number.isFinite(weight) || weight < 0) {
      throw new Error(`peso invalido para a galaxia ${language}: ${String(weight)}`);
    }
    total += weight;
  }
  if (total === 0) {
    throw new Error('a soma dos pesos de galaxia e 0 — impossivel distribuir estrelas');
  }

  return languages.map((language, i) => ({
    language,
    weight: merged[language] / total,
    position: galaxyPosition(i),
    radius: galaxyRadius(merged[language] / total),
  }));
}

/**
 * Posicao de uma estrela dentro da esfera da galaxia: raio `R * u^(1/3)` (uniforme no
 * VOLUME, nao na casca — mais estrelas perto do nucleo, como numa galaxia real),
 * azimute com o angulo dourado do SDD (SDD Secao 5) + ruido do PRNG, e `z` achatado
 * (disco fino, espessura 20% do raio). Garantia geometrica: `proj^2 + zOff^2 = r^2 <= R^2`,
 * entao a estrela fica dentro da esfera — e, portanto, dentro dos `bounds` do manifest,
 * que sao calculados das esferas das galaxias.
 */
function sampleStarPosition(
  rand: () => number,
  galaxy: SyntheticGalaxy,
  starIndex: number,
): Vec3 {
  const r = galaxy.radius * Math.cbrt(rand());
  const theta = starIndex * 2.39996 + 2 * Math.PI * rand();
  const zOff = r * (2 * rand() - 1) * 0.2;
  const proj = Math.sqrt(Math.max(0, r * r - zOff * zOff));
  return [
    galaxy.position[0] + proj * Math.cos(theta),
    galaxy.position[1] + proj * Math.sin(theta),
    galaxy.position[2] + zOff,
  ];
}

// ---------------------------------------------------------------------------------------
// Bounds do universo
// ---------------------------------------------------------------------------------------

/**
 * Bounds do universo: a menor caixa (arredondada PARA FORA, floor/ceil) que contem as
 * esferas de todas as galaxias. Como toda estrela esta dentro da esfera da sua galaxia
 * (`sampleStarPosition`), o bbox do header do tile — que recebe ESTES MESMOS valores —
 * contem todas as posicoes. Nada hardcoded: deriva do layout.
 */
function computeBounds(galaxies: readonly SyntheticGalaxy[]): ManifestBounds {
  // Indices literais 0/1/2 e nao um laco: `Vec3` e tupla, e indexar tupla com variavel
  // sob `noUncheckedIndexedAccess` devolveria `number | undefined` (mesmo padrao de
  // `tile-codec.ts`).
  let minX = Infinity;
  let minY = Infinity;
  let minZ = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let maxZ = -Infinity;
  for (const galaxy of galaxies) {
    minX = Math.min(minX, galaxy.position[0] - galaxy.radius);
    maxX = Math.max(maxX, galaxy.position[0] + galaxy.radius);
    minY = Math.min(minY, galaxy.position[1] - galaxy.radius);
    maxY = Math.max(maxY, galaxy.position[1] + galaxy.radius);
    minZ = Math.min(minZ, galaxy.position[2] - galaxy.radius);
    maxZ = Math.max(maxZ, galaxy.position[2] + galaxy.radius);
  }
  return {
    min: [Math.floor(minX), Math.floor(minY), Math.floor(minZ)],
    max: [Math.ceil(maxX), Math.ceil(maxY), Math.ceil(maxZ)],
  };
}

// ---------------------------------------------------------------------------------------
// API publica: generateSyntheticTile
// ---------------------------------------------------------------------------------------

/** Opcoes de `generateSyntheticTile`. */
export interface SyntheticTileOptions {
  /** Numero de estrelas a gerar. Obrigatorio, inteiro >= 0 (0 = tile vazio de 40 bytes). */
  readonly stars: number;
  /** Seed do PRNG. Default: `DEFAULT_SYNTHETIC_SEED` (mesmo universo para todos os devs). */
  readonly seed?: number;
  /** Sobrescrita parcial dos pesos de galaxia (sobre `DEFAULT_GALAXY_WEIGHTS`). */
  readonly weights?: Partial<Record<GalaxyLanguage, number>>;
}

/**
 * Resultado de `generateSyntheticTile`. O `buffer` e o tile binario real (codec de GU-004);
 * as contagens existem para que testes e chamadores verifiquem propriedades da geracao
 * sem re-derivar do buffer.
 */
export interface SyntheticTileResult {
  /** O tile codificado: `40 + 36 * stars` bytes, valido para `decodeTile`. */
  readonly buffer: ArrayBuffer;
  /** Bounds do universo — os MESMOS gravados no header do tile e no manifest. */
  readonly bounds: ManifestBounds;
  /** As 12 galaxias na ordem de `GALAXY_COLORS` (indice = `galaxyId` u16 do tile). */
  readonly galaxies: readonly SyntheticGalaxy[];
  /** Contagem de estrelas por classe de cor. */
  readonly colorCounts: Readonly<Record<ColorClass, number>>;
  /** Contagem de estrelas por galaxia. */
  readonly galaxyCounts: Readonly<Record<GalaxyLanguage, number>>;
  /** Soma de `commitsTotal` por galaxia (alimenta `stats` do manifest e a cobertura). */
  readonly galaxyCommits: Readonly<Record<GalaxyLanguage, number>>;
  /** As estrelas geradas, na ordem de escrita no tile. `devId` = indice + 1. */
  readonly stars: readonly TileStarInput[];
}

/**
 * Gera um tile sintetico completo. Deterministico: mesma seed, mesmos bytes — nao ha
 * `Math.random`, `Date.now` nem clock no caminho dos dados.
 *
 * Ordem de consumo do PRNG por estrela (fixa, documentada para que uma mudanca de
 * calibracao seja uma mudanca de sequencia consciente): 1 galaxia, 2 faixa de commits,
 * 3 commits na faixa, 4 fator de commits12m, 5-6 Box-Muller de starsReceived, 7 distancia
 * na galaxia, 8 azimute, 9 altura `z`.
 */
export function generateSyntheticTile(options: SyntheticTileOptions): SyntheticTileResult {
  const { stars } = options;
  if (!Number.isInteger(stars) || stars < 0) {
    throw new Error(`stars deve ser um inteiro >= 0, recebido: ${String(stars)}`);
  }

  const rand = mulberry32(options.seed ?? DEFAULT_SYNTHETIC_SEED);
  const galaxies = resolveGalaxyWeights(options.weights);
  const bounds = computeBounds(galaxies);

  const colorCounts: Record<ColorClass, number> = {
    dwarf_blue: 0,
    dwarf_white: 0,
    giant_yellow: 0,
    giant_orange: 0,
    supergiant_red: 0,
  };
  const galaxyCounts: Record<GalaxyLanguage, number> = {
    JavaScript: 0,
    TypeScript: 0,
    Python: 0,
    Rust: 0,
    Go: 0,
    Java: 0,
    'C++': 0,
    Ruby: 0,
    PHP: 0,
    Swift: 0,
    other: 0,
    unknown: 0,
  };
  const galaxyCommits: Record<GalaxyLanguage, number> = {
    JavaScript: 0,
    TypeScript: 0,
    Python: 0,
    Rust: 0,
    Go: 0,
    Java: 0,
    'C++': 0,
    Ruby: 0,
    PHP: 0,
    Swift: 0,
    other: 0,
    unknown: 0,
  };

  // Array materializado de proposito: `encodeTile` e o UNICO writer permitido (regra #4),
  // e ele consome `TileStarInput[]` — decisao 10 da task aceita o pico de O(universo)
  // para o universo sintetico (1M estrelas ~ 300MB); o octree de producao (GU-601) e quem
  // precisa de streaming, e ele nao usa este caminho.
  const tileStars: TileStarInput[] = new Array(stars);

  for (let i = 0; i < stars; i++) {
    // 1. galaxia por CDF cumulativa dos pesos normalizados.
    const pick = rand();
    let acc = 0;
    let galaxyId = galaxies.length - 1;
    for (let g = 0; g < galaxies.length; g++) {
      const galaxy = galaxies[g];
      if (galaxy === undefined) break;
      acc += galaxy.weight;
      if (pick < acc) {
        galaxyId = g;
        break;
      }
    }

    // 2-3. commits totais por lei de potencia piecewise.
    const commitsTotal = sampleCommits(rand);
    // 4. commits dos ultimos 12 meses, correlacionado com a massa.
    const commits12m = sampleCommits12m(rand, commitsTotal);
    // 5-6. stars recebidas, lognormal-ish independente.
    const starsReceived = sampleStarsReceived(rand);
    // 7-9. posicao dentro da esfera da galaxia.
    const galaxy = galaxies[galaxyId];
    if (galaxy === undefined) throw new Error('galaxia inexistente — calibracao quebrada');
    const position = sampleStarPosition(rand, galaxy, i);

    const star: TileStarInput = {
      // devId sequencial 1..N: chave estavel de 32 bits, como o `actor_id` de producao.
      devId: i + 1,
      position,
      galaxyId,
      // Classificacao DELEGADA a `classification.ts` — o gerador nunca replica limiares.
      colorClass: colorClass(commitsTotal),
      brightnessClass: brightnessClass(commits12m),
      radius: starRadius(commitsTotal),
      metricMass: commitsTotal,
      metricRecent: commits12m,
      metricImpact: starsReceived,
    };
    tileStars[i] = star;

    colorCounts[star.colorClass] += 1;
    galaxyCounts[galaxy.language] += 1;
    galaxyCommits[galaxy.language] += commitsTotal;
  }

  const buffer = encodeTile({
    depth: 0,
    bboxMin: bounds.min,
    bboxMax: bounds.max,
    stars: tileStars,
  });

  return {
    buffer,
    bounds,
    galaxies,
    colorCounts,
    galaxyCounts,
    galaxyCommits,
    stars: tileStars,
  };
}

// ---------------------------------------------------------------------------------------
// API publica: generateSyntheticUniverse
// ---------------------------------------------------------------------------------------

/**
 * `version` default do manifest: fixo (ISO-8601 UTC) para que dois runs com a mesma seed
 * produzam manifest.json byte-identico — o `version` e tambem o segmento de diretorio das
 * URLs de tile (GU-005), entao um timestamp real quebraria o determinismo. Sobreponivel
 * por `opts.version` quando o dev quiser versionar explicitamente.
 */
export const SYNTHETIC_VERSION = '2026-01-01T00:00:00Z';

/** Opcoes de `generateSyntheticUniverse` — `SyntheticTileOptions` + diretorio e versao. */
export interface SyntheticUniverseOptions extends SyntheticTileOptions {
  /** Diretorio de saida (criado recursivamente). `manifest.json` + `tiles/0/0/0/0.bin`. */
  readonly outDir: string;
  /** ISO-8601 UTC para o `version` do manifest. Default: `SYNTHETIC_VERSION`. */
  readonly version?: string;
}

/** Resultado de `generateSyntheticUniverse`. */
export interface SyntheticUniverseResult {
  /** Diretorio onde o universo foi gravado (mesmo `opts.outDir`). */
  readonly dir: string;
  /** O manifest VALIDADO por `UniverseManifestSchema` (o mesmo gravado em disco). */
  readonly manifest: UniverseManifest;
  /** Bytes do tile raiz (`40 + 36 * stars`). */
  readonly tileBytes: number;
  /** Bytes do `manifest.json` gravado. */
  readonly manifestBytes: number;
  /** Estrelas geradas (== `meta.total_devs`). */
  readonly stars: number;
  /** Milissegundos da geracao + escrita (apenas metricas; nao alimenta nenhum byte). */
  readonly elapsedMs: number;
}

/**
 * Gera o universo sintetico completo em disco, servivel por qualquer HTTP estatico:
 * `manifest.json` na raiz + `tiles/0/0/0/0.bin` (o unico tile, `max_depth: 0`).
 *
 * O manifest e validado por `UniverseManifestSchema` ANTES de gravar (mesma disciplina do
 * writer de producao, GU-604): um manifest invalido aborta a gravacao em vez de poluir o
 * diretorio de dev com lixo que o cliente rejeitaria.
 */
export function generateSyntheticUniverse(
  options: SyntheticUniverseOptions,
): SyntheticUniverseResult {
  const started = performance.now();
  const { outDir } = options;

  const tile = generateSyntheticTile(options);

  let totalCommits = 0;
  for (const commits of Object.values(tile.galaxyCommits)) totalCommits += commits;
  const unknownCommits = tile.galaxyCommits.unknown;
  // Cobertura honesta (regra #7): commits em galaxias resolvidas / commits totais.
  // Com 0 commits totais a fracao e indefinida; declarar 100 e o mais honesto (nao existe
  // massa fora da cobertura). Arredondado, como pede a task.
  const languageCoveragePct =
    totalCommits === 0 ? 100 : Math.round(100 * (1 - unknownCommits / totalCommits));

  const manifest: UniverseManifest = {
    // `version` fixo por default — ver `SYNTHETIC_VERSION`.
    version: options.version ?? SYNTHETIC_VERSION,
    // Major = `TILE_SCHEMA_VERSION` por regra de GU-005 (sem segunda constante de versao):
    // o tile gravado tem o mesmo major no header u16. `2.0.0` hoje; muda com a constante.
    schema_version: `${TILE_SCHEMA_VERSION}.0.0`,
    bounds: tile.bounds,
    meta: {
      total_devs: options.stars,
      // O universo sintetico NAO fabrica repos/orgs/nebulas: declarar 0 e honesto, e o
      // recorte `0 de 0` e aceito por `refineRecorte` do schema.
      total_repos: 0,
      total_orgs: 0,
      total_nebulas: 0,
      constellations_included: 0,
      nebulas_included: 0,
      language_coverage_pct: languageCoveragePct,
      // O universo sintetico nao tem pipeline_runs: a cobertura da metrica de commits
      // e o estado honesto "nada ingerido" — janela declarada nao pode ser vazia no
      // manifest (schema), entao usa a janela sintetica; com contagens zeradas o status
      // so combina com 'unavailable' (refineCommitCoverage, ADR-20260802/GU-109).
      commit_coverage: {
        window_start: '2011-02-12',
        window_end: '2011-02-12',
        pushes_with_commit_count: 0,
        pushes_without_commit_count: 0,
        status: 'unavailable',
      },
    },
    galaxies: tile.galaxies.map((galaxy) => ({
      id: galaxy.language,
      name: galaxy.language,
      color: GALAXY_COLORS[galaxy.language],
      position: [...galaxy.position],
      radius: galaxy.radius,
      stats: {
        dev_count: tile.galaxyCounts[galaxy.language],
        total_commits: tile.galaxyCommits[galaxy.language],
      },
    })),
    nebulas: [],
    constellations: [],
    octree: {
      max_depth: 0,
      root_tile: '0/0/0/0',
      // Divergencia honesta do 8192 do ADR: o ADR descreve o octree de producao; aqui o
      // manifest declara a verdade do universo sintetico (1 tile, sem corte). Minimo 1
      // porque o schema exige tile_capacity >= 1, mesmo com 0 estrelas.
      tile_capacity: Math.max(1, options.stars),
    },
    // Arquivo NAO criado — o formato do indice de tiles e contrato de GU-601. Ver o
    // cabecalho deste arquivo.
    tile_index_url: 'tile_index.bin',
  };

  const validation = UniverseManifestSchema.safeParse(manifest);
  if (!validation.success) {
    throw new Error(
      `manifest sintetico invalido — nao gravando nada: ${validation.error.issues
        .map((issue) => `${issue.path.join('.')}: ${issue.message}`)
        .join('; ')}`,
    );
  }

  // Escrita com fs sincrono: o CLI e um build local, e sinalizar erro na hora do dev ver
  // e melhor do que um retry silencioso. `tiles/0/0/0/0.bin` espelha o layout de URL de
  // producao (`/tiles/{version}/{depth}/{x}/{y}/{z}.bin`), sem o segmento de versao.
  const tilePath = join(outDir, 'tiles', '0', '0', '0', '0.bin');
  const manifestPath = join(outDir, 'manifest.json');
  mkdirSync(dirname(tilePath), { recursive: true });
  writeFileSync(tilePath, new Uint8Array(tile.buffer));
  const manifestJson = JSON.stringify(validation.data, null, 2);
  writeFileSync(manifestPath, manifestJson, 'utf8');

  return {
    dir: outDir,
    manifest: validation.data,
    tileBytes: tile.buffer.byteLength,
    manifestBytes: manifestJson.length,
    stars: options.stars,
    elapsedMs: performance.now() - started,
  };
}
