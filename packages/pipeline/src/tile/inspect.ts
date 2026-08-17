// Inspetor de tiles binarios (GU-606, L6-06).
//
//   pnpm pipeline inspect-tile <path|url> [--stars N] [--manifest <path|url>]
//
// Ferramenta de debug do formato binario de ADR-20260728-tiles-binarios-octree: imprime
// header, estatisticas do corpo, distribuicoes e anomalias de UM tile — o contraponto do
// risco registrado em GU-606 ("depurar um tile corrompido em producao e as cegas": um
// tile binario nao abre em editor nenhum).
//
// ## Decisoes (registradas por causa das regras inviolaveis)
//
// * **Header lido CRU antes do decode**: um tile corrompido cujo `decodeTile` lancaria
//   (magic errado, versao antiga, truncado) ainda precisa reportar magic/versao/depth/
//   starCount/bbox reais — e exatamente o caso de uso da ferramenta. O `HEADER_OFFSET` do
//   codec nao e exportado (decisao desta task: ler os offsets literais da tabela
//   documentada em tile-codec.ts, que GU-602 protege com assercao de bytes literais);
//   `TILE_HEADER_BYTES` e o erro nomeado `TileDecodeError` sao reusados de @gu/schema.
// * **Anomalias (aceite #4)**: `POSITION_NAN` (algum eixo nao finito), `OUT_OF_BBOX`
//   (eixo fora de `[bboxMin - tol, bboxMax + tol]` com `tol = 1e-3`, documentada em
//   `OUT_OF_BBOX_TOLERANCE`) e `GALAXY_UNKNOWN` (galaxyId >= `manifest.galaxies.length`).
//   Sem manifest a validacao de galaxia NAO acontece — reportado honestamente como
//   "nao validado" com os ids distintos, nunca adivinhado (regra #7).
// * **Regra #6 (sem corte silencioso)**: a lista de devIds por anomalia tem teto de
//   `MAX_DEVIDS_PER_ANOMALY` e o restante e CONTADO na saida ("... e mais N (total T)");
//   as distribuicoes mostram TODAS as classes, inclusive as de contagem 0.
// * **Exit codes**: 0 = inspecao executada (tile valido OU corrompido — o relatorio e a
//   entrega); 1 = nao foi possivel inspecionar (arquivo/URL ilegivel). Manifest quebrado
//   ou ausente nunca derruba a inspecao: vira a secao "galaxy: nao validado (razao)".
// * **URL (aceite #5)**: fetch com suporte a `content-encoding: br` (o R2 serve brotli —
//   GU-603). O undici do Node 22 descomprime br na resposta mas mantem o header
//   (medido em GU-606): descomprimir aqui e o caminho para fetchs antigos; para o Node 22
//   o fallback por assinatura (`TILE_MAGIC` no byte 0) reconhece o corpo ja cru. `gzip`
//   chega descomprimido pelo undici (nao tratar, documentado); qualquer outro encoding e
//   erro claro, nunca bytes silenciosamente errados.
// * **Path relativo**: `pnpm pipeline` roda com cwd = `packages/pipeline` (medido no
//   GU-006), entao um relativo e resolvido contra a RAIZ do monorepo — o mesmo walk do
//   `resolveOutDir` do gen-synthetic. Absoluto passa direto; fora do repo, cai no cwd.
// * **Manifest**: flag `--manifest <path|url>` explicita; sem ela, quando o tile e uma
//   URL no padrao `/tiles/{version}/...`, a URL do manifest e derivada
//   (`/universe/{version}/manifest.json`, layout de GU-604). A validacao do JSON e a de
//   `parseManifest` de @gu/schema — nunca reimplementada.

