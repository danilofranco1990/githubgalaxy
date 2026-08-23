/**
 * Testes do render de estrelas por InstancedMesh (GU-804, L8) —
 * src/render/Stars.test.ts.
 *
 * Harness: tiles sinteticos REAIS de @gu/schema (`generateSyntheticTile` — mesmo
 * codec de producao; nenhum byte fabricado na mao) decodificados com `decodeTile`
 * (regra #4: unico reader permitido). O three roda SEM WebGL — jsdom nao tem WebGL, e
 * tudo que o pool faz (construir InstancedMesh/InstancedBufferAttribute, ligar
 * atributos, trocar tiles de slot) e puro JS de dados; so a RENDERIZACAO exige GPU, e
 * ela e medida em GU-808 (Playwright headless). Nenhum `vi.mock` do three: os testes
 * exercitam o codigo real de InstancedMesh/InstancedBufferAttribute/BufferGeometry.
 *
 * O teste do componente React mocka `react/jsx-runtime` (e o dev-runtime), roteando
 * os intrinsic elements `group`/`primitive` para proxies com semantica de
 * montagem/desmontagem — o R3F v9 nao exporta esses elementos como runtime (o
 * reconciler resolve strings JSX), e o reconciler real exige WebGL (`canvas.getContext`
 * nao existe em jsdom). O componente roda com o JSX REAL; so o mapeamento
 * elemento->objeto three e substituido, como o proprio reconciler faria.
 *
 * Mapeamento criterio -> teste:
 *   1. zero-copia (Identidade, nao igualdade)  -> "aceite 1: atributos sao as views"
 *   2. atributos por instancia (7, itemSize)    -> "aceite 2: valores do tile conhecido"
 *   3. um draw call por tile                    -> "aceite 3: um InstancedMesh por tile"
 *   4. pool com slots livres (sem realocacao)   -> "aceite 4: slot reutilizado"
 *   5. 60fps — IMPOSSIVEL em jsdom (nao ha GPU nem frames) -> medido em GU-808 com
 *      Playwright headless; ver secao "Criterio 5" ao final deste arquivo.
 *   6. universo sintetico de 1M estrelas        -> "aceite 6: 1M estrelas, 123 tiles"
 *
 * Regra 6: falha alta em tile > slotCapacity (atomico), duplicatas contadas
 * (`skipped`), eventos observaveis e dispose idempotente — testes proprios.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  act,
  createElement,
  StrictMode,
  type ReactNode,
} from 'react';
import { createRoot, type Root } from 'react-dom/client';
import * as THREE from 'three';
import {
  decodeTile,
  generateSyntheticTile,
  type SyntheticTileResult,
} from '@gu/schema';
import type { RenderTile } from '../octree/TileSelector.js';
import { DEFAULT_SLOT_CAPACITY, StarPool, StarPoolError, type StarPoolEvent } from './StarPool.js';
import { Stars } from './Stars.js';

// ---------------------------------------------------------------------------------------
// Interceptacao do JSX para o teste do componente (ver cabecalho)
// ---------------------------------------------------------------------------------------

/** Tipo do `jsx`/`jsxs` do automatic runtime do React. */
type JsxFn = (
  type: unknown,
  props: Record<string, unknown> | null,
  key?: unknown,
) => ReactNode;

/** Objetos montados via <primitive>, com semantica de montagem/desmontagem. */
const primitiveState = vi.hoisted(() => {
  const mounted = new Set<THREE.Object3D>();
  return {
    mounted,
    list: (): THREE.Object3D[] => [...mounted],
    clear: (): void => {
      mounted.clear();
    },
  };
});

/**
 * Factory do mock do jsx-runtime: reescreve os intrinsic elements `group`/`primitive`
 * para proxies (o reconciler do R3F faria o mesmo mapeamento). Tudo o mais passa
 * intacto ao jsx real.
 */
