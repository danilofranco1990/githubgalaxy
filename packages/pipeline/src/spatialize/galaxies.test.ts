// Testes do posicionamento das galaxias — GU-501 (L5-01).
//
// Parte 1 — unit (sem rede): hash FNV-1a estavel e bem distribuido (aceite #2),
//   posicao deterministica do id (mesmo id -> mesmo ponto, duas execucoes),
//   raio proporcional a sqrt(dev_count) (aceite #3), 'unknown' na periferia
//   (aceite #4), zona mista no centro sem colidir (aceite #5), NENHUMA
//   sobreposicao (aceite #6 — conjunto das 12 da paleta + ~200 linguagens
//   Linguist) e resolucao de colisoes deterministica.
// Parte 2 — SQL: forma das constantes (GROUP BY, substituicao atomica) e prova
//   de que NENHUM limiar de geometria vaza para o SQL — regra inviolavel #2.
// Parte 3 — fluxo com fakes: GROUP BY -> galaxias na tabela, devs sem
//   galaxy_id contados (regra 6), substituicao atomica em transacao
//   (DELETE + INSERT + ROLLBACK em falha), pipeline_runs e relatorio.
// Parte 4 — CLI com deps injetaveis: parse dos flags e o caminho inteiro.
// Parte 5 — integracao real PG (skipIf probe, banco universe_test_galaxies):
//   migration 014 aplica, grupo de devs vira galaxias, re-run idempotente com
//   as mesmas posicoes (aceite #6).

import type { Pool, PoolClient } from 'pg';
import { describe, expect, it, beforeAll, afterAll } from 'vitest';
import { parseSpatializeGalaxiesArgs, runSpatializeGalaxies } from '../cli.js';
import {
  DELETE_GALAXIES_SQL,
  GALAXIES_GROUP_SQL,
  GALAXY_COLLISION_MAX_ITERATIONS,
  GALAXY_MIXED_RADIUS_FACTOR,
  GALAXY_OVERLAP_MARGIN,
  GALAXY_RADIUS_MIN,
  GALAXY_RADIUS_SCALE,
  GALAXY_SPIRAL_CLEARANCE,
  GALAXY_SPIRAL_RATIO,
  GALAXY_SPIRAL_R_MIN,
  GALAXY_SPIRAL_TURNS,
  GALAXY_UNKNOWN_OFFSET_FRAC,
  GALAXY_Z_SPREAD,
  INSERT_GALAXIES_SQL,
  INSERT_RUN_DONE_SQL,
  INSERT_RUN_RUNNING_SQL,
  MIXED_GALAXY_ID,
  UNKNOWN_GALAXY_ID,
  buildGalaxyLayout,
  formatGalaxiesReport,
  galaxyHashFractions,
  galaxyRadius,
  galaxyRingPosition,
  galaxySpiralPosition,
  resolveGalaxyOverlaps,
  spatializeGalaxies,
  type GalaxyGroup,
  type PlacedGalaxy,
} from './galaxies.js';

// ---------------------------------------------------------------------------
// Conjuntos de galaxias (reais e sinteticos)
// ---------------------------------------------------------------------------

/** Dev counts plausiveis para o universo de 30M devs (maior galaxia ~7M). */
const PALETTE_DEVS: Readonly<Record<string, number>> = {
  JavaScript: 6_600_000,
  TypeScript: 4_500_000,
  Python: 3_600_000,
  Java: 2_400_000,
  Rust: 1_800_000,
  Go: 1_500_000,
  'C++': 1_500_000,
  PHP: 1_200_000,
  Ruby: 900_000,
  Swift: 900_000,
  other: 3_000_000,
  [UNKNOWN_GALAXY_ID]: 2_100_000,
  [MIXED_GALAXY_ID]: 3_200_000,
};

/** Grupo da paleta (12 galaxias + unknown + mixed) com commits deterministicos. */
function paletteGroups(): GalaxyGroup[] {
  return Object.entries(PALETTE_DEVS).map(([id, devCount]) => ({
    id,
    devCount,
    totalCommits: devCount * 150,
  }));
}

