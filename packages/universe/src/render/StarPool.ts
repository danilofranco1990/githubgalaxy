/**
 * StarPool — pool de slots `THREE.InstancedMesh` para estrelas (GU-804, L8).
 *
 * O pool e a ponte entre os tiles decodificados do TileSelector (GU-803) e a GPU:
 * recebe os `RenderTile[]` de `SelectionResult.render` a cada frame e mantem um
 * `InstancedMesh` por tile carregado — um draw call por tile (aceite #3). Todo o
 * objeto three aqui e construido SEM WebGL (jsdom-conteiner): a renderizacao real e
 * responsabilidade do renderer; o pool so organiza geometria/atributos/malha.
 *
 * == #1 — zero-copia entre tile e GPU (aceite #1) ==
 * Os atributos instanciados sao `InstancedBufferAttribute` construidos sobre as MESMAS
 * views do `DecodedTile` (`tile.position`, `tile.radius`, ...). `decodeTile` de
 * @gu/schema devolve views sobre o `ArrayBuffer` do fetch (identidade, nao copia), e o
 * pool repassa essa identidade ao three: `attribute.array === tile.position` e
 * verdadeiro. Nao existe laco de conversao por estrela em lugar nenhum — a assercao de
 * identidade no teste e a prova, nao o caminho feliz.
 *
 * Nomes dos atributos instanciados = nomes dos campos do tile, LITERALMENTE:
 * `position` (itemSize 3), `radius`, `colorClass`, `brightnessClass`, `metricMass`,
 * `metricRecent`, `metricImpact` (itemSize 1). O shader de GU-805 le esses nomes.
 * Consequencia: a geometria de vertice do slot NAO tem atributo `position` (o nome
 * pertence a posicao da estrela instanciada); o quad unitario expoe `corner` + `uv` —
 * o vertex shader expande `corner` em volta da posicao instanciada.
 *
 * == #2 — um draw call por tile (aceite #3) ==
 * O renderer do three (WebGLRenderer.renderBufferDirect, r185) desenha um
 * `InstancedMesh` inteiro com UMA chamada instanciada: `renderInstances(drawStart,
 * drawCount, object.count)`. Logo, N meshes = N draw calls. `mesh.count` e o numero de
 * instancias desenhadas; o pool seta `mesh.count = tile.header.starCount` a cada bind.
 *
 * == #3 — pool com slots livres: remover/inserir NAO realoca (aceite #4) ==
 * Cada slot e { mesh, geometry } criados UMA vez, com capacidade fixa
 * `slotCapacity` (default 8192 = `octree.tile_capacity` do ADR-tiles). O que e
 * imutavel no slot:
 *   - `instanceMatrix` (r185 aloca `capacity * 16` floats e preenche com identidade no
 *     construtor; `StaticDrawUsage`, nunca re-tocada — o shader de GU-805 nao a usa);
 *   - a geometria de vertice (quad unitario, ~100 bytes);
 *   - o objeto `InstancedMesh` em si.
 * Quando um tile sai (url fora do conjunto desejado) o slot e LIBERADO (fica na lista
 * livre, o mesh NAO e descartado); quando outro tile entra, o pool reutiliza o slot
 * (LIFO). A politica de memoria GPU:
 *   - **free** chama `geometry.dispose()`: o three r185 so deleta buffers GPU no
 *     `dispose` da geometria inteira (NAO existe dispose por atributo — trocar o objeto
 *     do atributo sem dispose vazaria o buffer do tile anterior ate o fim do slot).
 *     Assim a memoria GPU acompanha o conjunto em render, nao o tamanho do pool.
 *   - **bind** recria os 7 objetos `InstancedBufferAttribute` sobre as views do tile
 *     novo. Os ARRAYS sao do tile (zero-copia); so o invólucro muda (7 alocacoes de
 *     objeto, nenhum byte de estrela copiado). O upload para a GPU acontece no proximo
 *     render (a geometria e re-registrada automaticamente apos o dispose).
 * Nunca ha realocacao de buffer inteiro: `instanceMatrix` e os arrays de estrela nunca
 * sao realocados pelo pool — estes ultimos nem sao do pool, sao do tile.
 *
 * == #4 — regra 6: nada de corte silencioso ==
 * Tile com mais estrelas que `slotCapacity` NAO e truncado nem reduzido: lança
 * `StarPoolError('TILE_EXCEEDS_SLOT_CAPACITY')` ANTES de qualquer mutacao (validacao
 * pre-flight atomica — nenhum slot fica pela metade). URLs duplicadas no mesmo `sync`
 * sao contadas em `stats.skipped` (renderizar a mesma estrela duas vezes seria o corte
 * inverso). Toda mutacao emite evento (`slotAllocated`/`tileBound`/`tileFreed`/`sync`)
 * e `stats` expoe contagens honestas. `sync` apos `dispose` lança `POOL_DISPOSED`.
 *
 * == #5 — contrato GPU para GU-805 (shader) ==
 * - `metricMass`/`metricRecent`/`metricImpact` sao `Uint32Array` -> `GL_UNSIGNED_INT`
 *   -> o three r185 usa `vertexAttribIPointer` -> o shader DEVE declara-los como
 *   inteiros (`uint`/`ivec`) e exige GLSL3 (`material.glslVersion = THREE.GLSL3`);
 *   declara-los `float` da `GL_INVALID_OPERATION` no draw.
 * - `colorClass`/`brightnessClass` sao `Uint8Array` com `normalized=false` (default):
 *   o shader recebe o CODIGO cru 0..255 (indice na tupla `COLOR_CLASS`), nao 0..1.
 * - `frustumCulled = false` em todo mesh: o bounding sphere do `InstancedMesh` derivaria
 *   do `instanceMatrix` identidade (esfera degenerada na origem) e o culling sumiria com
 *   o tile inteiro. As posicoes por instancia sao invisiveis ao culling do three.
 *
 * == Erros ==
 * `StarPoolError` com `code`: TILE_EXCEEDS_SLOT_CAPACITY (tile maior que o slot),
 * POOL_DISPOSED (uso apos dispose). Apenas estes dois — o pool nao faz fetch, nao
 * decodifica tile (regra #4: so `decodeTile` de @gu/schema) e nao valida layout.
 */