const jsxProxyFactory = vi.hoisted(() => {
  return async (importOriginal: () => Promise<Record<string, unknown>>) => {
    const actual = await importOriginal();
    const { useEffect } = await import('react');

    function GroupProxy({ children }: { children?: ReactNode }) {
      return children;
    }

    function PrimitiveProxy({ object }: { object: THREE.Object3D }) {
      useEffect(() => {
        primitiveState.mounted.add(object);
        return () => {
          primitiveState.mounted.delete(object);
        };
      }, [object]);
      return null;
    }

    const rewrite = (jsx: JsxFn): JsxFn => (type, props, key) => {
      if (type === 'group') return jsx(GroupProxy, props, key);
      if (type === 'primitive') return jsx(PrimitiveProxy, props, key);
      return jsx(type, props, key);
    };

    return {
      ...actual,
      jsx: rewrite(actual.jsx as JsxFn),
      jsxs: rewrite(actual.jsxs as JsxFn),
      // jsxDEV tem assinatura propria (type, props, key, isStaticChildren, source, self);
      // preserva os argumentos extras ao reescrever o tipo.
      jsxDEV: (...args: unknown[]) => {
        const type = args[0];
        if (type === 'group' || type === 'primitive') {
          const proxyType = type === 'group' ? GroupProxy : PrimitiveProxy;
          return (actual.jsxDEV as (...a: unknown[]) => ReactNode)(proxyType, args[1], args[2], ...args.slice(3));
        }
        return (actual.jsxDEV as (...a: unknown[]) => ReactNode)(...args);
      },
    };
  };
});

vi.mock('react/jsx-runtime', jsxProxyFactory);
vi.mock('react/jsx-dev-runtime', jsxProxyFactory);

// ---------------------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------------------

/** Um tile sintetico decodificado em `RenderTile` (contrato do TileSelector, GU-803). */
function renderTileOf(result: SyntheticTileResult, url: string, entry = 0): RenderTile {
  return { url, tile: decodeTile(result.buffer), entry };
}

function syntheticTile(stars: number, seed: number): SyntheticTileResult {
  return generateSyntheticTile({ stars, seed });
}

/** Ultimo evento de um tipo, do fim para o inicio (lib ES2022 nao tem findLast). */
function lastEventOf(
  events: readonly StarPoolEvent[],
  type: StarPoolEvent['type'],
): StarPoolEvent | undefined {
  for (let i = events.length - 1; i >= 0; i--) {
    if (events[i]!.type === type) return events[i];
  }
  return undefined;
}

const container = document.createElement('div');
document.body.appendChild(container);
let root: Root | undefined;

afterEach(async () => {
  await act(async () => root?.unmount());
  root = undefined;
  container.innerHTML = '';
  primitiveState.clear();
});

// ---------------------------------------------------------------------------------------
// Aceite 1 — zero-copia
// ---------------------------------------------------------------------------------------

describe('GU-804 — aceite 1: zero-copia entre tile e GPU', () => {
  it('InstancedBufferAttribute sobre as MESMAS views do tile (identidade, nao copia)', () => {
    const result = syntheticTile(64, 0x5eed);
    const renderTile = renderTileOf(result, 'tiles/0/0/0/0.bin');
    const pool = new StarPool();
    pool.sync([renderTile]);

    const mesh = pool.meshes[0];
    expect(mesh).toBeInstanceOf(THREE.InstancedMesh);
    const geometry = (mesh as THREE.InstancedMesh).geometry;
    const tile = renderTile.tile;

    // Identidade === de array — o criterio e nao haver laco de conversao; se o pool
    // copiasse qualquer byte, esta assercao falharia.
    expect(geometry.getAttribute('position')!.array).toBe(tile.position);
    expect(geometry.getAttribute('radius')!.array).toBe(tile.radius);
    expect(geometry.getAttribute('colorClass')!.array).toBe(tile.colorClass);
    expect(geometry.getAttribute('brightnessClass')!.array).toBe(tile.brightnessClass);
    expect(geometry.getAttribute('metricMass')!.array).toBe(tile.metricMass);
    expect(geometry.getAttribute('metricRecent')!.array).toBe(tile.metricRecent);
    expect(geometry.getAttribute('metricImpact')!.array).toBe(tile.metricImpact);

    // Todos sao atributos INSTANCIADOS (divisor 1 no renderer) com o itemSize certo.
    const specs: ReadonlyArray<readonly [name: string, itemSize: number]> = [
      ['position', 3],
      ['radius', 1],
      ['colorClass', 1],
      ['brightnessClass', 1],
      ['metricMass', 1],
      ['metricRecent', 1],
      ['metricImpact', 1],
    ];
    for (const [name, itemSize] of specs) {
      const attribute = geometry.getAttribute(name)!;
      expect(attribute).toBeInstanceOf(THREE.InstancedBufferAttribute);
      expect(attribute.itemSize).toBe(itemSize);
      expect(attribute.count).toBe(64);
    }
    // O draw desenha exatamente as estrelas do tile.
    expect((mesh as THREE.InstancedMesh).count).toBe(64);
    // A geometria de vertice NAO tem 'position' (o nome pertence a estrela) — tem corner.
    expect(geometry.getAttribute('corner')).toBeDefined();
  });
});