import { existsSync, readFileSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { brotliDecompressSync } from 'node:zlib';
import {
  TILE_HEADER_BYTES,
  TILE_MAGIC,
  TileDecodeError,
  brightnessClassFromCode,
  colorClassFromCode,
  decodeTile,
  parseManifest,
  type DecodedTile,
  type UniverseManifest,
} from '@gu/schema';

const LITTLE_ENDIAN = true;

/**
 * Offsets literais do header — espelham a tabela autoritativa de `tile-codec.ts`
 * (que nao exporta o proprio `HEADER_OFFSET`; decisao da task de ler os offsets do
 * layout documentado). Qualquer deslocamento aqui e pego pelo teste de bytes literais
 * do GU-602 e pela assercao de round-trip, que usam o codec, nao este arquivo.
 */
const HEADER_OFFSET = {
  magic: 0,
  schemaVersion: 4,
  depth: 6,
  starCount: 8,
  bboxMin: 12,
  bboxMax: 24,
  reserved: 36,
} as const;

/**
 * Tolerancia do `OUT_OF_BBOX`: um eixo fora de `[bboxMin, bboxMax]` so e anomalia se
 * passar desta folga. Existe porque `f32` nao representa exatamente o `f64` de quem
 * produziu a bbox — 1e-3 em unidades de universo (milhares) e folga de sobra para
 * arredondamento legitimo e folga insuficiente para esconder uma estrela perdida.
 */
export const OUT_OF_BBOX_TOLERANCE = 1e-3;

/** Teto de devIds listados por anomalia na saida. O resto e contado ("... e mais N"). */
export const MAX_DEVIDS_PER_ANOMALY = 20;

/** Tipos de anomalia do corpo do tile (aceite #4). */
export type AnomalyKind = 'POSITION_NAN' | 'OUT_OF_BBOX' | 'GALAXY_UNKNOWN';

/** Ordem estavel de reporte (mesma do aceite). */
export const ANOMALY_KINDS: readonly AnomalyKind[] = [
  'POSITION_NAN',
  'OUT_OF_BBOX',
  'GALAXY_UNKNOWN',
];

export type AnomalyCounts = Readonly<Record<AnomalyKind, number>>;

/** Contagens e devIds de cada anomalia. `counts` conta ESTRELAS; `devIds` sao distintos. */
export interface AnomalyReport {
  readonly counts: AnomalyCounts;
  /** Soma dos tres kinds — o numero do resumo "anomalias: N". */
  readonly total: number;
  /** Até `MAX_DEVIDS_PER_ANOMALY` devIds distintos por kind, em ordem de aparecimento. */
  readonly devIds: Readonly<Record<AnomalyKind, readonly number[]>>;
  /** DevIds que ficaram de fora da lista acima — sempre contado (regra #6). */
  readonly truncated: Readonly<Record<AnomalyKind, number>>;
}

/** Header lido cru com DataView — valido mesmo quando o decode falha. */
export interface RawTileHeader {
  readonly magic: number;
  readonly schemaVersion: number;
  readonly depth: number;
  readonly starCount: number;
  readonly bboxMin: readonly [number, number, number];
  readonly bboxMax: readonly [number, number, number];
  readonly reserved: number;
}

/**
 * Le o header com DataView (little-endian explicito, mesmo contrato do codec). Lanca
 * `TileDecodeError('BUFFER_TOO_SHORT')` para buffer menor que o header — o reporte
 * vira o caso `unreadable-header` do relatorio.
 */
export function readRawTileHeader(buffer: ArrayBuffer): RawTileHeader {
  if (buffer.byteLength < TILE_HEADER_BYTES) {
    // Mesmo erro nomeado do codec (BUFFER_TOO_SHORT): o relatorio imprime a mensagem e o
    // teste distingue o caso pelo `kind: 'unreadable-header'`.
    throw new TileDecodeError(
      'BUFFER_TOO_SHORT',
      `buffer tem ${buffer.byteLength} bytes, menor que o header de ${TILE_HEADER_BYTES}`,
    );
  }
  const view = new DataView(buffer);
  return {
    magic: view.getUint32(HEADER_OFFSET.magic, LITTLE_ENDIAN),
    schemaVersion: view.getUint16(HEADER_OFFSET.schemaVersion, LITTLE_ENDIAN),
    depth: view.getUint16(HEADER_OFFSET.depth, LITTLE_ENDIAN),
    starCount: view.getUint32(HEADER_OFFSET.starCount, LITTLE_ENDIAN),
    bboxMin: [
      view.getFloat32(HEADER_OFFSET.bboxMin + 0, LITTLE_ENDIAN),
      view.getFloat32(HEADER_OFFSET.bboxMin + 4, LITTLE_ENDIAN),
      view.getFloat32(HEADER_OFFSET.bboxMin + 8, LITTLE_ENDIAN),
    ],
    bboxMax: [
      view.getFloat32(HEADER_OFFSET.bboxMax + 0, LITTLE_ENDIAN),
      view.getFloat32(HEADER_OFFSET.bboxMax + 4, LITTLE_ENDIAN),
      view.getFloat32(HEADER_OFFSET.bboxMax + 8, LITTLE_ENDIAN),
    ],
    reserved: view.getUint32(HEADER_OFFSET.reserved, LITTLE_ENDIAN),
  };
}

/**
 * Varredura de anomalias do corpo. `galaxyCount` e `manifest.galaxies.length` quando a
 * validacao de galaxia e possivel; `null` desliga o `GALAXY_UNKNOWN` (sem manifest o
 * inspector reporta "nao validado" em vez de chutar).
 *
 * Um eixo `NaN`/`Infinity` conta so como `POSITION_NAN` (o `continue` evita que a mesma
 * estrela entre tambem em `OUT_OF_BBOX` — comparacao com NaN e falsa, mas o intento fica
 * explicito e o relatorio nao conta a mesma estrela duas vezes pelo mesmo defeito).
 */
export function scanAnomalies(
  decoded: DecodedTile,
  galaxyCount: number | null,
): AnomalyReport {
  // Local mutavel: a interface de saida e `Readonly` — a mutacao acontece so aqui dentro.
  const counts: Record<AnomalyKind, number> = { POSITION_NAN: 0, OUT_OF_BBOX: 0, GALAXY_UNKNOWN: 0 };
  const seen: Record<AnomalyKind, Set<number>> = {
    POSITION_NAN: new Set(),
    OUT_OF_BBOX: new Set(),
    GALAXY_UNKNOWN: new Set(),
  };
  const devIds: Record<AnomalyKind, number[]> = {
    POSITION_NAN: [],
    OUT_OF_BBOX: [],
    GALAXY_UNKNOWN: [],
  };
  const truncated: Record<AnomalyKind, number> = {
    POSITION_NAN: 0,
    OUT_OF_BBOX: 0,
    GALAXY_UNKNOWN: 0,
  };
  const { header } = decoded;
  const { bboxMin, bboxMax } = header;

  for (let i = 0; i < header.starCount; i += 1) {
    const devId = decoded.devId[i];
    const x = decoded.position[i * 3];
    const y = decoded.position[i * 3 + 1];
    const z = decoded.position[i * 3 + 2];
    if (devId === undefined || x === undefined || y === undefined || z === undefined) {
      // Inalcancavel para um decode valido (arrays do tamanho exato do starCount);
      // o guard satisfaz noUncheckedIndexedAccess sem mascarar corrupcao.
      break;
    }

    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) {
      counts.POSITION_NAN += 1;
      recordDevId('POSITION_NAN', devId, seen, devIds, truncated);
      continue;
    }

    if (
      x < bboxMin[0] - OUT_OF_BBOX_TOLERANCE ||
      x > bboxMax[0] + OUT_OF_BBOX_TOLERANCE ||
      y < bboxMin[1] - OUT_OF_BBOX_TOLERANCE ||
      y > bboxMax[1] + OUT_OF_BBOX_TOLERANCE ||
      z < bboxMin[2] - OUT_OF_BBOX_TOLERANCE ||
      z > bboxMax[2] + OUT_OF_BBOX_TOLERANCE
    ) {
      counts.OUT_OF_BBOX += 1;
      recordDevId('OUT_OF_BBOX', devId, seen, devIds, truncated);
    }

    if (galaxyCount !== null) {
      const galaxyId = decoded.galaxyId[i];
      if (galaxyId === undefined) break;
      if (galaxyId >= galaxyCount) {
        counts.GALAXY_UNKNOWN += 1;
        recordDevId('GALAXY_UNKNOWN', devId, seen, devIds, truncated);
      }
    }
  }

  return { counts, total: counts.POSITION_NAN + counts.OUT_OF_BBOX + counts.GALAXY_UNKNOWN, devIds, truncated };
}

