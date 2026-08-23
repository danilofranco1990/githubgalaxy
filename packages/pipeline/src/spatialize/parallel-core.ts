// Nucleo logico do worker de espacializacao paralela — GU-504 (L5-04).
//
// FONTE UNICA da logica do worker: o entrypoint de thread (parallel-worker.ts)
// e o pool FAKE dos testes consomem a MESMA funcao createWorkerCore — o teste
// com workers falsos exercita exatamente o codigo que roda nas threads reais
// (nao uma reimplementacao). O nucleo so usa buffers compartilhados (views
// sobre SharedArrayBuffer clonados por referencia no postMessage — zero-copy,
// aceite #2) e mensagens: 'task' -> 'ready', 'iterate' -> 'shardDone',
// 'release' -> sem resposta; erro -> 'error' (o pool aborta o run).
//
// Determinismo: o worker nao decide NADA — o conductor (parallel.ts) envia a
// arvore (metadados), o t, o passo (mesma formula iterationStep) e os
// centroides; o worker so executa as MESMAS fases do passo serial — 'iterate'
// = stepGalaxyTraverse (forcas; somente leitura de xy) e 'move' =
// stepGalaxyMove (movimento; le so o proprio slot) — sobre o seu shard.
// Separar a leitura (travesia) da escrita (movimento) em duas rondas e o que
// torna a travesia concorrente bit a bit identica ao serial. Resultado idem
// para QUALQUER particao de range (cada estrela e processada por exatamente
// um worker).

import { createPerlin2D, stepGalaxyMove, stepGalaxyTraverse } from './forces.js';
import type { ConstellationPull, GalaxyPoint, GalaxyRecord } from './forces.js';
import type { ForceConfig } from './config.js';
import type { BarnesHutTree } from './barnes-hut.js';

export interface ShardRange {
  start: number;
  end: number;
}

/** Views compartilhadas recebidas pelo worker (clonadas por referencia no postMessage). */
export interface WorkerSharedBuffers {
  xy: Float32Array;
  z: Float32Array;
  z0: Float32Array;
  masses: Float32Array;
  forces: Float32Array;
  commits: Float32Array;
  secondaryGalaxy: Int32Array;
  secondaryFrac: Float32Array;
  tree: {
    nodeMass: Float64Array;
    nodeSx: Float64Array;
    nodeSy: Float64Array;
    nodeCountArr: Int32Array;
    nodeStart: Int32Array;
    nodeDepth: Uint8Array;
    nodeChildBase: Int32Array;
    child: Int32Array;
    order: Int32Array;
  };
}

/** Metadados da arvore construida pelo conductor (o worker so le). */
export interface WorkerTreeMeta {
  root: number;
  rootSide: number;
  minDist2: number;
  theta: number;
  k: number;
  nodeCount: number;
}

export type WorkerRequest =
  | { type: 'task'; taskId: number; shardIdx: number; shard: ShardRange; galaxy: GalaxyRecord; galaxies: GalaxyPoint[]; constellations: ConstellationPull[]; perlinScale: number; n: number; buffers: WorkerSharedBuffers }
  | { type: 'iterate'; taskId: number; t: number; tree: WorkerTreeMeta; centroids: Float32Array }
  | { type: 'move'; taskId: number; t: number }
  | { type: 'release'; taskId: number };

export type WorkerResponse =
  | { type: 'ready' }
  | { type: 'shardDone'; taskId: number; shardIdx: number }
  | { type: 'error'; message: string };

interface TaskState {
  taskId: number;
  shardIdx: number;
  shard: ShardRange;
  galaxy: GalaxyRecord;
  galaxies: GalaxyPoint[];
  constellations: ConstellationPull[];
  perlinScale: number;
  n: number;
  buffers: WorkerSharedBuffers;
}

/**
 * Cria o manipulador de mensagens do worker (config pela workerData da
 * thread; no fake, direto). Retorna null para mensagens sem resposta.
 */
export function createWorkerCore(config: ForceConfig): (request: WorkerRequest) => WorkerResponse | null {
  const noise2 = createPerlin2D(config.seed);
  let task: TaskState | null = null;
  return (request: WorkerRequest): WorkerResponse | null => {
    try {
      switch (request.type) {
        case 'task': {
          const { taskId, shardIdx, shard, galaxy, galaxies, constellations, perlinScale, n, buffers } = request;
          task = { taskId, shardIdx, shard, galaxy, galaxies, constellations, perlinScale, n, buffers };
          return { type: 'ready' };
        }
        case 'iterate': {
          if (task === null) {
            throw new Error('worker recebeu iterate sem task');
          }
          const { taskId, tree: meta, centroids } = request;
          if (taskId !== task.taskId) {
            throw new Error(`iterate de task ${taskId} durante a task ${task.taskId}`);
          }
          const tree: BarnesHutTree = {
            n: task.n,
            root: meta.root,
            rootSide: meta.rootSide,
            minDist2: meta.minDist2,
            theta: meta.theta,
            k: meta.k,
            nodeCount: meta.nodeCount,
            positions: task.buffers.xy,
            masses: task.buffers.masses,
            buffers: task.buffers.tree,
          };
          // Fase 1 (forcas) — SOMENTE leitura de xy: todos os shards travessam
          // as posicoes do INICIO da iteracao (semantica serial). A fase 2
          // (movimento) vem no 'move' — separar a escrita de xy da leitura e
          // o que torna a travesia concorrente segura e deterministica.
          stepGalaxyTraverse(
            config,
            task.galaxy,
            task.galaxies,
            task.buffers.commits,
            task.buffers.secondaryGalaxy,
            task.buffers.secondaryFrac,
            task.constellations,
            tree,
            {
              xy: task.buffers.xy,
              z: task.buffers.z,
              z0: task.buffers.z0,
              masses: task.buffers.masses,
              forces: task.buffers.forces,
              range: task.shard,
              constellationCentroids: centroids,
              noise2,
              perlinScale: task.perlinScale,
            },
          );
          return { type: 'shardDone', taskId, shardIdx: task.shardIdx };
        }
        case 'move': {
          if (task === null) {
            throw new Error('worker recebeu move sem task');
          }
          const { taskId, t } = request;
          if (taskId !== task.taskId) {
            throw new Error(`move de task ${taskId} durante a task ${task.taskId}`);
          }
          // Fase 2 (movimento): le so o proprio slot — concorrente sem race.
          stepGalaxyMove(
            config,
            t,
            task.galaxy,
            task.buffers.xy,
            task.buffers.z,
            task.buffers.z0,
            task.buffers.forces,
            task.shard,
            noise2,
            task.perlinScale,
          );
          return { type: 'shardDone', taskId, shardIdx: task.shardIdx };
        }
        case 'release': {
          if (task !== null && request.taskId !== task.taskId) {
            throw new Error(`release de task ${request.taskId} durante a task ${task.taskId}`);
          }
          task = null;
          return null;
        }
        default:
          throw new Error(`mensagem desconhecida: ${String((request as { type?: string }).type)}`);
      }
    } catch (error) {
      return { type: 'error', message: error instanceof Error ? error.message : String(error) };
    }
  };
}