/** ~200 nomes de linguagens Linguist reais (o "conjunto real" do ADR). */
const LINGUIST_LANGUAGES: readonly string[] = [
  '1C Enterprise', '4D', 'ABAP', 'ABNF', 'ActionScript', 'Ada', 'Adobe Font Metrics',
  'Agda', 'AGS Script', 'AL', 'Alloy', 'Alpine Abuild', 'Altium Designer', 'AMPL',
  'AngelScript', 'Ant Build System', 'Antlers', 'ANTLR', 'ApacheConf', 'Apex',
  'API Blueprint', 'APL', 'Apollo Guidance Computer', 'AppleScript', 'Arc', 'AsciiDoc',
  'ASP.NET', 'AspectJ', 'Assembly', 'Astro', 'Asymptote', 'Augeas', 'AutoHotkey',
  'AutoIt', 'Avro IDL', 'Awk', 'Ballerina', 'BASIC', 'Batchfile', 'Beef', 'Befunge',
  'BibTeX', 'Bicep', 'Bikeshed', 'Bison', 'BitBake', 'Blade', 'BlitzBasic', 'BlitzMax',
  'Bluespec', 'Boo', 'Boogie', 'Brainfuck', 'Brightscript', 'Browserslist', 'C',
  'C#', 'C++', 'C-ObjDump', 'C2hs Haskell', 'Cabal Config', 'Cap\'n Proto', 'CartoCSS',
  'Ceylon', 'Chapel', 'Charity', 'ChucK', 'Cirru', 'Clarion', 'Clarity', 'Classic ASP',
  'Clean', 'Click', 'CLIPS', 'Clojure', 'Closure Templates', 'Cloud Firestore Security Rules',
  'CMake', 'COBOL', 'CodeQL', 'CoffeeScript', 'ColdFusion', 'COLLADA', 'Common Lisp',
  'Common Workflow Language', 'Component Pascal', 'CoNLL-U', 'Cool', 'Coq', 'Cpp-ObjDump',
  'Creole', 'Crystal', 'CSON', 'Csound', 'CSS', 'CSV', 'Cuda', 'Cue Sheet', 'CWeb',
  'Cycript', 'Cython', 'D', 'D-ObjDump', 'Dafny', 'Darcs Patch', 'Dart', 'DataWeave',
  'Debian Package Control File', 'DenizenScript', 'Dhall', 'DIGITAL Command Language',
  'directx3d File', 'DM', 'DNS Zone', 'Dockerfile', 'Dogescript', 'DTrace', 'Dylan',
  'E', 'E-mail', 'Eagle', 'Earthly', 'Easybuild', 'EBNF', 'eC', 'Ecere Projects',
  'ECL', 'ECLiPSe', 'EditorConfig', 'Eiffel', 'EJS', 'Elixir', 'Elm', 'Emacs Lisp',
  'EmberScript', 'Emojicode', 'EngineX', 'EPP', 'Erlang', 'F#', 'F*', 'Factor', 'Fancy',
  'Fantom', 'Faust', 'Fennel', 'FIGlet Font', 'Filebench WML', 'Filterscript', 'fish',
  'Fluent', 'FLUX', 'Formatted', 'Forth', 'Fortran', 'Fortran Free Form', 'FreeMarker',
  'Frege', 'Futhark', 'G-code', 'Game Maker Language', 'GAML', 'GAMS', 'GAP', 'GCC Machine Description',
  'GDB', 'GDScript', 'GEDCOM', 'Gemfile.lock', 'Gemini', 'Genero', 'Genero Forms', 'Genie',
  'Genshi', 'Gentoo Ebuild', 'Gentoo Eclass', 'Gerber Image', 'Gherkin', 'Git Attributes',
  'Git Config', 'Gleam', 'GLSL', 'Glyph', 'Glyph Bitmap Distribution Format', 'GN',
  'Gnuplot', 'Go', 'Go Checksums', 'Go Module', 'Golo', 'Gosu', 'Grace', 'Gradle',
  'Grammatical Framework', 'Graph Modeling Language', 'GraphQL', 'Graphviz (DOT)', 'Groovy',
  'Groovy Server Pages', 'GSC', 'Hack', 'Haml', 'Handlebars', 'HAProxy', 'Harbour',
  'Haskell', 'Haxe', 'HCL', 'HiveQL', 'HLSL', 'HOCON', 'HolyC', 'hoon', 'HTML',
  'HTML+ECR', 'HTML+EEX', 'HTML+ERB', 'HTML+PHP', 'HTTP', 'HXML', 'Hy', 'HyPhy',
  'IDL', 'Idris', 'Ignore List', 'IGOR Pro', 'ImageJ Macro', 'Imba', 'Inform 7', 'INI',
  'Inno Setup', 'Io', 'Ioke', 'IRC log', 'Isabelle', 'Isabelle ROOT', 'J', 'Jai',
  'Janet', 'JAR Manifest', 'Jasmin', 'Java', 'Java Properties', 'Java Server Pages',
  'JavaScript', 'JavaScript+ERB', 'Jest Snapshot', 'JetBrains MPS', 'JFlex', 'Jinja',
  'Jison', 'Jison Lex', 'Jolie', 'jq', 'JSON', 'JSON with Comments', 'JSON5', 'JSONiq',
  'JSONLD', 'Jsonnet', 'Julia', 'Jupyter Notebook', 'Just', 'Kaitai Struct', 'KakouneScript',
  'KerboScript', 'KiCad Layout', 'KiCad Legacy Layout', 'KiCad Schematic', 'Kit',
  'Kotlin', 'KRL', 'Kusto', 'kvlang', 'LabVIEW', 'Lark', 'Lasso', 'Latte', 'Lean',
  'Less', 'Lex', 'LFE', 'LilyPond', 'Limbo', 'Linker Script', 'Linux Kernel Module',
  'Liquid', 'Literate Agda', 'Literate CoffeeScript', 'Literate Haskell', 'LiveScript',
  'LLVM', 'Logos', 'Logtalk', 'LOLCODE', 'LookML', 'LoomScript', 'LSL', 'Lua', 'M',
  'M4', 'M4Sugar', 'Macaulay2', 'Makefile', 'Mako', 'Markdown', 'Marko', 'Mask', 'Mathematica',
  'MATLAB', 'Maven POM', 'Max', 'MAXScript', 'mcfunction', 'MDX', 'MediaWiki', 'Mercury',
  'Meson', 'Metal', 'Microsoft Developer Studio Project', 'MiniD', 'MiniYAML', 'Mint',
  'Mirah', 'mIRC Script', 'MLIR', 'Modelica', 'Modula-2', 'Modula-3', 'Module Management System',
  'Monkey', 'Monkey C', 'Moocode', 'MoonScript', 'Motoko', 'Motorola 68K Assembly', 'MQL4',
  'MQL5', 'MTML', 'MUF', 'Muse', 'Mustache', 'Myghty', 'nanorc', 'Nasal', 'NASL', 'NCL',
  'Nearley', 'Nemerle', 'NEON', 'nesC', 'NetLinx', 'NetLinx+ERB', 'NetLogo', 'NewLisp',
  'Nextflow', 'Nginx', 'Nim', 'Ninja', 'Nit', 'Nix', 'NL', 'NPM Config', 'NSIS', 'NumPy',
  'Nunjucks', 'NWScript', 'OASv2-json', 'OASv2-yaml', 'OASv3-json', 'OASv3-yaml',
  'ObjDump', 'Object Data Instance Notation', 'ObjectScript', 'Objective-C', 'Objective-C++',
  'Objective-J', 'OCaml', 'Odin', 'Omgrofl', 'ooc', 'Opa', 'Opal', 'Open Policy Agent',
  'OpenCL', 'OpenEdge ABL', 'OpenQASM', 'OpenRC runscript', 'OpenSCAD', 'OpenStep Property List',
  'OpenType Feature File', 'Option List', 'Org', 'Ox', 'Oxygene', 'Oz', 'P4', 'Pact',
  'Pan', 'Papyrus', 'Parrot', 'Parrot Assembly', 'Parrot Internal Representation',
  'Pascal', 'Pawn', 'PEG.js', 'Pep8', 'Perl', 'PHP', 'Pic', 'Pickle', 'PicoLisp',
  'PigLatin', 'Pike', 'PlantUML', 'PLpgSQL', 'PLSQL', 'Pod', 'Pod 6', 'PogoScript',
  'Pony', 'Portugol', 'PostCSS', 'PostScript', 'POV-Ray SDL', 'PowerBuilder', 'PowerShell',
  'Prisma', 'Processing', 'Procfile', 'Proguard', 'Prolog', 'Promela', 'Propeller Spin',
  'Protocol Buffer', 'Protocol Buffer Text Format', 'Public Key', 'Pug', 'Puppet',
  'Pure Data', 'PureBasic', 'PureScript', 'Pyret', 'Python', 'Python console', 'q',
  'Q#', 'QMake', 'QML', 'Qt Script', 'QuakeC', 'QUICK', 'R', 'Racket', 'Ragel',
  'Raku', 'RAML', 'Rascal', 'Raw token data', 'RDoc', 'Readline Config', 'REALbasic',
  'Reason', 'ReasonLIGO', 'Rebol', 'Record Jar', 'Red', 'Redcode', 'Redirect Rules',
  'Regular Expression', "Ren'Py", 'RenderScript', 'ReScript', 'reStructuredText', 'REXX',
  'Rich Text Format', 'Ring', 'Riot', 'RMarkdown', 'RobotFramework', 'Roff', 'Roff Manpage',
  'Rouge', 'RPC', 'RPGLE', 'Ruby', 'RUNOFF', 'Rust', 'Sage', 'SaltStack', 'SAS',
  'Sass', 'Scala', 'Scaml', 'Scenic', 'Scheme', 'Scilab', 'SCSS', 'sed', 'Self', 'ShaderLab',
  'Shell', 'ShellCheck Config', 'ShellSession', 'Shen', 'Sieve', 'Simple File Verification',
  'Singularity', 'Slash', 'Slice', 'Slim', 'Smali', 'Smalltalk', 'Smarty', 'Smithy',
  'SmPL', 'SMT', 'Solidity', 'SourcePawn', 'SPARQL', 'Spline Font Database', 'SQF', 'SQL',
  'SQLPL', 'Squirrel', 'SRecode Template', 'SSH Config', 'Stan', 'Standard ML', 'STAR',
  'Starlark', 'Stata', 'STON', 'Stylus', 'SubRip Text', 'SugarSS', 'SuperCollider',
  'Svelte', 'SVG', 'SWIG', 'SystemVerilog', 'Talon', 'Tcl', 'Tcsh', 'Tea', 'Terra',
  'TeX', 'Texinfo', 'Text', 'Textile', 'TextMate Properties', 'Thrift', 'TI Program',
  'TLA', 'TOML', 'TSQL', 'TSV', 'TSX', 'Turing', 'Turtle', 'Twig', 'TXL', 'Type Language',
  'TypeScript', 'Unified Parallel C', 'Unity3D Asset', 'Unix Assembly', 'Uno', 'UnrealScript',
  'UrWeb', 'V', 'Vala', 'Valve Data Format', 'VBA', 'VBScript', 'VCL', 'Velocity Template Language',
  'Verilog', 'VHDL', 'Vim Help File', 'Vim Script', 'Vim Snippet', 'Visual Basic .NET',
  'Visual Basic 6.0', 'Volt', 'Vue', 'Vyper', 'Wavefront Material', 'Wavefront Object',
  'Web Ontology Language', 'WebAssembly', 'WebIDL', 'WebVTT', 'Wget Config', 'Windows Registry Entries',
  'wisp', 'Wollok', 'World of Warcraft Addon Data', 'X BitMap', 'X Font Directory Index',
  'X PixMap', 'X10', 'xBase', 'XC', 'XCompose', 'XML', 'XML Property List', 'Xojo',
  'Xonsh', 'XPages', 'XProc', 'XQuery', 'XSD', 'XSLT', 'Xtend', 'Yacc', 'YAML', 'YANG',
  'YARA', 'YASnippet', 'ZAP', 'Zeek', 'ZenScript', 'Zephir', 'Zig', 'ZIL', 'Zimpl',
];

