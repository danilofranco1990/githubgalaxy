/**
 * TileSelector — selecao de tiles por frustum culling e screen-space error (GU-803, L8).
 *
 * Consome o `tile_index.bin` (GU-601/GU-604) e o `TileLoader` (GU-802) para decidir, a
 * cada frame, o conjunto de tiles que deve estar em memoria. Nenhum byte de tile e
 * interpretado aqui: o parse do indice delega 100% a `decodeTileIndex` de @gu/schema
 * (regra inviolavel #4 — divergencia de writer/reader produz lixo silencioso), e o
 * fetch dos tiles delega ao TileLoader.
 *
 * == #1 — indice em memoria, tiles fora ==
 * `init()` busca o `tile_index.bin`, decodifica com `decodeTileIndex` e constroi
 * `TileIndexTree`: parentes, filhos (start+count — as entradas sao contiguas por
 * (depth, x, y, z) ascendente, contrato do GU-601) e o "erro geometrico" por tile
 * (meia-diagonal da bbox da regiao) pre-computados em arrays tipados. A arvore vive em
 * memoria sem que nenhum tile seja pedido: o fetch so comeca quando o selector decide.
 *
 * == #2 — conjunto visivel por frame ==
 * `selectTiles` (pura, exportada) percorre a arvore em DFS sobre as entradas do indice
 * e, para cada no:
 *   - culling: teste AABB x frustum pelo metodo do p-vertex (6 planos, ~30 ops, zero
 *     alocacao — sem depender do `intersectsBox` do three, que aloca scratch);
 *   - refinamento: desce enquanto `sse > sseThreshold`, onde
 *     `sse = worldSize * viewportHeight / (2 * d * tan(fov/2))` (padrao 3D Tiles/Potree)
 *     com `worldSize` = meia-diagonal da bbox da regiao e `d` = distancia da camera ao
 *     ponto MAIS PROXIMO da bbox (clamp por eixo — tile grande na borda nao refina
 *     cedo demais). Camera dentro da bbox => d=0 => sse=Infinity => refina.
 *   Folhas do refinamento (sse <= limiar OU sem filhos OU na profundidade maxima) sao o
 *   conjunto "selecionado". Nos internos carregam amostra (GU-601): o refinamento e o
 *   mecanismo que troca a amostra por detalhe.
 *
 * == #3 — progressao grosso -> fino ==
 * `update()` emite os loads na ORDEM GLOBAL do indice (depth-major, contrato do GU-601):
 * pai sempre antes do filho. Enquanto um descendente selecionado ainda nao carregou, o
 * ancestral carregado permanece na lista de render como fallback ("o usuario ve algo
 * imediatamente, refina depois"); quando a subarvore fecha, o ancestral sai de render e
 * da memoria (passo #4).
 *
 * == #4 — descarga respeitando o LRU ==
 * `toUnload` = tiles carregados que nao estao no conjunto desejado (fora do frustum, ou
 * refinados alem). O selector larga a referencia e zera o estado; a memoria e devolvida
 * quando o LRU do TileLoader evicta pelo teto (512 MB default). Loads em voo que deixam
 * de ser desejados sao ABORTADOS via AbortController do GU-802 (aceite #4 de la: "quando
 * o tile sai do frustum") — o abort com refcount garante que so o ultimo consumidor
 * cancela o fetch.
 *
 * == #5 — < 2ms por frame ==
 * O per-frame nao aloca: scratch arrays (selecao, pilha, marcadores selDesc/loadedSelDesc/
 * desiredMark/reqMark) criados no init e reutilizados; bboxes lidas dos SoA do indice;
 * matematica escalar direta. Unica alocacao: as listas de strings/render da resposta
 * (inevitavel, o consumidor precisa delas). A medicao real esta em selection.test.ts
 * (bench ~8k entradas, teto 8ms em CI, mediana sub-ms local).
 *
 * == #6 — regra 6 (corte silencioso proibido) ==
 * Tudo que o selector limita e observavel: `SelectionStats` a cada update (visiveis,
 * selecionados, refinados, capados por profundidade, requisitados, abortados, falhos em
 * cooldown, em voo, carregados), evento `tileFailed` com o `TileLoadError` estruturado
 * do loader, evento `indexLoaded`. Tile que falhou NAO e silencioso: permanece desejado
 * e e re-tentado apos `failedRetryFrames` (anti-spam de rede; cooldown 0 = retry a cada
 * frame). Nunca ha `console.log`.
 *
 * == Erros ==
 * `init()` rejeita com `TileSelectorError` estruturado (`code`): HTTP (status), NETWORK
 * (falha de rede), DECODE (TileIndexDecodeError do schema propagado como causa),
 * NO_ROOT (indice sem raiz — corrompido, nunca tolerado). `update()` antes do init ou
 * sem camera lanca NOT_INITIALIZED / NO_CAMERA. Brotli: o fetch transparente do browser
 * e do undici descomprime `content-encoding: br` (learning do GU-606); o buffer que
 * chega ao `decodeTileIndex` e sempre cru. Buffer ainda brotli (ex.: arquivo local)
 * falha alto com BAD_MAGIC — honesto, nao tenta adivinhar.
 */

