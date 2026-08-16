/**
 * Construtor de octree com capacidade por tile (GU-601).
 *
 * Divide o espaco recursivamente ate que nenhum tile exceda `tile_capacity` (default 8192
 * estrelas — ADR-20260728-tiles-binarios-octree). Cada no do octree vira um tile binario
 * em GU-604 (writer): a folha carrega TODAS as estrelas da regiao; o no interno carrega
 * uma **amostra representativa** (as estrelas de maior `metricMass` da regiao) para que o
 * zoom "Universo" mostre estrelas em vez de tiles vazios.
 *
 * Invariantes garantidas aqui (e testadas em `octree.test.ts`):
 *
 * 1. Nenhum tile excede a capacidade: folha e amostra interna tem no maximo
 *    `tileCapacity` estrelas.
 * 2. Toda estrela aparece em EXATAMENTE um tile folha (as folhas particionam a entrada;
 *    as estrelas da amostra de um no interno TAMBEM estao nas folhas dos filhos — o tile
 *    interno e uma vista de longe, nao um destino).
 * 3. Determinismo: MESMAS ESTRELAS produzem a mesma arvore, os mesmos `tileStars`, a
 *    mesma bbox e o mesmo `tile_index.bin` byte a byte — independente da ordem da linha
 *    de entrada (folhas e amostras sao ordenadas por `devId`/massa). Nada aqui depende de
 *    hash, iteracao de Set/Map ou PRNG.
 * 4. Corte silencioso e proibido (regra inviolavel #6): estrela fora dos bounds ou nao
 *    finita lanca `OctreeBoundsError`; regiao que estoura a capacidade na profundidade
 *    maxima lanca `OctreeCapacityError` com contagens na mensagem. Truncar em silencio se
 *    parece cobertura completa.
 *
 * ## Geometria
 *
 * O octree e uma grade de celulas: o filho `{x,y,z}` do no `{x,y,z}` na profundidade `d` e
 * `{x*2+(i&1), y*2+((i>>1)&1), z*2+((i>>2)&1)}` na profundidade `d+1` — o path do tile e a
 * URL `/tiles/{version}/{depth}/{x}/{y}/{z}.bin` do ADR. Cada no guarda a bbox da CELULA
 * (grade exata) e a bbox da REGIAO (envelope apertado das estrelas que ela contem): a do
 * indice e a da regiao, que faz o frustum culling do cliente (GU-803) ser mais justo.
 *
 * ## Uso
 *
 * ```ts
 * const result = buildOctree(stars, { tileCapacity: 8192, maxDepth: 9 });
 * const entries = octreeToIndexEntries(result);       // ordenadas por (depth,x,y,z)
 * const buffer = encodeTileIndex({ maxDepth: result.maxDepth, boundsMin, boundsMax, entries });
 * // GU-604 itera result.nodes e encoda cada tile com encodeTile (packages/schema).
 * ```
 */

import {
  encodeTileIndex,
  type TileIndexEntry,
} from '@gu/schema';
import type { Vec3 } from '@gu/schema';

/**
 * Estrela como o octree a enxerga. O octree NAO precisa das classes de cor/brilho nem das
 * metricas restantes — elas sao anexadas na hora de encodar o tile (GU-604), que faz o
 * mapping de `starIndex` de volta para o registro completo (Postgres / sintetico).
 */
export interface OctreeStarInput {
  /** `dev_id` da estrela — chave estavel (nunca `login`, CLAUDE.md). */
  readonly devId: number;
  /** Posicao no universo (resultado do spatializer, GU-504). */
  readonly position: Vec3;
  /** Massa (commits totais) — define a amostra representativa dos tiles internos. */
  readonly metricMass: number;
}

/** Bounds do universo (mesma forma do `bounds` do manifest). */
export interface OctreeBounds {
  readonly min: Vec3;
  readonly max: Vec3;
}

/** Opcoes do builder. Todos os defaults seguem o ADR-20260728-tiles-binarios-octree. */
export interface OctreeOptions {
  /** Teto de estrelas por tile. Default: 8192 (ADR). */
  readonly tileCapacity?: number;
  /** Profundidade maxima de subdivisao. Default: 9 (ADR). */
  readonly maxDepth?: number;
  /**
   * Bounds da raiz. Default: envelope apertado dos dados de entrada. Quando fornecido,
   * estrelas fora dele lanca `OctreeBoundsError` — nada cai fora da arvore em silencio.
   */
  readonly bounds?: OctreeBounds;
}