function recordDevId(
  kind: AnomalyKind,
  devId: number,
  seen: Record<AnomalyKind, Set<number>>,
  devIds: Record<AnomalyKind, number[]>,
  truncated: Record<AnomalyKind, number>,
): void {
  const kindSeen = seen[kind];
  const kindDevIds = devIds[kind];
  if (kindSeen === undefined || kindDevIds === undefined || truncated[kind] === undefined) return;
  if (kindSeen.has(devId)) return;
  kindSeen.add(devId);
  if (kindDevIds.length < MAX_DEVIDS_PER_ANOMALY) {
    kindDevIds.push(devId);
  } else {
    truncated[kind] += 1;
  }
}

/** Min/max de uma metrica do corpo. `null` quando o tile nao tem estrelas. */
export interface MetricMinMax {
  readonly min: number;
  readonly max: number;
}

/**
 * Distribuicao de um campo `u8` de classe: uma entrada por codigo conhecido (ordem da
 * tupla do schema) mais os codigos desconhecidos (ascendente) — classe ilegivel aparece
 * na saida como `code N`, nunca some em silencio.
 */
export type ClassDistribution = ReadonlyArray<{ readonly code: number; readonly count: number }>;

/** Estatisticas do corpo de um tile decodificado. */
export interface TileBodyStats {
  readonly colorDistribution: ClassDistribution;
  readonly brightnessDistribution: ClassDistribution;
  readonly metricMass: MetricMinMax | null;
  readonly metricRecent: MetricMinMax | null;
  readonly metricImpact: MetricMinMax | null;
  readonly radius: MetricMinMax | null;
}

function computeDistribution(codes: Uint8Array, knownCount: number): ClassDistribution {
  const known = new Array<number>(knownCount).fill(0);
  const extras = new Map<number, number>();
  for (let i = 0; i < codes.length; i += 1) {
    const code = codes[i];
    if (code === undefined) break;
    if (code < knownCount) {
      known[code] = (known[code] ?? 0) + 1;
    } else {
      extras.set(code, (extras.get(code) ?? 0) + 1);
    }
  }
  const entries = known.map((count, code) => ({ code, count }));
  for (const [code, count] of [...extras.entries()].sort((a, b) => a[0] - b[0])) {
    entries.push({ code, count });
  }
  return entries;
}

function minMax(values: Float32Array | Uint32Array): MetricMinMax | null {
  if (values.length === 0) return null;
  let min = Infinity;
  let max = -Infinity;
  for (let i = 0; i < values.length; i += 1) {
    const value = values[i];
    if (value === undefined) break;
    if (value < min) min = value;
    if (value > max) max = value;
  }
  return { min, max };
}

/** Estatisticas do corpo. Um tile de 0 estrelas devolve `null` em todos os min/max. */
export function computeBodyStats(decoded: DecodedTile): TileBodyStats {
  return {
    colorDistribution: computeDistribution(decoded.colorClass, 5),
    brightnessDistribution: computeDistribution(decoded.brightnessClass, 6),
    metricMass: minMax(decoded.metricMass),
    metricRecent: minMax(decoded.metricRecent),
    metricImpact: minMax(decoded.metricImpact),
    radius: minMax(decoded.radius),
  };
}