/** Conjunto "real" estendido: ~200 linguagens com dev_counts deterministicos. */
function linguistGroups(): GalaxyGroup[] {
  return LINGUIST_LANGUAGES.map((id, i) => ({
    id,
    devCount: ((i * 7919) % 7_000_000) + 100,
    totalCommits: ((i * 104_729) % 50_000_000) + 1,
  }));
}

/** Verifica que nenhuma esfera se sobrepoe (aceite #6) e devolve o par infrator. */
function firstOverlap(
  galaxies: readonly PlacedGalaxy[],
  margin: number = GALAXY_OVERLAP_MARGIN,
): [PlacedGalaxy, PlacedGalaxy] | null {
  for (let i = 0; i < galaxies.length; i += 1) {
    for (let j = i + 1; j < galaxies.length; j += 1) {
      const a = galaxies[i]!;
      const b = galaxies[j]!;
      const dx = a.position[0] - b.position[0];
      const dy = a.position[1] - b.position[1];
      const dz = a.position[2] - b.position[2];
      const dist = Math.sqrt(dx * dx + dy * dy + dz * dz);
      if (dist < a.radius + b.radius + margin) {
        return [a, b];
      }
    }
  }
  return null;
}

function distanceFromCenter(position: readonly [number, number, number]): number {
  return Math.sqrt(position[0] * position[0] + position[1] * position[1] + position[2] * position[2]);
}

// ---------------------------------------------------------------------------
// Parte 1 — hash e geometria pura
// ---------------------------------------------------------------------------

describe('galaxyHashFractions — FNV-1a estavel e bem distribuido (aceite #2)', () => {
  it('mesmo id -> mesmas fracoes; ids diferentes -> fracoes diferentes', () => {
    const a = galaxyHashFractions('TypeScript');
    const b = galaxyHashFractions('TypeScript');
    expect(a).toEqual(b);
    expect(galaxyHashFractions('TypeScript')).not.toEqual(galaxyHashFractions('JavaScript'));
    expect(galaxyHashFractions('unknown')).not.toEqual(galaxyHashFractions('mixed'));
  });

  it('fracoes em [0,1) — nunca fora do intervalo', () => {
    for (const id of ['TypeScript', 'Go', 'C++', 'C#', 'unknown', 'mixed', 'Emacs Lisp']) {
      const { angle, radius } = galaxyHashFractions(id);
      expect(angle).toBeGreaterThanOrEqual(0);
      expect(angle).toBeLessThan(1);
      expect(radius).toBeGreaterThanOrEqual(0);
      expect(radius).toBeLessThan(1);
    }
  });

  it('bem distribuida: fracoes de ~470 linguagens cobrem o espaco sem colidir', () => {
    // Grid 0,1% x 0,1% (1e6 celulas): o FNV-1a CRU agrupa (chi2 167/231 vs
    // critico 123 — medido); com o finalizer avalanche de galaxyHash64 o
    // resultado e deterministico e ZERO colisoes. Se o finalizer sumir, este
    // teste quebra (regressao protegida, nao um numero magico).
    const seen = new Set<string>();
    for (const language of LINGUIST_LANGUAGES) {
      const { angle, radius } = galaxyHashFractions(language);
      seen.add(`${angle.toFixed(3)}:${radius.toFixed(3)}`);
    }
    expect(seen.size).toBe(LINGUIST_LANGUAGES.length);
  });
});

