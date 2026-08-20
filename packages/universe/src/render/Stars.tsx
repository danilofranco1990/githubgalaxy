/**
 * Stars — render de estrelas por InstancedMesh alimentado direto dos TypedArrays
 * (GU-804, L8).
 *
 * Componente fino sobre o `StarPool`: recebe os `RenderTile[]` de
 * `SelectionResult.render` (GU-803) e mantem um `THREE.InstancedMesh` por tile
 * carregado, com `InstancedBufferAttribute`s sobre as views zero-copia do tile
 * (ver `StarPool` para a politica completa de pool, memoria e o contrato GPU do GU-805).
 *
 * == Fluxo ==
 * `useLayoutEffect` sincroniza o pool com os tiles do frame (diff por URL — tiles que
 * sairam liberam slot, tiles novos ocupam slot livre) e atualiza o estado com os meshes
 * ocupados. O pool devolve a MESMA referencia de lista quando nada mudou, entao o
 * re-render por frame (o TileSelector cria um array novo a cada update) custa so o diff
 * de URLs — sem re-render do React, sem tocar nos meshes.
 *
 * == Montagem no R3F ==
 * Cada mesh ocupado vira um `<primitive>` chaveado pela URL do tile. Quando o tile sai
 * do conjunto, o mesh sai da lista e o R3F o desmonta da cena — o MESH continua vivo no
 * pool, reutilizavel pelo proximo tile (aceite #4: remover/inserir nao realoca o buffer
 * inteiro). `key` = URL: o React reusa o primitive por tile enquanto a URL nao muda.
 *
 * == Ciclo de vida / StrictMode ==
 * O cleanup do `useEffect` descarta o pool no desmonte e anula a referencia — o
 * StrictMode do React (que monta, desmonta e remonta em dev) recria o pool no proximo
 * ciclo sem quebrar: todo acesso usa criacao lazy via `getPool()`.
 *
 * O material default do pool e placeholder (branco, sem luz) — GU-805 substitui pelo
 * shader de estrela. Para injetar outro material, passe `poolFactory` que construa o
 * `StarPool` com `material`.
 */

import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import * as THREE from 'three';
// Só tipos: `group`/`primitive` são intrinsic elements do R3F v9 (augmentacao do JSX
// via ThreeElements), nao exports de runtime — o import type ativa a augmentacao.
import type {} from '@react-three/fiber';
import type { RenderTile } from '../octree/TileSelector.js';
import { StarPool, type StarPoolOptions } from './StarPool.js';

/** Factory default do pool: um `StarPool` com material placeholder. */
export function createStarPool(options?: StarPoolOptions): StarPool {
  return new StarPool(options);
}

export interface StarsProps {
  /** Tiles carregados e desejados deste frame (`SelectionResult.render`). */
  readonly tiles: readonly RenderTile[];
  /** Factory do pool — injetavel para testes e para material customizado. */
  readonly poolFactory?: () => StarPool;
}

export function Stars({ tiles, poolFactory }: StarsProps) {
  const poolRef = useRef<StarPool | null>(null);
  const [meshes, setMeshes] = useState<readonly THREE.InstancedMesh[]>(() => []);

  // Sincroniza com os tiles do frame. Roda a cada update do selector (array novo);
  // o pool devolve a mesma referencia quando nada mudou -> setMeshes e no-op (bail out).
  useLayoutEffect(() => {
    let pool = poolRef.current;
    if (pool === null) {
      pool = (poolFactory ?? createStarPool)();
      poolRef.current = pool;
    }
    setMeshes(pool.sync(tiles));
  }, [tiles, poolFactory]);

  // Descarta o pool no desmonte. StrictMode remonta: o cleanup roda antes do proximo
  // layout effect, que recria o pool via criacao lazy (idempotente, sem estado quebrado).
  useEffect(() => {
    return () => {
      poolRef.current?.dispose();
      poolRef.current = null;
    };
  }, []);

  return (
    <group>
      {meshes.map((mesh) => (
        <primitive key={String(mesh.userData.url)} object={mesh} />
      ))}
    </group>
  );
}