// ---------------------------------------------------------------------------------------
// Aceite 2 — atributos por instancia
// ---------------------------------------------------------------------------------------

describe('GU-804 — aceite 2: atributos por instancia', () => {
  it('valores corretos para um tile sintetico com estrelas conhecidas', () => {
    const result = syntheticTile(16, 42);
    const renderTile = renderTileOf(result, 'tiles/s42.bin');
    const pool = new StarPool();
    pool.sync([renderTile]);
    const geometry = pool.meshes[0]!.geometry;
    const tile = renderTile.tile;

    expect(geometry.getAttribute('position')!.count).toBe(16);
    expect(geometry.getAttribute('position')!.itemSize).toBe(3);

    for (let i = 0; i < 16; i++) {
      // Estrela gerada (fonte de verdade do sintetico) -> tile decodificado -> GPU.
      // O tile guarda Float32; o gerador usa Math.round sobre doubles — compare em
      // Float32 (Math.fround), nao no double original.
      const p = result.stars[i]!.position;
      expect(geometry.getAttribute('position')!.array[3 * i]).toBe(Math.fround(p[0]));
      expect(geometry.getAttribute('position')!.array[3 * i + 1]).toBe(Math.fround(p[1]));
      expect(geometry.getAttribute('position')!.array[3 * i + 2]).toBe(Math.fround(p[2]));
      expect(geometry.getAttribute('radius')!.array[i]).toBe(tile.radius[i]);
      expect(geometry.getAttribute('colorClass')!.array[i]).toBe(tile.colorClass[i]);
      expect(geometry.getAttribute('brightnessClass')!.array[i]).toBe(tile.brightnessClass[i]);
      expect(geometry.getAttribute('metricMass')!.array[i]).toBe(tile.metricMass[i]);
      expect(geometry.getAttribute('metricRecent')!.array[i]).toBe(tile.metricRecent[i]);
      expect(geometry.getAttribute('metricImpact')!.array[i]).toBe(tile.metricImpact[i]);
    }
  });
});

// ---------------------------------------------------------------------------------------
// Aceite 3 — um draw call por tile
// ---------------------------------------------------------------------------------------

describe('GU-804 — aceite 3: um draw call por tile carregado', () => {
  it('um InstancedMesh por tile: N tiles = N draw calls no renderer', () => {
    const a = renderTileOf(syntheticTile(64, 1), 'tiles/a.bin');
    const b = renderTileOf(syntheticTile(64, 2), 'tiles/b.bin');
    const c = renderTileOf(syntheticTile(64, 3), 'tiles/c.bin');
    const pool = new StarPool();
    pool.sync([a, b, c]);

    expect(pool.meshes).toHaveLength(3);
    for (const mesh of pool.meshes) {
      expect(mesh).toBeInstanceOf(THREE.InstancedMesh);
    }
    const stats = pool.stats;
    expect(stats.drawCalls).toBe(3);
    expect(stats.active).toBe(3);
    expect(stats.stars).toBe(3 * 64);
  });
});

// ---------------------------------------------------------------------------------------
// Aceite 4 — pool com slots livres, sem realocacao
// ---------------------------------------------------------------------------------------