/**
 * Secao de galaxia do relatorio: validada contra o manifest (quando ha) ou honestamente
 * nao validada, com os ids distintos que aparecem no tile.
 */
export interface GalaxySection {
  /** `true` quando o manifest permitiu validar os galaxyIds. */
  readonly validated: boolean;
  /** `manifest.galaxies.length` quando validado; `null` caso contrario. */
  readonly galaxyCount: number | null;
  /** Motivo de nao ter validado ('sem manifest' | 'manifest ... indisponivel: ...'). */
  readonly reason: string | null;
  /** galaxyIds distintos presentes no tile, ordenados. */
  readonly distinctIds: readonly number[];
  /** Ids fora de `0..galaxyCount-1` quando validado (subset de `distinctIds`). */
  readonly unknownIds: readonly number[];
}

export function buildGalaxySection(
  decoded: DecodedTile,
  manifest: UniverseManifest | null,
  manifestFailure: string | null,
): GalaxySection {
  const distinct = new Set<number>();
  for (let i = 0; i < decoded.header.starCount; i += 1) {
    const id = decoded.galaxyId[i];
    if (id === undefined) break;
    distinct.add(id);
  }
  const distinctIds = [...distinct].sort((a, b) => a - b);
  if (manifest === null) {
    return {
      validated: false,
      galaxyCount: null,
      reason: manifestFailure ?? 'sem manifest',
      distinctIds,
      unknownIds: [],
    };
  }
  const galaxyCount = manifest.galaxies.length;
  return {
    validated: true,
    galaxyCount,
    reason: null,
    distinctIds,
    unknownIds: distinctIds.filter((id) => id >= galaxyCount),
  };
}

/**
 * Relatorio discriminado da inspecao de um buffer. `unreadable-header` = buffer menor
 * que o header (nem o cru da para ler); `decode-failed` = header cru legivel mas o codec
 * rejeitou o tile (corrompido ou de outra versao); `ok` = decodificado, com estatisticas.
 */
export type TileInspectionReport =
  | {
      readonly kind: 'unreadable-header';
      readonly source: string;
      readonly decodeError: string;
    }
  | {
      readonly kind: 'decode-failed';
      readonly source: string;
      readonly rawHeader: RawTileHeader;
      readonly decodeError: string;
    }
  | {
      readonly kind: 'ok';
      readonly source: string;
      readonly rawHeader: RawTileHeader;
      readonly decoded: DecodedTile;
      readonly stats: TileBodyStats;
      readonly anomalies: AnomalyReport;
      readonly galaxy: GalaxySection;
    };

/**
 * Inspeciona um buffer de tile. `manifest`/`manifestFailure` alimentam a secao de
 * galaxia (validacao ou motivo honesto de nao validacao); `source` e o rotulo da linha
 * "tile:" da saida.
 *
 * NUNCA lanca para conteudo corrompido — o relatorio e a entrega da ferramenta de
 * debug. So o caminho de I/O (loadTileBuffer/loadManifestForInspect) lanca.
 */
export function inspectTileBuffer(
  buffer: ArrayBuffer,
  manifest: UniverseManifest | null,
  manifestFailure: string | null = null,
  source = '',
): TileInspectionReport {
  let rawHeader: RawTileHeader;
  try {
    rawHeader = readRawTileHeader(buffer);
  } catch (error) {
    return {
      kind: 'unreadable-header',
      source,
      decodeError: error instanceof Error ? error.message : String(error),
    };
  }

  let decoded: DecodedTile;
  try {
    decoded = decodeTile(buffer);
  } catch (error) {
    return {
      kind: 'decode-failed',
      source,
      rawHeader,
      decodeError: error instanceof Error ? error.message : String(error),
    };
  }

  return {
    kind: 'ok',
    source,
    rawHeader,
    decoded,
    stats: computeBodyStats(decoded),
    anomalies: scanAnomalies(decoded, manifest === null ? null : manifest.galaxies.length),
    galaxy: buildGalaxySection(decoded, manifest, manifestFailure),
  };
}

// ---------------------------------------------------------------------------------------
// Formatacao
// ---------------------------------------------------------------------------------------

export interface InspectFormatOptions {
  /** `--stars N`: quantas estrelas imprimir em tabela. 0 = sem tabela. */
  readonly stars: number;
  /** Manifest (para nomes de galaxia na tabela). `null` = sem manifest. */
  readonly manifest: UniverseManifest | null;
}

/** Numero para leitura humana: 2 casas, zeros de cauda removidos, NaN/Infinity visiveis. */
function fmtFloat(value: number): string {
  if (!Number.isFinite(value)) return String(value);
  return String(Math.round(value * 100) / 100);
}

function formatVec3(v: readonly [number, number, number]): string {
  return `[${fmtFloat(v[0])},${fmtFloat(v[1])},${fmtFloat(v[2])}]`;
}