describe('galaxySpiralPosition / galaxyRingPosition — posicao fixa derivada do id', () => {
  it('mesmo id -> mesmo ponto entre execucoes (aceite #2 e #6)', () => {
    const first = galaxySpiralPosition('TypeScript', 2000);
    const second = galaxySpiralPosition('TypeScript', 2000);
    expect(first).toEqual(second);
  });

  it('o ponto esta na faixa radial da espiral [R_MIN, R_MIN*RATIO]', () => {
    const rMin = 2000;
    const rMax = rMin * GALAXY_SPIRAL_RATIO;
    for (const language of LINGUIST_LANGUAGES.slice(0, 40)) {
      const [x, y, z] = galaxySpiralPosition(language, rMin);
      const r = Math.sqrt(x * x + y * y);
      expect(r).toBeGreaterThanOrEqual(rMin);
      expect(r).toBeLessThanOrEqual(rMax);
      expect(Math.abs(z)).toBeLessThanOrEqual(GALAXY_Z_SPREAD / 2 + 1e-9);
    }
  });

  it('galaxias com ids diferentes nao caem no mesmo ponto', () => {
    const points = new Set(
      ['TypeScript', 'JavaScript', 'Go', 'Rust', 'unknown', 'mixed'].map((id) =>
        JSON.stringify(galaxySpiralPosition(id, 2000)),
      ),
    );
    expect(points.size).toBe(6);
  });

  it('ring: raio fixo exato (periferia do unknown)', () => {
    const [x, y] = galaxyRingPosition('unknown', 13_800);
    expect(Math.sqrt(x * x + y * y)).toBeCloseTo(13_800, 6);
  });
});

describe('galaxyRadius — raio proporcional a sqrt(dev_count) (aceite #3)', () => {
  it('dev_count quadruplicado -> parte proporcional do raio dobra', () => {
    const base = 10_000_000;
    const small = galaxyRadius(base);
    const large = galaxyRadius(4 * base);
    // raio = MIN + SCALE*sqrt(n): a parte proporcional quadruplica e da 2x.
    expect(large - GALAXY_RADIUS_MIN).toBeCloseTo(2 * (small - GALAXY_RADIUS_MIN), 9);
    // E o raio total cresce ~2x para contagens grandes (assintotica).
    expect(large / small).toBeGreaterThan(1.8);
    expect(large / small).toBeLessThan(2.2);
  });

  it('dev_count 0 -> raio minimo (galaxia pequena nunca vira ponto)', () => {
    expect(galaxyRadius(0)).toBe(GALAXY_RADIUS_MIN);
    expect(GALAXY_RADIUS_MIN).toBe(100);
    expect(GALAXY_RADIUS_SCALE).toBe(0.25);
  });
});