import {
  decodeTileIndex,
  type DecodedTile,
  type DecodedTileIndex,
} from '@gu/schema';
import { Frustum, Matrix4 } from 'three';
import { TileLoader, TileLoadError } from './TileLoader.js';

// ---------------------------------------------------------------------------------------
// Constantes publicas
// ---------------------------------------------------------------------------------------

/** Erro em espaco de tela default: 1 px — abaixo de um pixel nao refina. */
export const DEFAULT_SSE_THRESHOLD_PX = 1.0;

/** Altura de viewport default (px) para o calculo de SSE. */
export const DEFAULT_VIEWPORT_HEIGHT = 1080;

/** FOV vertical default: 60 graus. */
export const DEFAULT_FOV_RAD = Math.PI / 3;

/**
 * Frames de cooldown apos uma falha antes de re-tentar o tile (anti-spam de rede:
 * um servidor derrubado nao gera 60 requests por segundo).
 */
export const DEFAULT_FAILED_RETRY_FRAMES = 60;

// ---------------------------------------------------------------------------------------
// Tipos geometricos (structural typing — compativeis com THREE.Frustum / THREE.Vector3)
// ---------------------------------------------------------------------------------------

/** Um ponto 3D generico — `THREE.Vector3` e structuralmente compativel. */
export interface Vec3Like {
  readonly x: number;
  readonly y: number;
  readonly z: number;
}

/** Um plano `n.x*x + n.y*y + n.z*z + constant = 0` — compativel com `THREE.Plane`. */
export interface PlaneLike {
  readonly normal: Vec3Like;
  readonly constant: number;
}

/** Seis planos de um frustum — compativel com `THREE.Frustum` (campo `planes`). */
export interface FrustumLike {
  readonly planes: readonly PlaneLike[];
}

// ---------------------------------------------------------------------------------------
// Arvore de bboxes em memoria (#1)
// ---------------------------------------------------------------------------------------

/**
 * A arvore do `tile_index.bin` pronta para o per-frame: parentes e filhos resolvidos,
 * erro geometrico por tile pre-computado. Tudo em arrays tipados alinhados por entrada.
 */
export interface TileIndexTree {
  /** O indice decodificado — views zero-copia sobre o buffer do fetch. */
  readonly index: DecodedTileIndex;
  /** Entrada pai da entrada i, ou -1 para a raiz. */
  readonly parent: Int32Array;
  /** Primeiro filho da entrada i, ou -1 se folha. */
  readonly childStart: Int32Array;
  /** Quantos filhos a entrada i tem (0..8). */
  readonly childCount: Uint8Array;
  /** Meia-diagonal da bbox da regiao da entrada i — o "erro geometrico" do SSE (#2). */
  readonly worldSize: Float32Array;
  /** Profundidade maxima declarada no indice. */
  readonly maxDepth: number;
}

/**
 * Constroi a arvore de bboxes a partir do indice decodificado.
 *
 * As entradas vem ordenadas por (depth, x, y, z) ascendente (contrato do GU-601), o que
 * torna os filhos de um no CONTIGUOS: o primeiro filho de (d,x,y,z) e o lower-bound de
 * (d+1, 2x, 2y, 2z) na sequencia (busca binaria), e `childCount` vem do mapa de
 * parentesco. Nao ordena, nao aloca objeto por entrada.
 */