/** No do octree — vira um tile binario em GU-604. */
export interface OctreeNode {
  readonly depth: number;
  readonly x: number;
  readonly y: number;
  readonly z: number;
  /** Bbox da CELULA na grade (filhos tileiam o pai exatamente). */
  readonly cellMin: Vec3;
  readonly cellMax: Vec3;
  /** Bbox da REGIAO: envelope apertado de TODAS as estrelas do no. */
  readonly regionMin: Vec3;
  readonly regionMax: Vec3;
  /** Quantas estrelas a REGIAO contem (folhas: todas as do tile; internos: inclui filhos). */
  readonly regionCount: number;
  /**
   * Indices em `OctreeStarInput[]` que o TILE deste no carrega: folha = todas as da
   * regiao; interno = amostra representativa (topo de `metricMass`, desempate por
   * `devId`). O tile nunca fica vazio.
   */
  readonly tileStars: Uint32Array;
  /** Filhos com pelo menos uma estrela, na ordem de octante 0..7. */
  readonly children: readonly OctreeNode[];
}

/** Resultado do builder. `nodes` vem em ordem BFS (raiz primeiro) e e a base do writer. */
export interface OctreeResult {
  readonly root: OctreeNode;
  /** Todos os nos em ordem BFS — ordem deterministica, mesma entrada produz a mesma lista. */
  readonly nodes: readonly OctreeNode[];
  /** Profundidade maxima REALMENTE usada (pode ser menor que `options.maxDepth`). */
  readonly maxDepth: number;
  /** Total de estrelas da entrada (soma das folhas — o que os tiles folha carregam). */
  readonly totalStars: number;
  /** Bounds efetivos da raiz (os fornecidos ou o envelope computado). */
  readonly bounds: OctreeBounds;
}

/** Motivo de rejeicao de estrelas pelo `buildOctree`. */
export type OctreeErrorReason = 'STAR_OUT_OF_BOUNDS' | 'STAR_NOT_FINITE' | 'CAPACITY_AT_MAX_DEPTH';

/** Erro do `buildOctree` — sempre lançado com a estrela e as contagens na mensagem. */
export class OctreeError extends Error {
  readonly reason: OctreeErrorReason;

  constructor(reason: OctreeErrorReason, message: string) {
    super(message);
    this.name = 'OctreeError';
    this.reason = reason;
  }
}

/**
 * Compara duas estrelas para a amostra representativa: maior `metricMass` primeiro;
 * desempate por `devId` ASCENDENTE para que o resultado nao dependa da ordem da entrada
 * (dois datasets com a mesma massa, em ordens diferentes, produzem a MESMA amostra).
 */
function compareForSample(
  a: { metricMass: number; devId: number },
  b: { metricMass: number; devId: number },
): number {
  if (b.metricMass !== a.metricMass) {
    return b.metricMass - a.metricMass;
  }
  return a.devId - b.devId;
}

/** Amostra representativa: os `capacity` maiores por (metricMass desc, devId asc). */
function representativeSample(
  stars: readonly OctreeStarInput[],
  indices: readonly number[],
  capacity: number,
): Uint32Array {
  // Copia de indices que sera ordenada — nunca reordena a entrada nem os indices dos filhos.
  const sorted = indices.slice().sort((i, j) => {
    const a = stars[i]!;
    const b = stars[j]!;
    return compareForSample(a, b);
  });
  return new Uint32Array(sorted.slice(0, capacity));
}

/**
 * Subdivide uma regiao em octantes, devolvendo para cada octante os indices das estrelas
 * que caem nele (na ordem da entrada — a particao e estavel e deterministica).
 */
function partitionByOctant(
  stars: readonly OctreeStarInput[],
  indices: readonly number[],
  cellMin: Vec3,
  cellMax: Vec3,
): number[][] {
  const midX = (cellMin[0] + cellMax[0]) / 2;
  const midY = (cellMin[1] + cellMax[1]) / 2;
  const midZ = (cellMin[2] + cellMax[2]) / 2;

  // 8 buckets, um por octante; `i` entra no bucket cujos bits (x, y, z) descrevem o lado
  // do ponto em cada eixo. Estrelas exatamente na metade ficam no lado "alto" (>=): a
  // regra e fixa, entao a particao e deterministica e as celulas dos filhos tileiam o pai.
  const buckets: number[][] = [[], [], [], [], [], [], [], []];
  for (const i of indices) {
    const p = stars[i]!.position;
    const octant =
      (p[0] >= midX ? 1 : 0) | (p[1] >= midY ? 2 : 0) | (p[2] >= midZ ? 4 : 0);
    buckets[octant]!.push(i);
  }
  return buckets;
}