describe('GU-804 — aceite 4: adicionar/remover tiles nao realoca o buffer inteiro', () => {
  it('tile que sai libera o slot; o mesmo tile ao voltar reutiliza MESMO mesh/geometry/instanceMatrix', () => {
    const urlA = 'tiles/a.bin';
    const urlB = 'tiles/b.bin';
    const urlC = 'tiles/c.bin';
    const events: StarPoolEvent[] = [];
    const pool = new StarPool({ onEvent: (event) => events.push(event) });
    const a = renderTileOf(syntheticTile(64, 1), urlA);
    const b = renderTileOf(syntheticTile(64, 2), urlB);
    const c = renderTileOf(syntheticTile(64, 3), urlC);

    pool.sync([a, b, c]);
    const meshB = pool.meshes[1]!;
    const geometryB = meshB.geometry;
    const instanceMatrixB = meshB.instanceMatrix.array;
    expect(pool.stats.slots).toBe(3);

    // B sai do conjunto: slot liberado (livre), mesh NAO destruido.
    pool.sync([a, c]);
    expect(pool.meshes).toHaveLength(2);
    expect(pool.meshes.includes(meshB)).toBe(false);
    expect(pool.stats.slots).toBe(3); // slot continua alocado, apenas livre
    expect(lastEventOf(events, 'tileFreed')).toMatchObject({ type: 'tileFreed', url: urlB });

    // B volta: reutiliza o MESMO slot — nenhuma alocacao nova, nenhuma realocacao.
    pool.sync([a, b, c]);
    expect(pool.meshes).toHaveLength(3);
    expect(pool.stats.slots).toBe(3); // zero slots novos
    expect(pool.stats.reused).toBe(1); // bind em slot da lista livre
    expect(pool.meshes[1]).toBe(meshB); // MESMO objeto InstancedMesh
    expect(meshB.geometry).toBe(geometryB); // MESMA geometria (nao recriada)
    expect(meshB.instanceMatrix.array).toBe(instanceMatrixB); // instanceMatrix nunca realocado
    expect(meshB.count).toBe(64);
    expect(lastEventOf(events, 'tileBound')).toMatchObject({
      type: 'tileBound',
      url: urlB,
      reused: true,
    });

    // Contagem de slotAllocated: so as 3 alocacoes iniciais, nunca mais.
    const allocations = events.filter((event) => event.type === 'slotAllocated');
    expect(allocations).toHaveLength(3);
  });

  it('sync repetido com o mesmo conjunto e no-op (mesma referencia de meshes, zero binds)', () => {
    const a = renderTileOf(syntheticTile(64, 1), 'tiles/a.bin');
    const pool = new StarPool();
    pool.sync([a]);
    const meshes = pool.meshes;
    pool.sync([a]);
    expect(pool.meshes).toBe(meshes); // mesma referencia: nada mudou, sem re-render
    expect(pool.stats.bound).toBe(0);
    expect(pool.stats.freed).toBe(0);
  });

  it('duplicata de url no input e contada em skipped, renderizada uma unica vez', () => {
    const a = renderTileOf(syntheticTile(64, 1), 'tiles/a.bin');
    const b = renderTileOf(syntheticTile(64, 2), 'tiles/b.bin');
    const pool = new StarPool();
    pool.sync([a, b, a]);
    expect(pool.meshes).toHaveLength(2);
    expect(pool.stats.skipped).toBe(1);
    expect(pool.stats.stars).toBe(2 * 64);
  });
});

// ---------------------------------------------------------------------------------------
// Aceite 6 — universo sintetico de 1M estrelas
// ---------------------------------------------------------------------------------------