export function buildIndexTree(index: DecodedTileIndex): TileIndexTree {
  const { entryCount: e, depth, x, y, z, bboxMin, bboxMax } = index;

  let roots = 0;
  for (let i = 0; i < e; i++) {
    if (depth[i] === 0) roots++;
  }
  if (roots !== 1) {
    throw new TileSelectorError(
      'NO_ROOT',
      `indice tem ${roots} entrada(s) de profundidade 0 — o octree do GU-601 emite exatamente 1 raiz`,
    );
  }

  const parent = new Int32Array(e).fill(-1);
  const childCount = new Uint8Array(e);
  const keyOf = (d: number, cx: number, cy: number, cz: number): string => `${d}/${cx}/${cy}/${cz}`;

  const keyToIndex = new Map<string, number>();
  for (let i = 0; i < e; i++) {
    keyToIndex.set(keyOf(depth[i]!, x[i]!, y[i]!, z[i]!), i);
  }
  for (let i = 0; i < e; i++) {
    if (depth[i] === 0) continue;
    const p = keyToIndex.get(keyOf(depth[i]! - 1, x[i]! >> 1, y[i]! >> 1, z[i]! >> 1));
    if (p === undefined) continue; // pai ausente: entrada tratada como raiz propria (defensivo)
    parent[i] = p;
    childCount[p]! += 1;
  }
  for (let i = 0; i < e; i++) {
    if (childCount[i]! > 8) {
      throw new TileSelectorError('DECODE', `entrada ${i} declara ${childCount[i]} filhos — octree maximo 8`);
    }
  }

  const childStart = new Int32Array(e).fill(-1);
  const worldSize = new Float32Array(e);
  for (let i = 0; i < e; i++) {
    const dx = bboxMax[3 * i]! - bboxMin[3 * i]!;
    const dy = bboxMax[3 * i + 1]! - bboxMin[3 * i + 1]!;
    const dz = bboxMax[3 * i + 2]! - bboxMin[3 * i + 2]!;
    worldSize[i] = 0.5 * Math.sqrt(dx * dx + dy * dy + dz * dz);
    if (childCount[i] === 0) continue;
    const key = keyOf(depth[i]! + 1, x[i]! * 2, y[i]! * 2, z[i]! * 2);
    childStart[i] = lowerBoundIndex(index, key);
  }

  return { index, parent, childStart, childCount, worldSize, maxDepth: index.maxDepth };
}

/** Lower-bound lexicografico de (depth, x, y, z) sobre as entradas ordenadas. */
function lowerBoundIndex(index: DecodedTileIndex, key: string): number {
  const { entryCount: e, depth, x, y, z } = index;
  const [kd, kx, ky, kz] = key.split('/').map(Number) as [number, number, number, number];
  let lo = 0;
  let hi = e;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (
      depth[mid]! < kd ||
      (depth[mid]! === kd &&
        (x[mid]! < kx || (x[mid]! === kx && (y[mid]! < ky || (y[mid]! === ky && z[mid]! < kz)))))
    ) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }
  return lo;
}

// ---------------------------------------------------------------------------------------
// Selecao pura (#2)
// ---------------------------------------------------------------------------------------

/** Parametros de selecao (SSE). `viewportHeight`/`fov` permitem acompanhar resize. */
export interface SelectionOptions {
  /** Limiar de erro em espaco de tela em pixels. Default: 1.0. */
  readonly sseThreshold?: number;
  /** Altura do viewport em pixels. Default: 1080. */
  readonly viewportHeight?: number;
  /** FOV vertical em radianos. Default: 60 graus. */
  readonly fov?: number;
}

/** Resultado da selecao pura — folhas do refinamento, em ordem depth-major. */
export interface TileSelection {
  /** Entradas selecionadas (a mostrar), grosso -> fino. */
  readonly selected: readonly number[];
  /** Quantas entradas intersetaram o frustum (visiveis, refinadas ou nao). */
  readonly visibleCount: number;
  /** Quantos nos desceram por SSE acima do limiar. */
  readonly refinedCount: number;
  /** Folhas que pararam por nao ter filhos ou estar na profundidade maxima (regra 6). */
  readonly leafCappedCount: number;
}

/** Scratch reutilizavel do per-frame (#5). */
export interface SelectionScratch {
  readonly selected: number[];
  readonly stack: number[];
}

/** Cria um scratch novo (para chamadas avulsas; o TileSelector reutiliza o dele). */
export function createSelectionScratch(): SelectionScratch {
  return { selected: [], stack: [] };
}

/**
 * Selecao pura: dado o frustum e a posicao da camera, devolve as folhas do refinamento.
 * Sem IO, sem estado, deterministica (mesma entrada => mesmas saidas).
 */
export function selectTiles(
  tree: TileIndexTree,
  frustum: FrustumLike,
  cameraPosition: Vec3Like,
  options: SelectionOptions = {},
): TileSelection {
  const scratch = createSelectionScratch();
  const stats = selectInto(tree, frustum, cameraPosition, options, scratch);
  return {
    selected: scratch.selected.slice(),
    visibleCount: stats.visibleCount,
    refinedCount: stats.refinedCount,
    leafCappedCount: stats.leafCappedCount,
  };
}

interface SelectStats {
  visibleCount: number;
  refinedCount: number;
  leafCappedCount: number;
}