import * as THREE from 'three';
import type { DecodedTile } from '@gu/schema';
import type { RenderTile } from '../octree/TileSelector.js';

// ---------------------------------------------------------------------------------------
// Constantes e tipos publicos
// ---------------------------------------------------------------------------------------

/** Capacidade default de um slot: o `octree.tile_capacity` do ADR-tiles (8192). */
export const DEFAULT_SLOT_CAPACITY = 8192;

/** Motivos de falha estruturada do pool. */
export type StarPoolErrorCode = 'TILE_EXCEEDS_SLOT_CAPACITY' | 'POOL_DISPOSED';

/** Erro do pool — o consumidor decide o que fazer; a cena nunca trava. */
export class StarPoolError extends Error {
  override readonly name = 'StarPoolError';

  constructor(
    readonly code: StarPoolErrorCode,
    message: string,
  ) {
    super(message);
  }
}

/**
 * Contagens honestas do `sync` (regra 6 — nada de corte silencioso). Os campos sao
 * mutaveis internamente (o sync acumula deltas); o getter `stats` expoe uma visao
 * `Readonly<>` ao consumidor.
 */
export interface StarPoolStats {
  /** Slots alocados no total (ocupados + livres). So cresce; livre != destruido. */
  slots: number;
  /** Slots ocupados neste momento. */
  active: number;
  /** Draw calls do frame: 1 por slot ocupado = 1 por tile carregado (aceite #3). */
  drawCalls: number;
  /** Estrelas nos slots ocupados (soma de `starCount`). */
  stars: number;
  /** Binds realizados NESTE sync (tiles que entraram). */
  bound: number;
  /** Binds em slot reutilizado da lista livre (nao alocou slot novo). */
  reused: number;
  /** Slots liberados NESTE sync (tiles que sairam). */
  freed: number;
  /** URLs duplicadas ignoradas NESTE sync (input do chamador com repeticao). */
  skipped: number;
  /** Bytes dos atributos instanciados dos slots ocupados (estimativa de memoria GPU). */
  bytesOnGpu: number;
}