/** Bytes do magic em ordem little-endian (em disco): "INUG" para o TILE_MAGIC real. */
function asciiLabel(magic: number): string {
  let out = '';
  for (let shift = 0; shift < 32; shift += 8) {
    const byte = (magic >>> shift) & 0xff;
    out += byte >= 0x20 && byte <= 0x7e ? String.fromCharCode(byte) : '.';
  }
  return out;
}

function formatHeaderLine(header: RawTileHeader): string {
  return (
    `header: magic 0x${header.magic.toString(16).padStart(8, '0')} (${asciiLabel(header.magic)}) | ` +
    `schema v${header.schemaVersion} | depth ${header.depth} | stars ${header.starCount} | reserved ${header.reserved}`
  );
}

/** Nome legivel de uma classe, via funcao do schema (regra #2); codigo fora da tupla vira `code N`. */
function colorName(code: number): string {
  try {
    return colorClassFromCode(code);
  } catch {
    return `code ${code}`;
  }
}

function brightnessName(code: number): string {
  try {
    return brightnessClassFromCode(code);
  } catch {
    return `code ${code}`;
  }
}

function formatDistribution(
  distribution: ClassDistribution,
  label: (code: number) => string,
): string {
  return distribution.map((entry) => `${label(entry.code)} ${entry.count}`).join(' | ');
}

function formatMinMax(name: string, mm: MetricMinMax | null, type: string): string {
  if (mm === null) return `${name}: (tile vazio)`;
  return `${name}: min ${fmtFloat(mm.min)} max ${fmtFloat(mm.max)} (${type})`;
}

function formatGalaxyLine(galaxy: GalaxySection): string {
  if (galaxy.validated) {
    return `galaxy: validado contra manifest (${galaxy.galaxyCount} galaxias)`;
  }
  const ids = galaxy.distinctIds.length === 0 ? '(nenhum)' : galaxy.distinctIds.join(',');
  return `galaxy: nao validado (${galaxy.reason}) — ids distintos: ${ids}`;
}

function formatGalaxyCell(galaxyId: number, manifest: UniverseManifest | null): string {
  if (manifest !== null) {
    const galaxy = manifest.galaxies[galaxyId];
    if (galaxy !== undefined) return galaxy.name;
  }
  return String(galaxyId);
}

const TABLE_COLUMNS = {
  devId: { width: 6, align: 'right' as const },
  pos: { width: 24, align: 'left' as const },
  galaxy: { width: 10, align: 'left' as const },
  color: { width: 14, align: 'left' as const },
  brightness: { width: 10, align: 'left' as const },
  radius: { width: 8, align: 'right' as const },
  mass: { width: 8, align: 'right' as const },
  recent: { width: 8, align: 'right' as const },
  impact: { width: 8, align: 'right' as const },
};

function padCell(value: string, column: keyof typeof TABLE_COLUMNS): string {
  const spec = TABLE_COLUMNS[column];
  if (spec === undefined) return value;
  return spec.align === 'right' ? value.padStart(spec.width) : value.padEnd(spec.width);
}

/** Labels do header sempre a esquerda (os valores numericos das linhas seguem a coluna). */
function formatTableHeader(): string {
  const cells = [
    'devId'.padEnd(TABLE_COLUMNS.devId.width),
    'pos'.padEnd(TABLE_COLUMNS.pos.width),
    'galaxy'.padEnd(TABLE_COLUMNS.galaxy.width),
    'color'.padEnd(TABLE_COLUMNS.color.width),
    'brightness'.padEnd(TABLE_COLUMNS.brightness.width),
    'radius'.padEnd(TABLE_COLUMNS.radius.width),
    'mass'.padEnd(TABLE_COLUMNS.mass.width),
    'recent'.padEnd(TABLE_COLUMNS.recent.width),
    'impact'.padEnd(TABLE_COLUMNS.impact.width),
  ];
  return cells.join('  ');
}

/** Tabela das estrelas (--stars N). O corte da tabela e contado no cabecalho (regra #6). */
function formatStarTable(
  report: Extract<TileInspectionReport, { readonly kind: 'ok' }>,
  options: InspectFormatOptions,
): string {
  const { decoded } = report;
  const starCount = decoded.header.starCount;
  if (starCount === 0) {
    return 'estrelas: (tile vazio — 0 estrelas)';
  }
  const show = Math.min(options.stars, starCount);
  const lines: string[] = [
    show < starCount ? `estrelas (${show} de ${starCount}):` : `estrelas (${starCount}):`,
    formatTableHeader(),
  ];
  for (let i = 0; i < show; i += 1) {
    const devId = decoded.devId[i];
    const x = decoded.position[i * 3];
    const y = decoded.position[i * 3 + 1];
    const z = decoded.position[i * 3 + 2];
    const galaxyId = decoded.galaxyId[i];
    const colorCode = decoded.colorClass[i];
    const brightnessCode = decoded.brightnessClass[i];
    const radius = decoded.radius[i];
    const mass = decoded.metricMass[i];
    const recent = decoded.metricRecent[i];
    const impact = decoded.metricImpact[i];
    if (
      devId === undefined || x === undefined || y === undefined || z === undefined ||
      galaxyId === undefined || colorCode === undefined || brightnessCode === undefined ||
      radius === undefined || mass === undefined || recent === undefined || impact === undefined
    ) {
      break; // inalcancavel para decode valido; guard do noUncheckedIndexedAccess
    }
    const cells = [
      padCell(String(devId), 'devId'),
      padCell(formatVec3([x, y, z]), 'pos'),
      padCell(formatGalaxyCell(galaxyId, options.manifest), 'galaxy'),
      padCell(colorName(colorCode), 'color'),
      padCell(brightnessName(brightnessCode), 'brightness'),
      padCell(fmtFloat(radius), 'radius'),
      padCell(String(mass), 'mass'),
      padCell(String(recent), 'recent'),
      padCell(String(impact), 'impact'),
    ];
    lines.push(cells.join('  '));
  }
  return lines.join('\n');
}