/** Bbox da regiao (envelope apertado) das estrelas em `indices`. */
function regionBounds(
  stars: readonly OctreeStarInput[],
  indices: readonly number[],
): { min: Vec3; max: Vec3 } {
  let minX = Infinity;
  let minY = Infinity;
  let minZ = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let maxZ = -Infinity;
  for (const i of indices) {
    const p = stars[i]!.position;
    if (p[0] < minX) minX = p[0];
    if (p[1] < minY) minY = p[1];
    if (p[2] < minZ) minZ = p[2];
    if (p[0] > maxX) maxX = p[0];
    if (p[1] > maxY) maxY = p[1];
    if (p[2] > maxZ) maxZ = p[2];
  }
  return {
    min: [minX, minY, minZ],
    max: [maxX, maxY, maxZ],
  };
}

/**
 * Constrói o octree. Ver as invariantes no cabecalho do arquivo.
 *
 * Complexidade: cada estrela participa da particao de todos os niveis acima da sua folha,
 * O(n log n) no pior caso (mesma cota do tile-codec para tiles de 8192 em 9 niveis —
 * medida no bench de GU-504 para o spatializer e esperada aqui na mesma ordem).
 */
export function buildOctree(stars: readonly OctreeStarInput[], options: OctreeOptions = {}): OctreeResult {
  const tileCapacity = options.tileCapacity ?? 8192;
  const maxDepth = options.maxDepth ?? 9;
  if (!Number.isInteger(tileCapacity) || tileCapacity < 1) {
    throw new OctreeError('CAPACITY_AT_MAX_DEPTH', `tileCapacity ${tileCapacity} invalido — precisa ser inteiro >= 1`);
  }
  if (!Number.isInteger(maxDepth) || maxDepth < 0) {
    throw new OctreeError('CAPACITY_AT_MAX_DEPTH', `maxDepth ${maxDepth} invalido — precisa ser inteiro >= 0`);
  }

  // Validacao de finitude e bounds ANTES de construir — uma estrela NaN silenciosamente
  // ignorada faria o tile_index.bin mentir sobre a cobertura do universo (regra #6).
  for (const [i, star] of stars.entries()) {
    for (const axis of [0, 1, 2] as const) {
      const value = star.position[axis];
      if (!Number.isFinite(value)) {
        throw new OctreeError(
          'STAR_NOT_FINITE',
          `estrela ${i} (devId ${star.devId}): posicao no eixo ${axis} e ${value}, nao finita`,
        );
      }
    }
  }

  let bounds = options.bounds;
  if (!bounds) {
    if (stars.length === 0) {
      throw new OctreeError(
        'STAR_OUT_OF_BOUNDS',
        'entrada vazia sem bounds: nao ha como computar o envelope da raiz',
      );
    }
    const envelope = regionBounds(stars, stars.map((_, i) => i));
    bounds = { min: envelope.min, max: envelope.max };
  }

  const all = stars.map((_, i) => i);

  // Cobre a validacao de containment junto com a de finitude (uma so passada nao existe:
  // a containment depende dos bounds, que podem ser computados aqui mesmo).
  for (const i of all) {
    const p = stars[i]!.position;
    if (
      p[0] < bounds.min[0] || p[0] > bounds.max[0] ||
      p[1] < bounds.min[1] || p[1] > bounds.max[1] ||
      p[2] < bounds.min[2] || p[2] > bounds.max[2]
    ) {
      throw new OctreeError(
        'STAR_OUT_OF_BOUNDS',
        `estrela ${i} (devId ${stars[i]!.devId}) em [${p.join(', ')}] esta fora dos bounds ` +
          `[${bounds.min.join(', ')}]..[${bounds.max.join(', ')}]`,
      );
    }
  }

  const nodes: OctreeNode[] = [];

  function buildNode(
    indices: readonly number[],
    depth: number,
    x: number,
    y: number,
    z: number,
    cellMin: Vec3,
    cellMax: Vec3,
  ): OctreeNode {
    const region = regionBounds(stars, indices);
    const isLeaf = indices.length <= tileCapacity || depth >= maxDepth;

    let tileStars: Uint32Array;
    const children: OctreeNode[] = [];

    if (isLeaf) {
      // Folha: todas as estrelas da regiao, ordenadas por devId. A ordem da entrada pode
      // variar entre builds (Postgres nao garante ordem) — ordenar aqui torna o tile
      // identico para as MESMAS estrelas em QUALQUER ordem de entrada.
      tileStars = new Uint32Array(indices.slice().sort((i, j) => stars[i]!.devId - stars[j]!.devId));
    } else {
      // No interno: o tile carrega a amostra representativa (topo de metricMass), e as
      // estrelas da amostra TAMBEM descem para os filhos — as folhas particionam a
      // entrada por completo, o tile interno e so uma vista de longe.
      tileStars = representativeSample(stars, indices, tileCapacity);
      const buckets = partitionByOctant(stars, indices, cellMin, cellMax);
      for (let octant = 0; octant < 8; octant++) {
        const bucket = buckets[octant]!;
        if (bucket.length === 0) continue;
        const half = {
          x: (cellMax[0] - cellMin[0]) / 2,
          y: (cellMax[1] - cellMin[1]) / 2,
          z: (cellMax[2] - cellMin[2]) / 2,
        };
        const childMin: Vec3 = [
          cellMin[0] + (octant & 1 ? half.x : 0),
          cellMin[1] + (octant & 2 ? half.y : 0),
          cellMin[2] + (octant & 4 ? half.z : 0),
        ];
        const childMax: Vec3 = [
          childMin[0] + half.x,
          childMin[1] + half.y,
          childMin[2] + half.z,
        ];
        children.push(
          buildNode(
            bucket,
            depth + 1,
            x * 2 + (octant & 1),
            y * 2 + (octant & 2 ? 1 : 0),
            z * 2 + (octant & 4 ? 1 : 0),
            childMin,
            childMax,
          ),
        );
      }
    }

    // Regra #6: se a profundidade maxima foi atingida com uma regiao acima da capacidade,
    // o tile folha estouraria o teto — e melhor falhar alto com as contagens do que
    // publicar um tile que o cliente (GU-803) nao espera. `tileCapacity` e `maxDepth`
    // configuráveis existem exatamente para desarmar este caso em dados reais.
    if (depth >= maxDepth && indices.length > tileCapacity) {
      throw new OctreeError(
        'CAPACITY_AT_MAX_DEPTH',
        `celula ${depth}/${x}/${y}/${z} tem ${indices.length} estrelas na profundidade ` +
          `maxima ${maxDepth} com tileCapacity ${tileCapacity} — aumente maxDepth ou ` +
          `tileCapacity, ou dados posicionados assim precisam de revisao`,
      );
    }

    const node: OctreeNode = {
      depth,
      x,
      y,
      z,
      cellMin,
      cellMax,
      regionMin: region.min,
      regionMax: region.max,
      regionCount: indices.length,
      tileStars,
      children,
    };
    nodes.push(node);
    return node;
  }

  const root = buildNode(all, 0, 0, 0, 0, bounds.min, bounds.max);

  let maxDepthUsed = 0;
  for (const node of nodes) {
    if (node.depth > maxDepthUsed) maxDepthUsed = node.depth;
  }

  return {
    root,
    nodes,
    maxDepth: maxDepthUsed,
    totalStars: stars.length,
    bounds,
  };
}