describe('buildGalaxyLayout — layout deterministico com unknown, mixed e zero sobreposicao', () => {
  it('aceite #6: NENHUMA galaxia se sobrepoe — conjunto das 12 da paleta + 200 Linguist', () => {
    for (const groups of [paletteGroups(), linguistGroups()]) {
      const { galaxies } = buildGalaxyLayout(groups);
      const overlap = firstOverlap(galaxies);
      expect(overlap, `sobreposicao em ${JSON.stringify(overlap?.[0]?.id)} x ${JSON.stringify(overlap?.[1]?.id)}`).toBeNull();
      // Toda galaxia emitida tem posicao e raio coerentes com o contrato do manifest.
      for (const galaxy of galaxies) {
        expect(galaxy.position).toHaveLength(3);
        expect(galaxy.radius).toBeGreaterThanOrEqual(0);
        expect(galaxy.devCount).toBeGreaterThanOrEqual(0);
        expect(galaxy.name).toBe(galaxy.id);
      }
    }
  });

  it('aceite #6: posicoes estaveis entre duas execucoes (mesma entrada, mesmos pontos)', () => {
    const first = buildGalaxyLayout(linguistGroups());
    const second = buildGalaxyLayout(linguistGroups());
    expect(second.galaxies.map((g) => g.position)).toEqual(first.galaxies.map((g) => g.position));
    expect(second.galaxies.map((g) => g.radius)).toEqual(first.galaxies.map((g) => g.radius));
  });

  it('aceite #2: a ordem de entrada nao muda o ponto (posicao deriva do id, nao do indice de array)', () => {
    // A ordenacao do manifest pode mudar entre builds; o layout nao pode mudar
    // junto. Entrada embaralhada (e invertida) -> exatamente as mesmas posicoes.
    const base = buildGalaxyLayout(linguistGroups());
    const reversed = buildGalaxyLayout([...linguistGroups()].reverse());
    const shuffled = buildGalaxyLayout(
      [...linguistGroups()].sort((a, b) => b.devCount - a.devCount),
    );
    expect(reversed.galaxies.map((g) => g.position)).toEqual(base.galaxies.map((g) => g.position));
    expect(shuffled.galaxies.map((g) => g.position)).toEqual(base.galaxies.map((g) => g.position));
    // Idempotencia estrita: duas execucoes identicas produzem o mesmo layout.
    expect(buildGalaxyLayout(linguistGroups()).galaxies).toEqual(base.galaxies);
  });

  it('aceite #4: unknown na periferia — mais distante do centro que qualquer galaxia normal', () => {
    const { galaxies } = buildGalaxyLayout(paletteGroups());
    const unknown = galaxies.find((g) => g.id === UNKNOWN_GALAXY_ID)!;
    const unknownDist = distanceFromCenter(unknown.position);
    for (const galaxy of galaxies) {
      if (galaxy.id !== UNKNOWN_GALAXY_ID) {
        expect(unknownDist).toBeGreaterThan(distanceFromCenter(galaxy.position));
      }
    }
    // E alem do maior raio efetivo das normais, com folga do OFFSET_FRAC.
    expect(GALAXY_UNKNOWN_OFFSET_FRAC).toBe(0.15);
  });

  it('aceite #5: zona mista no centro, sem colidir com nenhuma galaxia', () => {
    const { galaxies, mixedDevs } = buildGalaxyLayout(paletteGroups());
    expect(mixedDevs).toBe(PALETTE_DEVS[MIXED_GALAXY_ID]);
    const mixed = galaxies.find((g) => g.id === MIXED_GALAXY_ID)!;
    expect(mixed.position).toEqual([0, 0, 0]);
    // Raio da zona mista = maior raio normal (halo cromatico entre as galaxias).
    const maxNormal = Math.max(...galaxies.filter((g) => g.id !== MIXED_GALAXY_ID).map((g) => g.radius));
    expect(mixed.radius).toBe(GALAXY_MIXED_RADIUS_FACTOR * maxNormal);
    // Nao colide com nenhuma (o teste de pares acima ja cobre; aqui a garantia construtiva).
    expect(GALAXY_MIXED_RADIUS_FACTOR).toBe(1.0);
    expect(GALAXY_SPIRAL_CLEARANCE).toBeGreaterThan(1);
  });

  it('R_MIN dinamico: clearance garante que a zona mista nao colide mesmo com galaxia gigante', () => {
    // Galaxia com 40M devs: raio ~1681 — R_MIN dinamico precisa crescer junto.
    const groups: GalaxyGroup[] = [
      { id: 'Monster', devCount: 40_000_000, totalCommits: 1 },
      { id: MIXED_GALAXY_ID, devCount: 1_000, totalCommits: 1 },
      { id: UNKNOWN_GALAXY_ID, devCount: 1_000, totalCommits: 1 },
    ];
    const { galaxies, maxNormalRadius } = buildGalaxyLayout(groups);
    const mixed = galaxies.find((g) => g.id === MIXED_GALAXY_ID)!;
    const monster = galaxies.find((g) => g.id === 'Monster')!;
    expect(maxNormalRadius).toBe(monster.radius);
    const dx = monster.position[0] - mixed.position[0];
    const dy = monster.position[1] - mixed.position[1];
    const dz = monster.position[2] - mixed.position[2];
    const dist = Math.sqrt(dx * dx + dy * dy + dz * dz);
    expect(dist).toBeGreaterThan(monster.radius + mixed.radius + GALAXY_OVERLAP_MARGIN);
  });

  it('galaxias vazias do conjunto nao existem (so o que o GROUP BY produziu) e sem unknown/mixed nao ha entradas reservadas', () => {
    const { galaxies, unknownDevs, mixedDevs, totalDevs } = buildGalaxyLayout([
      { id: 'Go', devCount: 10, totalCommits: 5 },
    ]);
    expect(galaxies.map((g) => g.id)).toEqual(['Go']);
    expect(unknownDevs).toBe(0);
    expect(mixedDevs).toBe(0);
    expect(totalDevs).toBe(10);
  });

  it('resolucao de colisoes: pares colidentes sao empurrados e contados (regra 6 — nunca silencioso)', () => {
    // Duas galaxias no MESMO ponto (posicao base identica — o caso que o hash
    // espalha em geral, mas que a resolucao precisa cobrir sempre): o empurrao
    // radial separa e o par e contado no relatorio.
    const base: PlacedGalaxy = {
      id: 'A',
      name: 'A',
      color: null,
      position: [2000, 0, 0],
      radius: 500,
      devCount: 1,
      totalCommits: 1,
    };
    const result = resolveGalaxyOverlaps(
      [
        base,
        { ...base, id: 'B', position: [2000, 0, 10], radius: 400 },
        { ...base, id: 'C', position: [2000, 0, 20], radius: 300 },
      ],
      {},
    );
    expect(result.stats.overlapsResolved).toBeGreaterThan(0);
    expect(result.stats.iterations).toBeGreaterThan(1);
    expect(firstOverlap(result.galaxies)).toBeNull();
    // Empurrao so altera o raio planar — angulo e z da posicao base ficam.
    for (const galaxy of result.galaxies) {
      const initialZ = base.position[2] + (galaxy.id === 'B' ? 10 : galaxy.id === 'C' ? 20 : 0);
      expect(galaxy.position[2]).toBe(initialZ);
      expect(Math.hypot(galaxy.position[0], galaxy.position[1])).toBeGreaterThanOrEqual(
        Math.hypot(base.position[0], base.position[1]),
      );
    }
  });

  it('resolveGalaxyOverlaps e deterministica e respeita o teto de iteracoes', () => {
    expect(GALAXY_COLLISION_MAX_ITERATIONS).toBeGreaterThan(1);
    const { galaxies: base } = buildGalaxyLayout(linguistGroups());
    const again = resolveGalaxyOverlaps(base);
    expect(again.galaxies.map((g) => g.position)).toEqual(base.map((g) => g.position));
    expect(again.stats.overlapsResolved).toBe(0);
    expect(again.stats.iterations).toBe(1);
  });

  it('sem devs em lugar nenhum: layout vazio, sem erro', () => {
    const { galaxies, totalDevs } = buildGalaxyLayout([]);
    expect(galaxies).toEqual([]);
    expect(totalDevs).toBe(0);
  });

  it('constantes de geometria estaveis (contrato de calibracao do backfill)', () => {
    expect(GALAXY_SPIRAL_TURNS).toBe(2.5);
    expect(GALAXY_SPIRAL_R_MIN).toBe(2000);
    expect(GALAXY_SPIRAL_RATIO).toBe(6);
    expect(GALAXY_Z_SPREAD).toBe(120);
  });
});

// ---------------------------------------------------------------------------
// Parte 2 — SQL (regra inviolavel #2: nenhum limiar de geometria no SQL)
// ---------------------------------------------------------------------------