/** Eventos observaveis do pool (regra 6). */
export type StarPoolEvent =
  | { readonly type: 'slotAllocated'; readonly slot: number; readonly totalSlots: number }
  | {
      readonly type: 'tileBound';
      readonly url: string;
      readonly slot: number;
      readonly starCount: number;
      /** True se o slot veio da lista livre (foi usado por outro tile antes). */
      readonly reused: boolean;
    }
  | { readonly type: 'tileFreed'; readonly url: string; readonly slot: number }
  | { readonly type: 'sync'; readonly stats: StarPoolStats };

/** Opcoes de construcao do pool. */
export interface StarPoolOptions {
  /** Maximo de estrelas por slot. Default: 8192 (octree.tile_capacity). */
  readonly slotCapacity?: number;
  /**
   * Material compartilhado por todos os slots. Default: `MeshBasicMaterial` branco
   * placeholder — GU-805 substitui pelo shader de estrela (cor por colorClass, brilho
   * por brightnessClass). O pool NAO e dono de material injetado (nao o descarta no
   * `dispose`); o material default criado pelo pool, sim.
   */
  readonly material?: THREE.Material;
  /** Callback observavel (regra 6). */
  readonly onEvent?: (event: StarPoolEvent) => void;
}

// ---------------------------------------------------------------------------------------
// Geometria de vertice do slot
// ---------------------------------------------------------------------------------------

/**
 * Quad unitario centrado na origem, 4 vertices + 6 indices. NAO tem atributo
 * `position` de proposito: o nome `position` pertence ao atributo INSTANCIADO (posicao
 * da estrela, #1). O shader de GU-805 expande `corner` em volta da posicao instanciada
 * e usa `uv` para textura/corona.
 */
function createVertexGeometry(): THREE.BufferGeometry {
  const corners = new Float32Array([
    -0.5, -0.5, 0,
    0.5, -0.5, 0,
    0.5, 0.5, 0,
    -0.5, 0.5, 0,
  ]);
  const uv = new Float32Array([0, 0, 1, 0, 1, 1, 0, 1]);
  const index = new Uint16Array([0, 1, 2, 0, 2, 3]);
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('corner', new THREE.BufferAttribute(corners, 3));
  geometry.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
  geometry.setIndex(new THREE.BufferAttribute(index, 1));
  return geometry;
}

// ---------------------------------------------------------------------------------------
// Especificacao dos atributos instanciados (aceite #2 — ordem do layout do tile)
// ---------------------------------------------------------------------------------------

/** Um atributo instanciado: nome no shader, itemSize e a view do tile que o alimenta. */
interface InstancedAttributeSpec {
  readonly name: string;
  readonly itemSize: number;
  readonly arrayOf: (tile: DecodedTile) => THREE.TypedArray;
}

/**
 * Os 7 atributos por instancia, na ordem em que aparecem no corpo do tile
 * (ADR-tiles). `arrayOf` devolve a view zero-copia — o pool NUNCA converte nem copia.
 */
const INSTANCED_ATTRIBUTES: readonly InstancedAttributeSpec[] = [
  { name: 'position', itemSize: 3, arrayOf: (t) => t.position },
  { name: 'radius', itemSize: 1, arrayOf: (t) => t.radius },
  { name: 'colorClass', itemSize: 1, arrayOf: (t) => t.colorClass },
  { name: 'brightnessClass', itemSize: 1, arrayOf: (t) => t.brightnessClass },
  { name: 'metricMass', itemSize: 1, arrayOf: (t) => t.metricMass },
  { name: 'metricRecent', itemSize: 1, arrayOf: (t) => t.metricRecent },
  { name: 'metricImpact', itemSize: 1, arrayOf: (t) => t.metricImpact },
];