describe('GU-804 — aceite 6: universo sintetico de 1M estrelas', () => {
  it(
    '123 tiles x 8192 = 1.007.616 estrelas: 123 draw calls, zero-copia, idempotente',
    { timeout: 60_000 },
    () => {
      const tiles: RenderTile[] = [];
      let expectedStars = 0;
      let expectedBytes = 0;
      for (let i = 0; i < 123; i++) {
        const result = syntheticTile(8192, 0x47554e49 + i);
        const tile = decodeTile(result.buffer);
        tiles.push({ url: `tiles/1/${i}.bin`, tile, entry: i });
        expectedStars += tile.header.starCount;
        expectedBytes +=
          tile.position.byteLength +
          tile.radius.byteLength +
          tile.colorClass.byteLength +
          tile.brightnessClass.byteLength +
          tile.metricMass.byteLength +
          tile.metricRecent.byteLength +
          tile.metricImpact.byteLength;
      }
      expect(expectedStars).toBe(1_007_616); // 123 * 8192

      const pool = new StarPool();
      const startedAt = performance.now();
      pool.sync(tiles);
      const elapsedMs = performance.now() - startedAt;

      expect(pool.meshes).toHaveLength(123);
      expect(pool.stats.drawCalls).toBe(123);
      expect(pool.stats.stars).toBe(expectedStars);
      expect(pool.stats.bytesOnGpu).toBe(expectedBytes);
      expect(elapsedMs).toBeLessThan(30_000); // folga generosa; local ~1s

      // Spot-check de zero-copia no ultimo tile ligado.
      const lastMesh = pool.meshes[122]!;
      expect(lastMesh.geometry.getAttribute('position')!.array).toBe(tiles[122]!.tile.position);
      expect(lastMesh.count).toBe(8192);

      // Idempotencia no mesmo conjunto: nada de binds novos, mesmo slot count.
      const slotsBefore = pool.stats.slots;
      pool.sync(tiles);
      expect(pool.stats.slots).toBe(slotsBefore);
      expect(pool.stats.bound).toBe(0);
    },
  );
});

// ---------------------------------------------------------------------------------------
// Regra 6 — sem corte silencioso
// ---------------------------------------------------------------------------------------