describe('SQLs da derivacao — GROUP BY, substituicao atomica e NENHUM limiar', () => {
  it('GALAXIES_GROUP_SQL: agrupa devs por galaxy_id com contagem e soma de commits', () => {
    expect(GALAXIES_GROUP_SQL).toContain('FROM devs');
    expect(GALAXIES_GROUP_SQL).toContain('GROUP BY galaxy_id');
    expect(GALAXIES_GROUP_SQL).toContain('count(*) AS dev_count');
    expect(GALAXIES_GROUP_SQL).toContain('sum(commits_total) AS total_commits');
    expect(GALAXIES_GROUP_SQL).toContain('ORDER BY galaxy_id');
  });

  it('substituicao atomica: DELETE e INSERT', () => {
    expect(DELETE_GALAXIES_SQL).toBe('DELETE FROM galaxies');
    expect(INSERT_GALAXIES_SQL).toContain('INSERT INTO galaxies');
    expect(INSERT_GALAXIES_SQL).toContain('id, name, color, pos_x, pos_y, pos_z, radius');
    expect(INSERT_GALAXIES_SQL).toContain('dev_count, total_commits');
  });

  it('regra inviolavel #2 — NENHUM limiar de geometria vaza para as SQLs', () => {
    const allSql = [
      GALAXIES_GROUP_SQL,
      DELETE_GALAXIES_SQL,
      INSERT_GALAXIES_SQL,
      INSERT_RUN_RUNNING_SQL,
      INSERT_RUN_DONE_SQL,
    ].join('\n');
    // Escalas, voltas, margens, offsets — nada no SQL.
    expect(allSql).not.toContain('sqrt');
    expect(allSql).not.toContain('2.5');
    expect(allSql).not.toContain('2000');
    expect(allSql).not.toContain('0.25');
    expect(allSql).not.toContain('120');
    expect(allSql).not.toContain('unknown');
    expect(allSql).not.toContain('mixed');
  });

  it('registro em pipeline_runs: running no inicio, done com rows=galaxias no fim', () => {
    expect(INSERT_RUN_RUNNING_SQL).toContain("'running'");
    expect(INSERT_RUN_DONE_SQL).toContain("'done'");
    expect(INSERT_RUN_DONE_SQL).toContain('rows = EXCLUDED.rows');
  });
});

// ---------------------------------------------------------------------------
// Parte 3 — fluxo com fakes
// ---------------------------------------------------------------------------

interface GroupRow {
  galaxy_id: string | null;
  dev_count: string;
  total_commits: string;
}

/** Fake do Postgres: GROUP BY de devs, substituicao atomica e pipeline_runs. */
class FakePgClient {
  /** Linhas do GROUP BY (ja agregadas, como o PG devolveria). */
  groups: GroupRow[] = [];
  released = 0;
  queries: string[] = [];
  insertedRunStatus: string[] = [];
  insertedGalaxies: Array<Array<Record<string, unknown>>> = [];
  inTransaction = false;
  failInsert = false;

  release(): void {
    this.released += 1;
  }

  async connect(): Promise<FakePgClient> {
    return this;
  }

  async query(sql: string, params?: unknown[]): Promise<{ rows: unknown[]; rowCount?: number | null }> {
    this.queries.push(sql);
    const trimmed = sql.trimStart();
    if (trimmed === 'BEGIN') {
      this.inTransaction = true;
      return { rows: [], rowCount: 0 };
    }
    if (trimmed === 'COMMIT') {
      this.inTransaction = false;
      return { rows: [], rowCount: 0 };
    }
    if (trimmed === 'ROLLBACK') {
      this.inTransaction = false;
      return { rows: [], rowCount: 0 };
    }
    if (trimmed.startsWith('SELECT galaxy_id, count(*)')) {
      return { rows: this.groups, rowCount: this.groups.length };
    }
    if (trimmed === 'DELETE FROM galaxies') {
      return { rows: [], rowCount: 0 };
    }
    if (trimmed.startsWith('INSERT INTO pipeline_runs')) {
      this.insertedRunStatus.push(trimmed.includes("'done'") ? 'done' : 'running');
      return { rows: [], rowCount: 0 };
    }
    if (trimmed.startsWith('INSERT INTO galaxies')) {
      if (this.failInsert) {
        throw new Error('falha simulada no INSERT de galaxias');
      }
      const inserted: Record<string, unknown>[] = [];
      const arity = 9;
      for (let i = 0; i < (params?.length ?? 0); i += arity) {
        inserted.push({
          id: params![i],
          name: params![i + 1],
          color: params![i + 2],
          posX: params![i + 3],
          posY: params![i + 4],
          posZ: params![i + 5],
          radius: params![i + 6],
          devCount: params![i + 7],
          totalCommits: params![i + 8],
        });
      }
      this.insertedGalaxies.push(inserted);
      return { rows: [], rowCount: inserted.length };
    }
    return { rows: [], rowCount: 0 };
  }
}