/**
 * Selecao pura com scratch reutilizavel (per-frame do TileSelector). A pilha explicita
 * substitui recursao: profundidade do octree <= 9, mas a pilha reutilizada evita
 * alocacao por frame. Respeita `tree.maxDepth` (contrato do GU-601: profundidade cap).
 */
function selectInto(
  tree: TileIndexTree,
  frustum: FrustumLike,
  cameraPosition: Vec3Like,
  options: SelectionOptions,
  scratch: SelectionScratch,
): SelectStats {
  const { index, childStart, childCount, worldSize, maxDepth } = tree;
  const { bboxMin, bboxMax } = index;
  const sseThreshold = options.sseThreshold ?? DEFAULT_SSE_THRESHOLD_PX;
  const viewportHeight = options.viewportHeight ?? DEFAULT_VIEWPORT_HEIGHT;
  const fov = options.fov ?? DEFAULT_FOV_RAD;
  const halfTan = Math.tan(fov / 2);

  const selected = scratch.selected;
  selected.length = 0;
  const stack = scratch.stack;
  stack.length = 0;
  stack.push(0);

  const stats: SelectStats = { visibleCount: 0, refinedCount: 0, leafCappedCount: 0 };

  while (stack.length > 0) {
    const i = stack.pop();
    if (i === undefined) break; // inalcancavel (guard do noUncheckedIndexedAccess)
    if (!intersectsFrustum(frustum.planes, bboxMin, bboxMax, i)) continue;
    stats.visibleCount += 1;

    const sse = screenSpaceError(cameraPosition, bboxMin, bboxMax, worldSize[i]!, i, viewportHeight, halfTan);
    if (sse > sseThreshold && childCount[i]! > 0 && index.depth[i]! < maxDepth) {
      stats.refinedCount += 1;
      // Empurra em ordem inversa para a pilha (LIFO) devolver os filhos em ordem
      // ASCENDENTE de indice — a subarvore do no e percorrida antes dos irmaos (DFS).
      for (let c = childStart[i]! + childCount[i]! - 1; c >= childStart[i]!; c--) {
        stack.push(c);
      }
    } else {
      if (childCount[i]! === 0 || index.depth[i]! >= maxDepth) {
        stats.leafCappedCount += 1;
      }
      selected.push(i);
    }
  }

  return stats;
}

/**
 * Teste AABB x frustum pelo p-vertex (o ponto da bbox mais a favor de cada normal).
 * Se para QUALQUER plano o p-vertex estiver no semi-espaco negativo, a bbox esta fora.
 * ~30 operacoes por teste, sem alocacao. Nota: three usa o mesmo metodo internamente
 * (via `intersectsBox`), mas com scratch proprio — aqui e escalar puro.
 */
function intersectsFrustum(
  planes: readonly PlaneLike[],
  bboxMin: Float32Array,
  bboxMax: Float32Array,
  i: number,
): boolean {
  const o = 3 * i;
  const minX = bboxMin[o]!;
  const minY = bboxMin[o + 1]!;
  const minZ = bboxMin[o + 2]!;
  const maxX = bboxMax[o]!;
  const maxY = bboxMax[o + 1]!;
  const maxZ = bboxMax[o + 2]!;
  for (let p = 0; p < planes.length; p++) {
    const plane = planes[p];
    if (plane === undefined) continue;
    const n = plane.normal;
    const px = n.x > 0 ? maxX : minX;
    const py = n.y > 0 ? maxY : minY;
    const pz = n.z > 0 ? maxZ : minZ;
    if (n.x * px + n.y * py + n.z * pz + plane.constant < 0) {
      return false;
    }
  }
  return true;
}

/**
 * Erro em espaco de tela do tile: `worldSize * viewportHeight / (2 * d * tan(fov/2))`.
 * `d` = distancia da camera ao ponto mais proximo da bbox (clamp por eixo) — tile grande
 * com a camera na borda nao conta como "perto". Camera dentro da bbox: d = 0 => Infinity
 * => sempre refina (o tile domina o viewport, queremos detalhe).
 */
function screenSpaceError(
  cameraPosition: Vec3Like,
  bboxMin: Float32Array,
  bboxMax: Float32Array,
  worldSize: number,
  i: number,
  viewportHeight: number,
  halfTan: number,
): number {
  const o = 3 * i;
  const cx = cameraPosition.x;
  const cy = cameraPosition.y;
  const cz = cameraPosition.z;
  const dx = Math.max(0, bboxMin[o]! - cx, cx - bboxMax[o]!);
  const dy = Math.max(0, bboxMin[o + 1]! - cy, cy - bboxMax[o + 1]!);
  const dz = Math.max(0, bboxMin[o + 2]! - cz, cz - bboxMax[o + 2]!);
  const d = Math.sqrt(dx * dx + dy * dy + dz * dz);
  if (d === 0) return Infinity;
  return (worldSize * viewportHeight) / (2 * d * halfTan);
}