describe('GU-804 — regra 6: falha alta, eventos observaveis, dispose', () => {
  it('tile acima do slotCapacity falha alto e ATOMICAMENTE (nada ligado pela metade)', () => {
    const big = decodeTile(syntheticTile(8193, 9).buffer); // 1 acima do default 8192
    const ok = renderTileOf(syntheticTile(64, 1), 'tiles/ok.bin');
    const pool = new StarPool();
    expect(DEFAULT_SLOT_CAPACITY).toBe(8192);

    let thrown: unknown;
    try {
      pool.sync([ok, { url: 'tiles/big.bin', tile: big, entry: 1 }]);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(StarPoolError);
    expect((thrown as StarPoolError).code).toBe('TILE_EXCEEDS_SLOT_CAPACITY');
    expect((thrown as StarPoolError).message).toContain('tiles/big.bin');

    // Atomico: o tile valido que veio antes na lista tambem nao foi ligado.
    expect(pool.meshes).toHaveLength(0);
    expect(pool.stats.slots).toBe(0);
    expect(pool.stats.active).toBe(0);
    expect(pool.stats.stars).toBe(0);
  });

  it('eventos observaveis com contagens honestas a cada sync', () => {
    const events: StarPoolEvent[] = [];
    const pool = new StarPool({ onEvent: (event) => events.push(event) });
    const a = renderTileOf(syntheticTile(64, 1), 'tiles/a.bin');
    const b = renderTileOf(syntheticTile(64, 2), 'tiles/b.bin');

    pool.sync([a, b]);
    expect(events.map((event) => event.type)).toEqual([
      'slotAllocated',
      'tileBound',
      'slotAllocated',
      'tileBound',
      'sync',
    ]);
    const firstSync = lastEventOf(events, 'sync');
    expect(firstSync).toMatchObject({
      type: 'sync',
      stats: { slots: 2, active: 2, drawCalls: 2, stars: 128, bound: 2, reused: 0 },
    });

    pool.sync([a]);
    expect(events.map((event) => event.type)).toEqual([
      'slotAllocated',
      'tileBound',
      'slotAllocated',
      'tileBound',
      'sync',
      'tileFreed',
      'sync',
    ]);
    expect(pool.stats.freed).toBe(1);
    expect(pool.stats.active).toBe(1);

    pool.sync([a, b]);
    expect(pool.stats.bound).toBe(1);
    expect(pool.stats.reused).toBe(1);
  });

  it('dispose e idempotente, libera a geometria e invalida o pool', () => {
    const pool = new StarPool();
    const a = renderTileOf(syntheticTile(64, 1), 'tiles/a.bin');
    pool.sync([a]);
    const geometry = pool.meshes[0]!.geometry;
    const disposeSpy = vi.spyOn(geometry, 'dispose');

    pool.dispose();
    expect(disposeSpy).toHaveBeenCalledTimes(1); // buffers GPU do tile liberados
    pool.dispose(); // idempotente — nao lanca, nao repete

    expect(pool.meshes).toHaveLength(0);
    expect(pool.stats.slots).toBe(0);

    let thrown: unknown;
    try {
      pool.sync([a]);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(StarPoolError);
    expect((thrown as StarPoolError).code).toBe('POOL_DISPOSED');
  });
});

// ---------------------------------------------------------------------------------------
// Componente React (criterio de montagem: um InstancedMesh por tile carregado)
// ---------------------------------------------------------------------------------------

describe('Stars (componente React)', () => {
  it('monta um primitive por tile e sincroniza entrada/saida com o pool real', async () => {
    const a = renderTileOf(syntheticTile(64, 1), 'tiles/a.bin');
    const b = renderTileOf(syntheticTile(64, 2), 'tiles/b.bin');
    const c = renderTileOf(syntheticTile(64, 3), 'tiles/c.bin');

    await act(async () => {
      root = createRoot(container);
      root.render(createElement(Stars, { tiles: [a, b, c] }));
    });
    let mounted = primitiveState.list();
    expect(mounted).toHaveLength(3);
    for (const object of mounted) expect(object).toBeInstanceOf(THREE.InstancedMesh);
    const meshB = mounted[1]!;

    // B sai: o primitive desmonta; o mesh continua vivo no pool (slot livre).
    await act(async () => {
      root!.render(createElement(Stars, { tiles: [a, c] }));
    });
    mounted = primitiveState.list();
    expect(mounted).toHaveLength(2);
    expect(mounted.includes(meshB)).toBe(false);

    // B volta: o MESMO objeto InstancedMesh e remontado (slot reutilizado, aceite 4).
    // O Set de montagem preserva ordem de MONTAGEM (B volta por ultimo) — asserte
    // presenca/identidade, nao posicao.
    await act(async () => {
      root!.render(createElement(Stars, { tiles: [a, b, c] }));
    });
    mounted = primitiveState.list();
    expect(mounted).toHaveLength(3);
    expect(mounted).toContain(meshB);

    // Lista vazia: tudo desmonta.
    await act(async () => {
      root!.render(createElement(Stars, { tiles: [] }));
    });
    expect(primitiveState.list()).toHaveLength(0);
  });

  it('StrictMode remonta sem quebrar: pool descartado no ciclo fantasma e recriado', async () => {
    const a = renderTileOf(syntheticTile(64, 1), 'tiles/a.bin');
    await act(async () => {
      root = createRoot(container);
      root.render(
        createElement(StrictMode, null, createElement(Stars, { tiles: [a] })),
      );
    });
    expect(primitiveState.list()).toHaveLength(1);

    await act(async () => {
      root!.render(createElement(StrictMode, null, createElement(Stars, { tiles: [] })));
    });
    expect(primitiveState.list()).toHaveLength(0);

    await act(async () => {
      root!.render(
        createElement(StrictMode, null, createElement(Stars, { tiles: [a] })),
      );
    });
    expect(primitiveState.list()).toHaveLength(1);
    expect(primitiveState.list()[0]).toBeInstanceOf(THREE.InstancedMesh);
  });

  it('poolFactory injetado e usado (fakes/testes) e o cleanup descarta o pool', async () => {
    const factory = vi.fn(() => new StarPool());
    const a = renderTileOf(syntheticTile(64, 1), 'tiles/a.bin');
    await act(async () => {
      root = createRoot(container);
      root.render(createElement(Stars, { tiles: [a], poolFactory: factory }));
    });
    expect(factory).toHaveBeenCalledTimes(1);
    expect(primitiveState.list()).toHaveLength(1);

    await act(async () => {
      root!.unmount();
      root = undefined;
    });
    expect(primitiveState.list()).toHaveLength(0);
  });
});