// ---------------------------------------------------------------------------------------
// Slot e pool
// ---------------------------------------------------------------------------------------

/** Um slot: mesh + geometria com capacidade fixa, ocupado por uma url ou livre. */
interface Slot {
  readonly mesh: THREE.InstancedMesh;
  readonly geometry: THREE.BufferGeometry;
  /** Url do tile ocupando o slot, ou undefined quando livre. */
  url: string | undefined;
  /** Estrelas do tile ocupando o slot (0 quando livre) — para stats sem re-derivar. */
  starCount: number;
}

/**
 * Pool de `InstancedMesh` por tile carregado. Ver o cabecalho do arquivo para a
 * politica completa (zero-copia #1, draw call por tile #2, slots livres #3, regra 6 #4
 * e o contrato GPU para GU-805 #5).
 */
export class StarPool {
  readonly slotCapacity: number;
  /** Material compartilhado. O pool e dono so do default (ver `StarPoolOptions`). */
  readonly material: THREE.Material;

  private readonly slots: Slot[] = [];
  /** Indices de slots livres (LIFO) — slots reutilizaveis, nunca destruidos. */
  private readonly free: number[] = [];
  /** Url -> indice do slot que a ocupa. */
  private readonly bound = new Map<string, number>();
  /** Lista dos meshes ocupados — MESMA referencia enquanto nada mudar (render barato). */
  private active: THREE.InstancedMesh[] = [];
  private activeDirty = false;
  private starsBound = 0;
  /** Estado + deltas do ULTIMO sync — o que `stats` devolve (regra 6). */
  private lastStats: StarPoolStats;
  private disposed = false;
  private readonly onEvent: ((event: StarPoolEvent) => void) | undefined;
  private readonly ownsMaterial: boolean;

  constructor(options: StarPoolOptions = {}) {
    this.slotCapacity = options.slotCapacity ?? DEFAULT_SLOT_CAPACITY;
    if (!(this.slotCapacity > 0 && Number.isInteger(this.slotCapacity))) {
      throw new RangeError(
        `slotCapacity deve ser um inteiro > 0, recebido: ${String(this.slotCapacity)}`,
      );
    }
    this.onEvent = options.onEvent;
    if (options.material !== undefined) {
      this.material = options.material;
      this.ownsMaterial = false;
    } else {
      // Placeholder sem luz (SDD Secao 14 nao define o material base aqui — e do GU-805).
      this.material = new THREE.MeshBasicMaterial({ color: 0xffffff, toneMapped: false });
      this.ownsMaterial = true;
    }
    this.lastStats = this.computeStateStats();
  }

  /**
   * Slots ocupados, na ordem de indice. A referencia so muda quando o conjunto muda:
   * nada mudou -> MESMA array (render barato, setState com bail out no React); algo
   * mudou -> array NOVA (o componente precisa re-renderizar para montar/desmontar os
   * primitives). Mutar in-place e esvaziar a mesma array quebraria o setState.
   */
  get meshes(): readonly THREE.InstancedMesh[] {
    if (this.activeDirty) {
      const next: THREE.InstancedMesh[] = [];
      for (const slot of this.slots) {
        if (slot.url !== undefined) next.push(slot.mesh);
      }
      this.active = next;
      this.activeDirty = false;
    }
    return this.active;
  }

  /** Estado + deltas do ULTIMO sync (antes do primeiro sync: estado vazio). */
  get stats(): Readonly<StarPoolStats> {
    return this.lastStats;
  }