// ---------------------------------------------------------------------------------------
// TileSelector — orquestra load/unload com o TileLoader
// ---------------------------------------------------------------------------------------

/** Estados de carga por entrada. */
const IDLE = 0;
const LOADING = 1;
const LOADED = 2;
const FAILED = 3;

/** Um tile carregado pronto para render. */
export interface RenderTile {
  readonly url: string;
  readonly tile: DecodedTile;
  /** Indice da entrada no `tile_index.bin`. */
  readonly entry: number;
}

/** Contagens honestas do frame (regra 6 — nada de corte silencioso). */
export interface SelectionStats {
  /** Entradas que intersetaram o frustum. */
  visible: number;
  /** Folhas do refinamento (a mostrar). */
  selected: number;
  /** Nos que desceram por SSE acima do limiar. */
  refined: number;
  /** Folhas que pararam por capacidade de profundidade (regra 6). */
  leafCapped: number;
  /** Loads novos emitidos neste frame. */
  requested: number;
  /** Loads em voo cancelados (tile saiu do frustum). */
  aborted: number;
  /** Tiles desejados em cooldown de falha (nao re-tentados neste frame). */
  failed: number;
  /** Loads ainda em voo. */
  inFlight: number;
  /** Tiles carregados em memoria. */
  loaded: number;
}

/** Resultado de um `update()`: o que renderizar, o que pedir e o que largar. */
export interface SelectionResult {
  /** Tiles carregados e desejados — os que o canvas deve renderizar. */
  readonly render: readonly RenderTile[];
  /** URLs requisitadas NESTE frame, grosso -> fino. */
  readonly toLoad: readonly string[];
  /** URLs cujas referencias devem ser largadas (fora do frustum / refinado alem). */
  readonly toUnload: readonly string[];
  readonly stats: SelectionStats;
}

/** Eventos observaveis do selector (regra 6). */
export type TileSelectorEvent =
  | { readonly type: 'indexLoaded'; readonly entryCount: number; readonly maxDepth: number }
  | { readonly type: 'tileLoaded'; readonly url: string; readonly entry: number; readonly starCount: number }
  | { readonly type: 'tileFailed'; readonly url: string; readonly entry: number; readonly error: TileLoadError }
  | { readonly type: 'selection'; readonly frame: number; readonly stats: SelectionStats };

/** Motivo de falha estruturada do selector. */
export type TileSelectorErrorCode = 'HTTP' | 'NETWORK' | 'DECODE' | 'NO_ROOT' | 'NOT_INITIALIZED' | 'NO_CAMERA';

/** Erro do selector — o consumidor decide o que fazer; a cena nunca trava. */
export class TileSelectorError extends Error {
  override readonly name = 'TileSelectorError';

  constructor(
    readonly code: TileSelectorErrorCode,
    message: string,
    cause?: unknown,
  ) {
    super(message, cause === undefined ? undefined : { cause });
  }
}

/** Opcoes de construcao — injetaveis para determinismo nos testes. */
export interface TileSelectorOptions {
  /** Loader de tiles (GU-802) — propriedade do chamador; `dispose()` nao o derruba. */
  readonly loader: TileLoader;
  /** URL do `tile_index.bin` (manifest.tile_index_url, versao implicita no path). */
  readonly indexUrl: string;
  /** Base dos tiles: `{tileBaseUrl}/{depth}/{x}/{y}/{z}.bin` (ex.: `tiles/{version}`). */
  readonly tileBaseUrl: string;
  /** fetch injetavel (testes). Default: `globalThis.fetch`. */
  readonly fetchFn?: typeof fetch;
  /** Limiar de SSE em px. Default: 1.0. */
  readonly sseThreshold?: number;
  /** Altura do viewport em px. Default: 1080. */
  readonly viewportHeight?: number;
  /** FOV vertical em radianos. Default: 60 graus. */
  readonly fov?: number;
  /** Frames de cooldown apos falha antes de re-tentar. Default: 60. */
  readonly failedRetryFrames?: number;
  /** Callback observavel (regra 6). */
  readonly onEvent?: (event: TileSelectorEvent) => void;
}

/**
 * Orquestra a carga e descarga de tiles a partir do `tile_index.bin`.
 *
 * Fluxo tipico: `init()` (uma vez) -> `setCamera(...)` -> `update()` a cada frame.
 * O `update()` devolve `render` (tiles a desenhar), `toLoad` (URLs pedidas neste frame,
 * grosso -> fino) e `toUnload` (referencias a largar). Ver o cabecalho do arquivo para
 * a politica completa de cada criterio.
 */