function formatAnomalies(report: Extract<TileInspectionReport, { readonly kind: 'ok' }>): string {
  const { anomalies, galaxy } = report;
  if (anomalies.total === 0) {
    return 'anomalias: 0';
  }
  const lines: string[] = [`anomalias: ${anomalies.total}`];
  for (const kind of ANOMALY_KINDS) {
    const count = anomalies.counts[kind];
    const listed = anomalies.devIds[kind];
    const truncated = anomalies.truncated[kind];
    if (count === 0 || listed === undefined || truncated === undefined) continue;
    let detail: string;
    if (truncated === 0) {
      detail = `devIds: [${listed.join(', ')}] (todos os ${count})`;
    } else {
      detail = `devIds: [${listed.join(', ')}] ... e mais ${truncated} (total ${count})`;
    }
    if (kind === 'GALAXY_UNKNOWN' && galaxy.validated) {
      detail += ` — galaxyIds: [${galaxy.unknownIds.join(', ')}]`;
    }
    lines.push(`  ${kind}: ${count} — ${detail}`);
  }
  return lines.join('\n');
}

/** Monta o relatorio legivel completo (aceites #1/#2/#3). */
export function formatInspection(
  report: TileInspectionReport,
  options: InspectFormatOptions,
): string {
  if (report.kind === 'unreadable-header') {
    return [
      `tile: ${report.source}`,
      'header: (ilegivel)',
      `erro de decode: ${report.decodeError}`,
      'anomalias: nao calculadas (decode falhou)',
    ].join('\n');
  }
  if (report.kind === 'decode-failed') {
    return [
      `tile: ${report.source}`,
      formatHeaderLine(report.rawHeader),
      `bbox: min ${formatVec3(report.rawHeader.bboxMin)} max ${formatVec3(report.rawHeader.bboxMax)}`,
      `erro de decode: ${report.decodeError}`,
      'anomalias: nao calculadas (decode falhou)',
    ].join('\n');
  }
  const lines: string[] = [
    `tile: ${report.source}`,
    formatHeaderLine(report.rawHeader),
    `bbox: min ${formatVec3(report.rawHeader.bboxMin)} max ${formatVec3(report.rawHeader.bboxMax)}`,
    `color: ${formatDistribution(report.stats.colorDistribution, colorName)}`,
    `brightness: ${formatDistribution(report.stats.brightnessDistribution, brightnessName)}`,
    formatMinMax('metricMass', report.stats.metricMass, 'u32'),
    formatMinMax('metricRecent', report.stats.metricRecent, 'u32'),
    formatMinMax('metricImpact', report.stats.metricImpact, 'u32'),
    formatMinMax('radius', report.stats.radius, 'f32'),
    formatGalaxyLine(report.galaxy),
  ];
  if (options.stars > 0) {
    lines.push(formatStarTable(report, options));
  }
  lines.push(formatAnomalies(report));
  return lines.join('\n');
}

// ---------------------------------------------------------------------------------------
// Fontes: arquivo local e URL do CDN
// ---------------------------------------------------------------------------------------

/** Forma minima de fetch usada pelo inspector — `Response` real ou mock dos testes. */
export type UrlFetch = (url: string) => Promise<Response>;

export function isUrl(target: string): boolean {
  return /^https?:\/\//i.test(target);
}

/**
 * Resolve um path relativo contra a RAIZ do monorepo (mesmo walk do `resolveOutDir` do
 * gen-synthetic, GU-006): `pnpm pipeline` roda com cwd = `packages/pipeline` e o
 * `./tmp/...` do verify e relativo a raiz. Absoluto passa direto; sem `pnpm-workspace.yaml`
 * na ascendencia (CLI chamada fora do repo), cai no cwd.
 */