  /**
   * Reconcilia o pool com o conjunto desejado do frame (o `render` do TileSelector):
   * libera slots cuja url saiu, liga urls novas em slots livres (ou novos slots).
   * Idempotente: chamar duas vezes com os mesmos tiles e no-op. Devolve os meshes
   * ocupados (mesma referencia quando nada mudou — o componente so re-renderiza na
   * mudanca). Falha alto com `StarPoolError` em tile maior que `slotCapacity` (regra 6,
   * validacao atomica ANTES de mutar qualquer slot) ou em uso apos `dispose`.
   */
  sync(tiles: readonly RenderTile[]): readonly THREE.InstancedMesh[] {
    if (this.disposed) {
      throw new StarPoolError(
        'POOL_DISPOSED',
        'sync() apos dispose — o pool nao pode ser reutilizado; crie um novo',
      );
    }

    // Pre-flight atomico (#4): nenhum slot e mutado se QUALQUER tile estourar o slot.
    for (const renderTile of tiles) {
      if (renderTile.tile.header.starCount > this.slotCapacity) {
        throw new StarPoolError(
          'TILE_EXCEEDS_SLOT_CAPACITY',
          `tile ${renderTile.url} tem ${renderTile.tile.header.starCount} estrelas, ` +
            `slotCapacity ${this.slotCapacity} — realocar o instanceMatrix do slot seria ` +
            `a realocacao de buffer inteiro que o pool existe para evitar`,
        );
      }
    }

    const stats: StarPoolStats = {
      slots: this.slots.length,
      active: 0,
      drawCalls: 0,
      stars: 0,
      bound: 0,
      reused: 0,
      freed: 0,
      skipped: 0,
      bytesOnGpu: 0,
    };

    // 1) libera slots cuja url saiu do conjunto desejado.
    const desired = new Set<string>();
    for (const renderTile of tiles) desired.add(renderTile.url);
    for (const [url, slotIndex] of this.bound) {
      if (!desired.has(url)) this.freeSlot(slotIndex, stats);
    }

    // 2) liga urls novas. Duplicata no input: renderiza uma vez e conta (regra 6).
    //    Url ja ligada (mesmo tile de um sync anterior): no-op — idempotencia que o
    //    StrictMode do React e o re-render por frame exigem.
    const seen = new Set<string>();
    for (const renderTile of tiles) {
      if (seen.has(renderTile.url)) {
        stats.skipped += 1;
        continue;
      }
      seen.add(renderTile.url);
      if (this.bound.has(renderTile.url)) continue;
      this.bindTile(renderTile, stats);
    }

    stats.slots = this.slots.length;
    stats.active = this.bound.size;
    stats.drawCalls = this.bound.size;
    stats.stars = this.starsBound;
    stats.bytesOnGpu = this.computeBytesOnGpu();
    this.lastStats = stats;
    this.emit({ type: 'sync', stats });
    return this.meshes;
  }