export class TileSelector {
  readonly sseThreshold: number;
  readonly viewportHeight: number;
  readonly fov: number;
  readonly failedRetryFrames: number;

  private readonly loader: TileLoader;
  private readonly indexUrl: string;
  private readonly tileBaseUrl: string;
  private readonly fetchFn: typeof fetch;
  private readonly onEvent: ((event: TileSelectorEvent) => void) | undefined;

  private tree: TileIndexTree | undefined;
  /** Estado de carga por entrada (indice do indice). */
  private states: Int8Array | undefined;
  /** Frame em que a entrada falhou (para cooldown). */
  private failedAtFrame: Int32Array | undefined;
  /** Entradas carregadas: indice -> {url, tile}. */
  private loaded: Map<number, RenderTile> | undefined;
  /** Loads em voo: entrada -> controller (para abort ao sair do frustum). */
  private pendingLoads: Map<number, AbortController> | undefined;

  private frustum: FrustumLike | undefined;
  private cameraPosition: Vec3Like | undefined;

  private frame = 0;
  private readonly scratch = createSelectionScratch();
  private selDesc: Int32Array | undefined;
  private loadedSelDesc: Int32Array | undefined;
  private desiredMark: Uint8Array | undefined;
  private reqMark: Uint8Array | undefined;

  constructor(options: TileSelectorOptions) {
    const {
      loader,
      indexUrl,
      tileBaseUrl,
      fetchFn,
      sseThreshold,
      viewportHeight,
      fov,
      failedRetryFrames,
      onEvent,
    } = options;
    if (!(indexUrl.length > 0)) throw new RangeError('indexUrl deve ser nao vazia');
    if (!(tileBaseUrl.length > 0)) throw new RangeError('tileBaseUrl deve ser nao vazia');

    this.loader = loader;
    this.indexUrl = indexUrl;
    this.tileBaseUrl = tileBaseUrl.replace(/\/+$/, '');
    this.fetchFn = fetchFn ?? globalThis.fetch.bind(globalThis);
    this.onEvent = onEvent;

    // Fail fast em parametro invalido — politica proibida seria "vai que cabe".
    this.sseThreshold = sseThreshold ?? DEFAULT_SSE_THRESHOLD_PX;
    if (!(this.sseThreshold > 0)) {
      throw new RangeError(`sseThreshold deve ser > 0, recebido: ${String(this.sseThreshold)}`);
    }
    this.viewportHeight = viewportHeight ?? DEFAULT_VIEWPORT_HEIGHT;
    if (!(this.viewportHeight > 0)) {
      throw new RangeError(`viewportHeight deve ser > 0, recebido: ${String(this.viewportHeight)}`);
    }
    this.fov = fov ?? DEFAULT_FOV_RAD;
    if (!(this.fov > 0 && this.fov < Math.PI)) {
      throw new RangeError(`fov deve estar em (0, PI), recebido: ${String(this.fov)}`);
    }
    this.failedRetryFrames = failedRetryFrames ?? DEFAULT_FAILED_RETRY_FRAMES;
    if (!(this.failedRetryFrames >= 0)) {
      throw new RangeError(`failedRetryFrames deve ser >= 0, recebido: ${String(this.failedRetryFrames)}`);
    }
  }

  /** O TileLoader usado (observacao de memoria/cache pelo consumidor). */
  get tileLoader(): TileLoader {
    return this.loader;
  }

  /** Indice carregado (undefined antes do `init()`). */
  get index(): DecodedTileIndex | undefined {
    return this.tree?.index;
  }

  /** Arvore de bboxes em memoria (undefined antes do `init()`). */
  get treeIndex(): TileIndexTree | undefined {
    return this.tree;
  }

  /** True apos `init()` bem-sucedido. */
  get ready(): boolean {
    return this.tree !== undefined;
  }