describe('spatializeGalaxies — fluxo com fakes', () => {
  it('GROUP BY vira galaxias na tabela com posicoes deterministicas e contagens honestas', async () => {
    const pg = new FakePgClient();
    pg.groups = [
      { galaxy_id: 'TypeScript', dev_count: '4', total_commits: '400' },
      { galaxy_id: 'Go', dev_count: '1', total_commits: '7' },
      { galaxy_id: 'unknown', dev_count: '2', total_commits: '20' },
      { galaxy_id: 'mixed', dev_count: '3', total_commits: '30' },
    ];

    const result = await spatializeGalaxies({
      pool: { connect: async () => pg as unknown as PoolClient },
      log: () => {},
    });

    expect(result).toMatchObject({
      galaxyCount: 4,
      devs: 10,
      devsWithoutGalaxy: 0,
      unknownDevs: 2,
      mixedDevs: 3,
      overlapsResolved: 0,
      collisionIterations: 1,
    });
    expect(pg.insertedRunStatus).toEqual(['running', 'done']);

    const all = pg.insertedGalaxies.flat();
    expect(all.map((g) => g.id).sort()).toEqual(['Go', 'TypeScript', 'mixed', 'unknown']);
    const ts = all.find((g) => g.id === 'TypeScript')!;
    expect(ts.devCount).toBe(4);
    expect(ts.totalCommits).toBe(400);
    expect(ts.color).toBeNull();
    // Posicao identica a funcao pura com o mesmo conjunto (determinismo).
    const pure = buildGalaxyLayout([
      { id: 'TypeScript', devCount: 4, totalCommits: 400 },
      { id: 'Go', devCount: 1, totalCommits: 7 },
      { id: 'unknown', devCount: 2, totalCommits: 20 },
      { id: 'mixed', devCount: 3, totalCommits: 30 },
    ]);
    const pureTs = pure.galaxies.find((g) => g.id === 'TypeScript')!;
    expect(ts.posX).toBe(pureTs.position[0]);
    expect(ts.posY).toBe(pureTs.position[1]);
    expect(ts.posZ).toBe(pureTs.position[2]);
    const mixed = all.find((g) => g.id === 'mixed')!;
    expect([mixed.posX, mixed.posY, mixed.posZ]).toEqual([0, 0, 0]);
  });

  it('devs com galaxy_id NULL sao contados em devsWithoutGalaxy, nunca fabricam unknown (regras 6 e 7)', async () => {
    const pg = new FakePgClient();
    pg.groups = [
      { galaxy_id: 'Go', dev_count: '5', total_commits: '50' },
      { galaxy_id: null, dev_count: '999', total_commits: '0' },
    ];

    const result = await spatializeGalaxies({
      pool: { connect: async () => pg as unknown as PoolClient },
      log: () => {},
    });

    expect(result.devsWithoutGalaxy).toBe(999);
    expect(result.devs).toBe(5);
    const ids = pg.insertedGalaxies.flat().map((g) => g.id);
    expect(ids).toEqual(['Go']); // nenhum 'unknown' fabricado para os NULL.
  });

  it('falha no INSERT reverte a transacao (ROLLBACK) e propaga o erro', async () => {
    const pg = new FakePgClient();
    pg.groups = [{ galaxy_id: 'Go', dev_count: '1', total_commits: '1' }];
    pg.failInsert = true;

    await expect(
      spatializeGalaxies({ pool: { connect: async () => pg as unknown as PoolClient }, log: () => {} }),
    ).rejects.toThrow('falha simulada no INSERT de galaxias');
    expect(pg.inTransaction).toBe(false); // ROLLBACK fechou a transacao.
  });

  it('formata o relatorio com todas as contagens (regra 6)', () => {
    const report = formatGalaxiesReport({
      galaxyCount: 4,
      devs: 10,
      devsWithoutGalaxy: 999,
      unknownDevs: 2,
      mixedDevs: 3,
      overlapsResolved: 1,
      collisionIterations: 3,
      maxNormalRadius: 761.3,
      elapsedMs: 12,
    });
    expect(report).toContain('spatialize-galaxies ok (4 galaxias, 12ms)');
    expect(report).toContain('devs: 10 em 4 galaxias (sem galaxy_id: 999)');
    expect(report).toContain('unknown: 2 devs (periferia)');
    expect(report).toContain('mixed: 3 devs (centro)');
    expect(report).toContain('colisoes: 1 pares empurrados (3 iteracoes; 0 = posicoes puras do id)');
    expect(report).toContain('maior raio normal: 761.3');
  });
});

// ---------------------------------------------------------------------------
// Parte 4 — CLI com deps injetaveis
// ---------------------------------------------------------------------------