  /**
   * Libera os recursos GPU de todos os slots e invalida o pool. Idempotente. NAO
   * descarta o material injetado (propriedade do chamador); o material default criado
   * pelo pool, sim.
   */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const slot of this.slots) {
      // mesh.dispose libera o buffer GPU do instanceMatrix (WebGLObjects r185);
      // geometry.dispose libera os buffers dos atributos (WebGLGeometries r185).
      slot.mesh.dispose();
      slot.geometry.dispose();
    }
    if (this.ownsMaterial) this.material.dispose();
    this.slots.length = 0;
    this.free.length = 0;
    this.bound.clear();
    this.active = [];
    this.activeDirty = false;
    this.starsBound = 0;
    this.lastStats = this.computeStateStats();
  }

  // -----------------------------------------------------------------------------------
  // Internos
  // -----------------------------------------------------------------------------------

  /** Estado atual como `StarPoolStats` (deltas zerados) — para o ultimo sync/dispose. */
  private computeStateStats(): StarPoolStats {
    return {
      slots: this.slots.length,
      active: this.bound.size,
      drawCalls: this.bound.size,
      stars: this.starsBound,
      bound: 0,
      reused: 0,
      freed: 0,
      skipped: 0,
      bytesOnGpu: this.computeBytesOnGpu(),
    };
  }

  /** Soma dos `byteLength` dos atributos instanciados dos slots ocupados. */
  private computeBytesOnGpu(): number {
    let bytes = 0;
    for (const slot of this.slots) {
      if (slot.url === undefined) continue;
      for (const spec of INSTANCED_ATTRIBUTES) {
        const attribute = slot.geometry.getAttribute(spec.name);
        if (attribute !== undefined) bytes += attribute.array.byteLength;
      }
    }
    return bytes;
  }

  private allocateSlot(): number {
    const geometry = createVertexGeometry();
    const mesh = new THREE.InstancedMesh(geometry, this.material, this.slotCapacity);
    // #5: posicoes por instancia sao invisiveis ao culling do three (esfera derivaria
    // do instanceMatrix identidade, degenerada) — desligar e obrigatorio, nao otimizacao.
    mesh.frustumCulled = false;
    // A identidade nunca muda apos o construtor — upload unico, StaticDrawUsage.
    mesh.instanceMatrix.setUsage(THREE.StaticDrawUsage);
    this.slots.push({ mesh, geometry, url: undefined, starCount: 0 });
    const index = this.slots.length - 1;
    this.emit({ type: 'slotAllocated', slot: index, totalSlots: this.slots.length });
    return index;
  }

  private bindTile(renderTile: RenderTile, stats: StarPoolStats): void {
    const freeIndex = this.free.pop();
    const reused = freeIndex !== undefined;
    const slotIndex = freeIndex ?? this.allocateSlot();
    const slot = this.slots[slotIndex];
    if (slot === undefined) {
      throw new StarPoolError(
        'TILE_EXCEEDS_SLOT_CAPACITY',
        'slot inexistente apos alocacao — invariante do pool quebrada',
      );
    }
    const tile = renderTile.tile;

    // Atributos instanciados sobre as MESMAS views do tile (zero-copia, #1). Objetos
    // novos por bind; os arrays sao do tile — nunca copiados, nunca convertidos.
    for (const spec of INSTANCED_ATTRIBUTES) {
      slot.geometry.setAttribute(
        spec.name,
        new THREE.InstancedBufferAttribute(spec.arrayOf(tile), spec.itemSize),
      );
    }
    slot.mesh.count = tile.header.starCount;
    slot.mesh.userData.url = renderTile.url;
    slot.url = renderTile.url;
    slot.starCount = tile.header.starCount;
    this.bound.set(renderTile.url, slotIndex);
    this.starsBound += tile.header.starCount;
    this.activeDirty = true;
    stats.bound += 1;
    if (reused) stats.reused += 1;
    this.emit({
      type: 'tileBound',
      url: renderTile.url,
      slot: slotIndex,
      starCount: tile.header.starCount,
      reused,
    });
  }

  private freeSlot(slotIndex: number, stats: StarPoolStats): void {
    const slot = this.slots[slotIndex];
    if (slot === undefined || slot.url === undefined) return;
    const url = slot.url;
    // three r185 so deleta buffers GPU no dispose da geometria inteira (nao ha dispose
    // por atributo) — sem isso o buffer do tile que sai vazaria ate o fim do slot.
    // Liberar no free faz a memoria GPU acompanhar o conjunto em render (#3).
    slot.geometry.dispose();
    slot.url = undefined;
    this.bound.delete(url);
    this.free.push(slotIndex);
    this.starsBound -= slot.starCount;
    slot.starCount = 0;
    this.activeDirty = true;
    stats.freed += 1;
    this.emit({ type: 'tileFreed', url, slot: slotIndex });
  }

  private emit(event: StarPoolEvent): void {
    this.onEvent?.(event);
  }
}