  /**
   * Busca e decodifica o `tile_index.bin` e monta a arvore de bboxes (#1).
   * Nenhum tile e pedido aqui. Falha: `TileSelectorError` (HTTP/NETWORK/DECODE/NO_ROOT).
   */
  async init(): Promise<void> {
    if (this.tree !== undefined) {
      return; // idempotente — chamadas repetidas nao refetchan o indice
    }
    let response: Response;
    try {
      response = await this.fetchFn(this.indexUrl);
    } catch (error) {
      throw new TileSelectorError('NETWORK', `falha de rede ao buscar ${this.indexUrl}`, error);
    }
    if (!response.ok) {
      throw new TileSelectorError(
        'HTTP',
        `HTTP ${response.status} ao buscar ${this.indexUrl} (esperado 200)`,
      );
    }
    let buffer: ArrayBuffer;
    try {
      buffer = await response.arrayBuffer();
    } catch (error) {
      throw new TileSelectorError('NETWORK', `falha ao ler o corpo de ${this.indexUrl}`, error);
    }
    let index: DecodedTileIndex;
    try {
      // REGRA #4: parse exclusivamente no codec compartilhado de @gu/schema.
      index = decodeTileIndex(buffer);
    } catch (error) {
      throw new TileSelectorError('DECODE', `decodeTileIndex rejeitou ${this.indexUrl}`, error);
    }

    const tree = buildIndexTree(index);
    const e = index.entryCount;
    this.tree = tree;
    this.states = new Int8Array(e);
    this.failedAtFrame = new Int32Array(e).fill(-1);
    this.loaded = new Map();
    this.pendingLoads = new Map();
    this.selDesc = new Int32Array(e);
    this.loadedSelDesc = new Int32Array(e);
    this.desiredMark = new Uint8Array(e);
    this.reqMark = new Uint8Array(e);
    this.emit({ type: 'indexLoaded', entryCount: e, maxDepth: index.maxDepth });
  }

  /**
   * Atualiza o frustum e a posicao da camera a partir das matrizes da camera three.js
   * (as mesmas que o R3F expoe: `projectionMatrix` e `matrixWorldInverse`).
   */
  setCamera(projectionMatrix: Matrix4, viewMatrix: Matrix4, cameraPosition: Vec3Like): void {
    const projView = new Matrix4().multiplyMatrices(projectionMatrix, viewMatrix);
    this.frustum = new Frustum().setFromProjectionMatrix(projView);
    this.cameraPosition = cameraPosition;
  }

  /** Define frustum + posicao explicitos (testes/uso avulso). */
  setView(frustum: FrustumLike, cameraPosition: Vec3Like): void {
    this.frustum = frustum;
    this.cameraPosition = cameraPosition;
  }

  /**
   * Frame de selecao: escolhe o conjunto visivel, emite loads grosso -> fino, aborta
   * loads que sairam do frustum e devolve render/toLoad/toUnload + stats honestas.
   */
  update(frustum?: FrustumLike, cameraPosition?: Vec3Like): SelectionResult {
    const tree = this.tree;
    if (tree === undefined) {
      throw new TileSelectorError('NOT_INITIALIZED', 'NOT_INITIALIZED: update() exige init() antes');
    }
    const f = frustum ?? this.frustum;
    const p = cameraPosition ?? this.cameraPosition;
    if (f === undefined || p === undefined) {
      throw new TileSelectorError('NO_CAMERA', 'NO_CAMERA: update() exige setCamera()/setView() antes');
    }

    this.frame += 1;
    const stats: SelectionStats = {
      visible: 0,
      selected: 0,
      refined: 0,
      leafCapped: 0,
      requested: 0,
      aborted: 0,
      failed: 0,
      inFlight: 0,
      loaded: 0,
    };

    // 1) selecao pura (scratch reutilizado — #5). O `this` como options e intencional:
    // a classe expoe exatamente sseThreshold/viewportHeight/fov com os mesmos nomes.
    const sel = selectInto(tree, f, p, this, this.scratch);
    const selected = this.scratch.selected;
    stats.visible = sel.visibleCount;
    stats.refined = sel.refinedCount;
    stats.leafCapped = sel.leafCappedCount;
    stats.selected = selected.length;

    const states = this.states as Int8Array;
    const loaded = this.loaded as Map<number, RenderTile>;
    const pendingLoads = this.pendingLoads as Map<number, AbortController>;
    const failedAtFrame = this.failedAtFrame as Int32Array;

    // 2) contadores de subarvore: selecionados e selecionados-carregados por ancestral
    const selDesc = this.selDesc as Int32Array;
    const loadedSelDesc = this.loadedSelDesc as Int32Array;
    selDesc.fill(0);
    loadedSelDesc.fill(0);
    for (const leaf of selected) {
      selDesc[leaf]! += 1;
      for (let a = tree.parent[leaf]!; a !== -1; a = tree.parent[a]!) {
        selDesc[a]! += 1;
      }
    }
    for (const leaf of selected) {
      if (states[leaf] === LOADED) {
        loadedSelDesc[leaf]! += 1;
        for (let a = tree.parent[leaf]!; a !== -1; a = tree.parent[a]!) {
          loadedSelDesc[a]! += 1;
        }
      }
    }

    // 3) desejados: folhas selecionadas + ancestrais que ainda tem descendente a carregar
    const desiredMark = this.desiredMark as Uint8Array;
    const reqMark = this.reqMark as Uint8Array;
    desiredMark.fill(0);
    reqMark.fill(0);
    for (const leaf of selected) {
      desiredMark[leaf] = 1;
      for (let a = tree.parent[leaf]!; a !== -1; a = tree.parent[a]!) {
        if (desiredMark[a] === 0 && selDesc[a]! > loadedSelDesc[a]!) {
          desiredMark[a] = 1;
        }
      }
    }

    // 4) fila de requests na ORDEM GLOBAL do indice (depth-major = grosso -> fino, #3)
    const toLoad: string[] = [];
    const toUnload: string[] = [];
    const e = tree.index.entryCount;
    for (let i = 0; i < e; i++) {
      if (desiredMark[i] !== 1 || states[i] === LOADED || states[i] === LOADING || reqMark[i] === 1) {
        continue;
      }
      if (states[i] === FAILED && this.frame - failedAtFrame[i]! <= this.failedRetryFrames) {
        stats.failed += 1; // honesto: desejado, mas em cooldown de falha
        continue;
      }
      reqMark[i] = 1;
      const url = this.tileUrl(tree, i);
      states[i] = LOADING;
      const controller = new AbortController();
      pendingLoads.set(i, controller);
      void this.loader.load(url, { signal: controller.signal }).then(
        (tile) => this.onTileLoaded(i, url, tile),
        (error) => this.onTileFailed(i, url, error),
      );
      toLoad.push(url);
    }
    stats.requested = toLoad.length;

    // 5) aborta loads em voo que deixaram de ser desejados (#4 — aceite do GU-802)
    for (const [i, controller] of pendingLoads) {
      if (desiredMark[i] !== 1) {
        controller.abort();
        pendingLoads.delete(i);
        stats.aborted += 1;
      }
    }

    // 6) render + unload: tiles carregados fora do desejado largam a referencia
    const render: RenderTile[] = [];
    for (const [i, entry] of loaded) {
      if (desiredMark[i] === 1) {
        render.push(entry);
      } else {
        toUnload.push(entry.url);
        loaded.delete(i);
        states[i] = IDLE; // sai da memoria; re-desejado => reload (loader resolve do cache LRU)
      }
    }
    stats.loaded = loaded.size;
    let inFlight = 0;
    for (let i = 0; i < states.length; i++) {
      if (states[i] === LOADING) inFlight += 1;
    }
    stats.inFlight = inFlight;

    this.emit({ type: 'selection', frame: this.frame, stats });
    return { render, toLoad, toUnload, stats };
  }