export function resolveTilePath(target: string, cwd: string = process.cwd()): string {
  if (isAbsolute(target)) return target;
  let cursor = cwd;
  for (;;) {
    if (existsSync(join(cursor, 'pnpm-workspace.yaml'))) {
      return resolve(cursor, target);
    }
    const parent = dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }
  return resolve(cwd, target);
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Baixa os bytes de uma URL com o contrato de encoding do R2 (GU-603): `br` e
 * descomprimido aqui (o fetch do Node NAO descomprime brotli sozinho — ver nota
 * abaixo); `gzip`/`identity`/ausente passam crus (o undici ja descomprime gzip
 * na resposta); qualquer outro encoding e erro claro — nunca bytes
 * interpretados errado em silencio.
 *
 * Nota (medida em GU-606, Node 22.13): o undici descomprime `br` na resposta
 * mas mantem o header `content-encoding: br`. O fallback por assinatura do
 * conteudo cru (tile comeca com `TILE_MAGIC`; manifest JSON comeca com `{`)
 * distingue "ja descomprimido" de "brotli corrompido" sem depender da versao
 * do Node — e os consumidores (decodeTile/parseManifest) sao quem valida o
 * conteudo de verdade.
 */
export async function fetchBytes(url: string, fetchImpl?: UrlFetch): Promise<ArrayBuffer> {
  const impl = fetchImpl ?? ((input: string) => globalThis.fetch(input));
  let response: Response;
  try {
    response = await impl(url);
  } catch (error) {
    throw new Error(`falha de rede ao buscar ${url}: ${messageOf(error)}`);
  }
  if (response.status !== 200) {
    throw new Error(`HTTP ${response.status} ao buscar ${url} (esperado 200)`);
  }
  const body = await response.arrayBuffer();
  const encoding = (response.headers.get('content-encoding') ?? 'identity').toLowerCase();
  switch (encoding) {
    case 'identity':
    case 'gzip':
      // gzip: o fetch do Node (undici) descomprime sozinho e entrega o corpo ja
      // decodificado — descomprimir de novo produziria lixo (documentado na task).
      return body;
    case 'br': {
      try {
        const decompressed = brotliDecompressSync(body);
        return decompressed.buffer.slice(
          decompressed.byteOffset,
          decompressed.byteOffset + decompressed.byteLength,
        );
      } catch {
        // Node >= 22 (undici) ja descomprime br na resposta e MANTEM o header
        // `content-encoding: br` (medido em GU-606): o corpo chega cru.
        // Distinguir de um br genuinamente corrompido pela assinatura do
        // conteudo cru: tile comeca com `TILE_MAGIC`; manifest (JSON) comeca
        // com `{`. Nenhuma das duas -> brotli corrompido de verdade, erro
        // claro — nunca bytes silenciosamente errados.
        const raw = new Uint8Array(body);
        const isTile = raw.length >= 4 && new DataView(body).getUint32(0, LITTLE_ENDIAN) === TILE_MAGIC;
        const isJson = raw.length >= 1 && raw[0] === 0x7b; // '{'
        if (isTile || isJson) {
          return body;
        }
        throw new Error(
          `falha ao descomprimir brotli de ${url}: corpo nao e brotli valido nem conteudo cru conhecido (tile/JSON)`,
        );
      }
    }
    default:
      throw new Error(
        `content-encoding inesperado ${JSON.stringify(encoding)} ao buscar ${url} ` +
          '(esperado br, gzip ou identity)',
      );
  }
}

/**
 * Carrega o buffer de um tile: arquivo local (path absoluto ou relativo a raiz do
 * monorepo) ou URL do CDN (com brotli). Erros de I/O lancam com mensagem clara — e o
 * unico caminho que falha a inspecao (exit 1).
 */
export async function loadTileBuffer(target: string, fetchImpl?: UrlFetch): Promise<ArrayBuffer> {
  if (isUrl(target)) {
    return fetchBytes(target, fetchImpl);
  }
  const path = resolveTilePath(target);
  let file;
  try {
    file = readFileSync(path);
  } catch (error) {
    throw new Error(`arquivo ilegivel ${path}: ${messageOf(error)}`);
  }
  // Copia exata: `readFileSync` pode devolver um Buffer sobre um pool compartilhado, e o
  // `decodeTile` exige `byteLength` exato (40 + 36N) para validar o tile.
  return file.buffer.slice(file.byteOffset, file.byteOffset + file.byteLength);
}

/**
 * Deriva a URL do manifest de uma URL de tile no padrao de producao
 * `/tiles/{version}/...` -> `/universe/{version}/manifest.json` (layout de GU-604).
 * Fora do padrao devolve `null` (sem chute de URL).
 */
export function deriveManifestUrl(tileUrl: string): string | null {
  const match = /^(.*)\/tiles\/([^/]+)\//.exec(tileUrl);
  if (match === null) return null;
  const base = match[1];
  const version = match[2];
  if (base === undefined || version === undefined) return null;
  return `${base}/universe/${version}/manifest.json`;
}

async function loadTextSource(source: string, fetchImpl?: UrlFetch): Promise<string> {
  if (isUrl(source)) {
    const bytes = await fetchBytes(source, fetchImpl);
    return new TextDecoder().decode(bytes);
  }
  try {
    return readFileSync(resolveTilePath(source), 'utf8');
  } catch (error) {
    throw new Error(`arquivo ilegivel ${source}: ${messageOf(error)}`);
  }
}

/** Resultado da tentativa de carregar o manifest para a validacao de galaxia. */
export type ManifestLoadOutcome =
  | { readonly status: 'none' }
  | { readonly status: 'loaded'; readonly manifest: UniverseManifest; readonly source: string }
  | { readonly status: 'failed'; readonly source: string; readonly reason: string };

/**
 * Carrega o manifest: `--manifest` explicito, ou derivado da URL do tile quando o tile
 * e `/tiles/{version}/...`. Falha NUNCA lanca — vira `failed` com razao, que o relatorio
 * imprime na secao de galaxia (a inspecao do tile nao morre por causa do manifest).
 */
export async function loadManifestForInspect(
  manifestArg: string | null,
  tileTarget: string,
  fetchImpl?: UrlFetch,
): Promise<ManifestLoadOutcome> {
  let source: string | null = manifestArg;
  if (source === null && isUrl(tileTarget)) {
    source = deriveManifestUrl(tileTarget);
  }
  if (source === null) {
    return { status: 'none' };
  }
  let text: string;
  try {
    text = await loadTextSource(source, fetchImpl);
  } catch (error) {
    return { status: 'failed', source, reason: messageOf(error) };
  }
  const parsed = parseManifest(text);
  if (!parsed.ok) {
    return { status: 'failed', source, reason: `manifest invalido: ${parsed.error.message}` };
  }
  return { status: 'loaded', manifest: parsed.manifest, source };
}

// ---------------------------------------------------------------------------------------
// Argumentos e run do CLI
// ---------------------------------------------------------------------------------------

export interface ParsedInspectTileArgs {
  /** Path ou URL do tile (posicional obrigatorio). */
  readonly target: string;
  /** `--stars N`: quantas estrelas imprimir em tabela. 0 = sem tabela (default). */
  readonly stars: number;
  /** `--manifest <path|url>`: validacao de galaxyId. `null` = derivar da URL do tile. */
  readonly manifest: string | null;
}

/** Parse puro de inspect-tile (unit-testavel sem spawn). Invalido -> RangeError (exit 1). */
export function parseInspectTileArgs(argv: readonly string[]): ParsedInspectTileArgs {
  let target: string | undefined;
  let stars = 0;
  let manifest: string | null = null;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === undefined) break;
    const value = argv[i + 1];
    switch (arg) {
      case '--stars': {
        if (value === undefined) {
          throw new RangeError('--stars exige um valor (inteiro >= 0)');
        }
        const parsed = Number(value);
        if (!Number.isSafeInteger(parsed) || parsed < 0) {
          throw new RangeError(`--stars deve ser inteiro >= 0, recebido: ${JSON.stringify(value)}`);
        }
        stars = parsed;
        i += 1;
        break;
      }
      case '--manifest': {
        if (value === undefined || value === '') {
          throw new RangeError('--manifest exige um valor (path ou URL)');
        }
        manifest = value;
        i += 1;
        break;
      }
      default:
        if (arg.startsWith('-')) {
          throw new RangeError(`argumento desconhecido: ${JSON.stringify(arg)}`);
        }
        if (target !== undefined) {
          throw new RangeError(
            `apenas um path/url posicional, recebidos: ${JSON.stringify(target)} e ${JSON.stringify(arg)}`,
          );
        }
        target = arg;
    }
  }
  if (target === undefined) {
    throw new RangeError('falta o path/url do tile (uso: inspect-tile <path|url> [--stars N] [--manifest <path|url>])');
  }
  return { target, stars, manifest };
}