/**
 * Achata o octree nas entradas do `tile_index.bin`, ORDENADAS por (depth, x, y, z)
 * ascendente — o contrato de ordem do codec (GU-803 itera da raiz para os filhos sem
 * ordenar nada). `starCount` e o que o TILE carrega (`tileStars`), bbox e a da REGIAO.
 */
export function octreeToIndexEntries(result: OctreeResult): TileIndexEntry[] {
  const entries = result.nodes
    .map((node) => ({
      depth: node.depth,
      x: node.x,
      y: node.y,
      z: node.z,
      starCount: node.tileStars.length,
      bboxMin: node.regionMin,
      bboxMax: node.regionMax,
    }))
    .sort((a, b) => {
      if (a.depth !== b.depth) return a.depth - b.depth;
      if (a.x !== b.x) return a.x - b.x;
      if (a.y !== b.y) return a.y - b.y;
      return a.z - b.z;
    });
  return entries;
}

/**
 * Conveniencia: monta o `tile_index.bin` inteiro de um resultado de `buildOctree`.
 * `boundsMin`/`boundsMax` do header sao os da raiz (os mesmos do manifest).
 */
export function encodeOctreeIndex(result: OctreeResult): ArrayBuffer {
  return encodeTileIndex({
    maxDepth: result.maxDepth,
    boundsMin: result.bounds.min,
    boundsMax: result.bounds.max,
    entries: octreeToIndexEntries(result),
  });
}