describe('CLI spatialize-galaxies', () => {
  it('parseSpatializeGalaxiesArgs: defaults e flags', () => {
    const defaults = parseSpatializeGalaxiesArgs([]);
    expect(defaults).toEqual({ radiusScale: GALAXY_RADIUS_SCALE, margin: GALAXY_OVERLAP_MARGIN });

    const overridden = parseSpatializeGalaxiesArgs(['--radius-scale', '0.5', '--margin', '80']);
    expect(overridden).toEqual({ radiusScale: 0.5, margin: 80 });

    expect(() => parseSpatializeGalaxiesArgs(['--radius-scale', '0'])).toThrow(RangeError);
    expect(() => parseSpatializeGalaxiesArgs(['--radius-scale', 'abc'])).toThrow(RangeError);
    expect(() => parseSpatializeGalaxiesArgs(['--margin', '-1'])).toThrow(RangeError);
    expect(() => parseSpatializeGalaxiesArgs(['--desconhecido'])).toThrow(RangeError);
    // Margem 0 e valida (sem folga extra, colisoes exatas ainda sao resolvidas).
    expect(parseSpatializeGalaxiesArgs(['--margin', '0']).margin).toBe(0);
  });

  it('caminho inteiro: roda, imprime o relatorio e fecha deps', async () => {
    const pg = new FakePgClient();
    pg.groups = [
      { galaxy_id: 'Go', dev_count: '1', total_commits: '7' },
      { galaxy_id: 'unknown', dev_count: '2', total_commits: '20' },
      { galaxy_id: 'mixed', dev_count: '3', total_commits: '30' },
    ];

    const logged: string[] = [];
    const outputs: string[] = [];
    let exitCode = 0;
    await runSpatializeGalaxies([], {
      pool: { connect: async () => pg as unknown as PoolClient, end: async () => {} } as unknown as Pool,
      log: (m) => logged.push(m),
      out: (m) => outputs.push(m),
      setExitCode: (code) => {
        exitCode = code;
      },
    });
    expect(outputs.join('\n')).toContain('spatialize-galaxies ok (3 galaxias');
    expect(outputs.join('\n')).toContain('unknown: 2 devs');
    expect(logged.some((line) => line.includes('radius-scale 0.25, margin 120'))).toBe(true);
    expect(exitCode).toBe(0);
    expect(pg.released).toBe(1);
  });

  it('falha na derivacao seta exit code 1 e nao imprime relatorio', async () => {
    const logged: string[] = [];
    const outputs: string[] = [];
    let exitCode = 0;
    await runSpatializeGalaxies([], {
      pool: { connect: async () => { throw new Error('PG fora do ar'); }, end: async () => {} } as unknown as Pool,
      log: (m) => logged.push(m),
      out: (m) => outputs.push(m),
      setExitCode: (code) => {
        exitCode = code;
      },
    });
    expect(exitCode).toBe(1);
    expect(logged.some((line) => line.includes('falha ao posicionar galaxias'))).toBe(true);
    expect(outputs).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Parte 5 — integracao real PG (skipIf probe, banco universe_test_galaxies)
// ---------------------------------------------------------------------------

async function probePostgres(): Promise<boolean> {
  const { Pool } = await import('pg');
  const { pgConfigFromEnv } = await import('../db/migrate.js');
  const probe = new Pool({ ...pgConfigFromEnv(), database: 'postgres', max: 1, connectionTimeoutMillis: 2000 });
  try {
    await probe.query('SELECT 1');
    return true;
  } catch {
    return false;
  } finally {
    await probe.end();
  }
}

const postgresAvailable = await probePostgres();

const PG_TEST_DATABASE = 'universe_test_galaxies';
const TEST_TIMEOUT_MS = 60_000;

describe.skipIf(!postgresAvailable)('spatializeGalaxies — integracao real no Postgres local', () => {
  let adminPg: Pool;
  let pool: Pool;

  beforeAll(async () => {
    const { Pool } = await import('pg');
    const { defaultMigrationsDir, pgConfigFromEnv, runMigrations } = await import('../db/migrate.js');
    adminPg = new Pool({ ...pgConfigFromEnv(), database: 'postgres', max: 1 });
    await adminPg.query(`DROP DATABASE IF EXISTS ${PG_TEST_DATABASE} WITH (FORCE)`);
    await adminPg.query(`CREATE DATABASE ${PG_TEST_DATABASE}`);
    pool = new Pool({ ...pgConfigFromEnv(), database: PG_TEST_DATABASE, max: 4 });
    await runMigrations(pool, defaultMigrationsDir(import.meta.url));
    // Fatia deterministica: 3 galaxias normais + unknown + mixed + 1 dev sem
    // galaxy_id (fora do contrato GU-402 — deve ser contado, nunca fabricado).
    await pool.query(
      `INSERT INTO devs (dev_id, login, galaxy_id, commits_total)
       SELECT i, 'gal-501-' || i,
              CASE
                WHEN i % 10 = 0 THEN 'unknown'
                WHEN i % 10 = 1 THEN 'mixed'
                WHEN i % 10 = 2 THEN NULL
                WHEN i % 10 = 3 THEN 'Go'
                WHEN i % 10 = 4 THEN 'Rust'
                ELSE 'TypeScript'
              END,
              (i * 137) % 50000
       FROM generate_series(1, 100) AS i`,
    );
  }, TEST_TIMEOUT_MS);

  afterAll(async () => {
    if (pool) await pool.end();
    await adminPg.query(`DROP DATABASE IF EXISTS ${PG_TEST_DATABASE} WITH (FORCE)`);
    await adminPg.end();
  }, TEST_TIMEOUT_MS);

  it('aceite #1-#6: grupo de devs vira galaxias na tabela com posicoes estaveis e zero sobreposicao', async () => {
    const first = await spatializeGalaxies({ pool, log: () => {} });
    // 100 devs: 10 unknown + 10 mixed + 10 NULL + 10 Go + 10 Rust + 50 TypeScript.
    expect(first).toMatchObject({
      galaxyCount: 5,
      devs: 90,
      devsWithoutGalaxy: 10,
      unknownDevs: 10,
      mixedDevs: 10,
      overlapsResolved: 0,
    });

    const rows = await pool.query(
      `SELECT id, name, color, pos_x, pos_y, pos_z, radius, dev_count, total_commits
       FROM galaxies ORDER BY id COLLATE "C"`,
    );
    expect(rows.rows.map((row) => row.id)).toEqual(['Go', 'Rust', 'TypeScript', 'mixed', 'unknown']);
    const ts = rows.rows.find((row) => row.id === 'TypeScript')!;
    expect(ts.dev_count).toBe('50');
    expect(ts.color).toBeNull();
    const mixed = rows.rows.find((row) => row.id === 'mixed')!;
    expect([Number(mixed.pos_x), Number(mixed.pos_y), Number(mixed.pos_z)]).toEqual([0, 0, 0]);

    // Zero sobreposicao entre as 5 esferas gravadas (aceite #6).
    for (let i = 0; i < rows.rows.length; i += 1) {
      for (let j = i + 1; j < rows.rows.length; j += 1) {
        const a = rows.rows[i]!;
        const b = rows.rows[j]!;
        const dist = Math.hypot(
          Number(a.pos_x) - Number(b.pos_x),
          Number(a.pos_y) - Number(b.pos_y),
          Number(a.pos_z) - Number(b.pos_z),
        );
        expect(dist).toBeGreaterThan(Number(a.radius) + Number(b.radius));
      }
    }

    // pipeline_runs registrado com rows = galaxias emitidas.
    const run = await pool.query(
      `SELECT stage, target, status, rows FROM pipeline_runs WHERE stage = 'spatialize-galaxies'`,
    );
    expect(run.rows).toHaveLength(1);
    expect(run.rows[0]).toMatchObject({
      stage: 'spatialize-galaxies',
      target: 'galaxies',
      status: 'done',
      rows: '5',
    });
  }, TEST_TIMEOUT_MS);

  it('aceite #6: re-run idempotente — mesmas posicoes, mesmo rowCount, sem duplicar linha', async () => {
    await spatializeGalaxies({ pool, log: () => {} });
    const rows = await pool.query(
      `SELECT id, pos_x, pos_y, pos_z, radius, dev_count FROM galaxies ORDER BY id COLLATE "C"`,
    );
    expect(rows.rows).toHaveLength(5);

    // As posicoes gravadas batem com a funcao pura para o mesmo conjunto (o
    // re-run gravou exatamente o layout deterministico). REAL (float4) no PG:
    // precisao ~7 digitos significativos — comparacao com folga de 0.005.
    const expected = buildGalaxyLayout([
      { id: 'TypeScript', devCount: 50, totalCommits: 0 },
      { id: 'Go', devCount: 10, totalCommits: 0 },
      { id: 'Rust', devCount: 10, totalCommits: 0 },
      { id: 'mixed', devCount: 10, totalCommits: 0 },
      { id: 'unknown', devCount: 10, totalCommits: 0 },
    ]);
    for (const galaxy of expected.galaxies) {
      const row = rows.rows.find((r) => r.id === galaxy.id)!;
      expect(Number(row.pos_x)).toBeCloseTo(galaxy.position[0], 2);
      expect(Number(row.pos_y)).toBeCloseTo(galaxy.position[1], 2);
      expect(Number(row.pos_z)).toBeCloseTo(galaxy.position[2], 2);
    }

    // Snapshot estrito: rodar mais uma vez produz o MESMO conteudo (idempotencia).
    const snapshot = JSON.stringify(rows.rows);
    await spatializeGalaxies({ pool, log: () => {} });
    const after = await pool.query(
      `SELECT id, pos_x, pos_y, pos_z, radius, dev_count FROM galaxies ORDER BY id COLLATE "C"`,
    );
    expect(after.rows).toHaveLength(5);
    expect(JSON.stringify(after.rows)).toBe(snapshot);

    // Nenhum run duplicado em pipeline_runs (mesma chave (stage, target)).
    const runs = await pool.query(
      `SELECT count(*) FROM pipeline_runs WHERE stage = 'spatialize-galaxies'`,
    );
    expect(Number(runs.rows[0]?.count)).toBe(1);
  }, TEST_TIMEOUT_MS);
});