  /**
   * Limpeza: aborta loads em voo e larga as referencias. Idempotente. NAO derruba o
   * TileLoader (propriedade do chamador).
   */
  dispose(): void {
    if (this.pendingLoads !== undefined) {
      for (const controller of this.pendingLoads.values()) {
        controller.abort();
      }
      this.pendingLoads.clear();
    }
    this.loaded?.clear();
    if (this.states !== undefined) {
      this.states.fill(IDLE);
    }
  }

  // -----------------------------------------------------------------------------------
  // Internos
  // -----------------------------------------------------------------------------------

  private tileUrl(tree: TileIndexTree, i: number): string {
    const { depth, x, y, z } = tree.index;
    return `${this.tileBaseUrl}/${depth[i]}/${x[i]}/${y[i]}/${z[i]}.bin`;
  }

  private onTileLoaded(i: number, url: string, tile: DecodedTile): void {
    this.pendingLoads?.delete(i);
    (this.states as Int8Array)[i] = LOADED;
    this.loaded?.set(i, { url, tile, entry: i });
    this.emit({ type: 'tileLoaded', url, entry: i, starCount: tile.header.starCount });
  }

  private onTileFailed(i: number, url: string, error: unknown): void {
    this.pendingLoads?.delete(i);
    if (error instanceof TileLoadError && error.code === 'ABORTED') {
      // Abortamos porque o tile saiu do frustum: volta ao estado neutro — re-desejado
      // mais tarde refaz o request (politica do #4, nao e falha).
      (this.states as Int8Array)[i] = IDLE;
      return;
    }
    (this.states as Int8Array)[i] = FAILED;
    (this.failedAtFrame as Int32Array)[i] = this.frame;
    if (error instanceof TileLoadError) {
      this.emit({ type: 'tileFailed', url, entry: i, error });
    } else {
      this.emit({
        type: 'tileFailed',
        url,
        entry: i,
        error: new TileLoadError('NETWORK', url, `falha inesperada: ${String(error)}`, 1, error),
      });
    }
  }

  private emit(event: TileSelectorEvent): void {
    this.onEvent?.(event);
  }
}