/** Dependencias injetaveis do run (mesmo contrato dos demais runs do CLI). */
export interface RunInspectTileDeps {
  log?: (message: string) => void;
  out?: (message: string) => void;
  err?: (message: string) => void;
  setExitCode?: (code: number) => void;
  /** Fetch injetavel para o teste de URL (default: fetch global do Node 22). */
  fetch?: UrlFetch;
}

/**
 * Run do inspect-tile: carrega o tile (arquivo ou URL), tenta o manifest, inspeciona e
 * imprime o relatorio. So falha (exit 1) quando o tile em si nao pode ser lido — tile
 * corrompido e relatorio completo, manifest quebrado e secao "nao validado".
 */
export async function runInspectTile(
  argv: readonly string[],
  deps: RunInspectTileDeps = {},
): Promise<void> {
  const args = parseInspectTileArgs(argv);
  const log = deps.log ?? ((message: string): void => console.log(`[inspect-tile] ${message}`));
  const out = deps.out ?? ((message: string): void => console.log(message));
  const err = deps.err ?? ((message: string): void => console.error(message));
  const setExitCode = deps.setExitCode ?? ((code: number): void => { process.exitCode = code; });

  log(`inspecionando ${args.target}`);
  let buffer: ArrayBuffer;
  try {
    buffer = await loadTileBuffer(args.target, deps.fetch);
  } catch (error) {
    err(`erro ao ler ${args.target}: ${messageOf(error)}`);
    setExitCode(1);
    return;
  }

  const manifestOutcome = await loadManifestForInspect(args.manifest, args.target, deps.fetch);
  const manifest = manifestOutcome.status === 'loaded' ? manifestOutcome.manifest : null;
  const manifestFailure =
    manifestOutcome.status === 'failed'
      ? `manifest (${manifestOutcome.source}) indisponivel: ${manifestOutcome.reason}`
      : null;

  const report = inspectTileBuffer(buffer, manifest, manifestFailure, args.target);
  out(formatInspection(report, { stars: args.stars, manifest }));
}