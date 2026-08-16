/**
 * Testes do construtor de octree (GU-601). Cobre os criterios de aceite:
 *
 * 1. Nenhum tile excede `tile_capacity` (default 8192, ADR-tiles-binarios-octree).
 * 2. Tiles de niveis superiores carregam amostra representativa (topo de `metricMass`,
 *    desempate por `devId`), nunca ficam vazios.
 * 3. Profundidade maxima configuravel (default 9); regiao que estoura na profundidade
 *    maxima falha alto com contagens (regra inviolavel #6 — corte silencioso e proibido).
 * 4. `tile_index.bin` (via `octreeToIndexEntries` + codec de @gu/schema) traz path, bbox e
 *    contagem de cada tile, ordenado por (depth, x, y, z).
 * 5. Determinismo: mesmas estrelas em QUALQUER ordem produzem exatamente o mesmo indice.
 * 6. Toda estrela aparece em exatamente um tile folha.
 *
 * Os dados sao construidos na mao, sem PRNG: cada estrela tem `devId == indice` e o
 * `metricMass` e escolhido para exercitar a amostra. Assertar valores literais aqui (e
 * nao apenas propriedades invariantes) e o que pega regressao de ordenacao.
 */
import { describe, expect, it } from 'vitest';
import {
  decodeTileIndex,
  TILE_INDEX_HEADER_BYTES,
  TILE_INDEX_BYTES_PER_ENTRY,
} from '@gu/schema';
import {
  buildOctree,
  encodeOctreeIndex,
  OctreeError,
  octreeToIndexEntries,
  type OctreeNode,
  type OctreeStarInput,
} from './octree.js';

const BOUNDS = { min: [-1, -1, -1], max: [1, 1, 1] } as const;

/** Estrela com devId == indice e massa fornecida, na posicao dada. */
function star(
  index: number,
  position: readonly [number, number, number],
  metricMass: number,
): OctreeStarInput {
  return { devId: index, position: [position[0], position[1], position[2]], metricMass };
}

/** 30 estrelas num canto do universo: forcam subdivisao com capacidade 8. */
function cornerCluster(): OctreeStarInput[] {
  const stars: OctreeStarInput[] = [];
  for (let i = 0; i < 30; i++) {
    // Todas em [-0.95, -0.85]^3 — o canto de octante 0.
    const t = 0.05 * (i % 5);
    stars.push(star(i, [-0.95 + t, -0.95 + t, -0.95 + t], i + 1));
  }
  return stars;
}

/** Todas as folhas da arvore, em ordem BFS. */
function leavesOf(root: OctreeNode): OctreeNode[] {
  const out: OctreeNode[] = [];
  const stack = [root];
  while (stack.length > 0) {
    const node = stack.pop()!;
    if (node.children.length === 0) {
      out.push(node);
    } else {
      stack.push(...node.children);
    }
  }
  return out;
}

/** Todos os nos internos (com filhos), em ordem BFS. */
function internalOf(root: OctreeNode): OctreeNode[] {
  const out: OctreeNode[] = [];
  const stack = [root];
  while (stack.length > 0) {
    const node = stack.pop()!;
    if (node.children.length > 0) {
      out.push(node);
      stack.push(...node.children);
    }
  }
  return out;
}

/**
 * Todas as estrelas da regiao de um no interno, SEM duplicatas: as folhas do subno
 * particionam a regiao, entao basta coletar os `tileStars` das folhas descendentes
 * (amostras de nos internos descendentes sao subconjuntos e NAO devem entrar de novo).
 */
function regionStars(root: OctreeNode, stars: readonly OctreeStarInput[]): OctreeStarInput[] {
  const out: OctreeStarInput[] = [];
  const stack = [root];
  while (stack.length > 0) {
    const node = stack.pop()!;
    if (node.children.length === 0) {
      for (const idx of node.tileStars) out.push(stars[idx]!);
    } else {
      stack.push(...node.children);
    }
  }
  return out;
}

/** Compara vetores com tolerancia (bbox do indice e f32, a da entrada e f64). */
function expectVecClose(actual: readonly number[], expected: readonly number[], eps = 1e-6): void {
  expect(actual).toHaveLength(expected.length);
  for (let axis = 0; axis < expected.length; axis++) {
    expect(Math.abs(actual[axis]! - expected[axis]!)).toBeLessThan(eps);
  }
}

describe('buildOctree', () => {
  it('nenhum tile excede a capacidade (folhas e amostras internas)', () => {
    const result = buildOctree(cornerCluster(), { tileCapacity: 8, bounds: BOUNDS });

    for (const node of result.nodes) {
      expect(node.tileStars.length).toBeLessThanOrEqual(8);
    }
    // 30 estrelas > 8: a raiz precisa ser interna (amostra de 8), nao folha.
    expect(result.root.children.length).toBeGreaterThan(0);
    // A arvore inteira foi visitada (nao so a raiz).
    expect(result.nodes.length).toBeGreaterThan(2);
  });

  it('nenhum tile excede o tile_capacity default (8192)', () => {
    const stars: OctreeStarInput[] = [];
    for (let i = 0; i < 20_000; i++) {
      stars.push(star(i, [0.5 - (i % 100) * 0.009, 0.5 - (i % 90) * 0.01, 0.5], 1));
    }
    const result = buildOctree(stars, { bounds: BOUNDS });
    for (const node of result.nodes) {
      expect(node.tileStars.length).toBeLessThanOrEqual(8192);
    }
  });

  it('toda estrela aparece em exatamente um tile folha', () => {
    const stars = cornerCluster();
    const result = buildOctree(stars, { tileCapacity: 8, bounds: BOUNDS });

    const leaves = leavesOf(result.root);
    const seen = new Set<number>();
    let total = 0;
    for (const leaf of leaves) {
      total += leaf.tileStars.length;
      for (const idx of leaf.tileStars) {
        expect(seen.has(idx)).toBe(false);
        seen.add(idx);
      }
    }
    expect(total).toBe(stars.length);
    expect(seen.size).toBe(stars.length);
    // Nenhum devId de fora da entrada.
    for (const idx of seen) {
      expect(idx).toBeGreaterThanOrEqual(0);
      expect(idx).toBeLessThan(stars.length);
    }
  });

  it('tile interno carrega amostra representativa: topo de metricMass, desempate por devId', () => {
    const stars = cornerCluster(); // massa = indice + 1, entao topo = maiores indices.
    const result = buildOctree(stars, { tileCapacity: 8, bounds: BOUNDS });

    const internal = internalOf(result.root);
    expect(internal.length).toBeGreaterThan(0);

    for (const node of internal) {
      const region = regionStars(node, stars);
      const expected = region
        .slice()
        .sort((a, b) => (b.metricMass - a.metricMass) || (a.devId - b.devId))
        .slice(0, 8)
        .map((s) => s.devId);

      expect(Array.from(node.tileStars).map((idx) => stars[idx]!.devId)).toEqual(expected);
    }
  });

  it('amostra do no interno nunca fica vazia', () => {
    const result = buildOctree(cornerCluster(), { tileCapacity: 8, bounds: BOUNDS });
    for (const node of internalOf(result.root)) {
      expect(node.tileStars.length).toBe(8);
    }
  });

  it('respeita a profundidade maxima configuravel', () => {
    // 8 estrelas em dois grupos de x (x < 0 e x >= 0) com y=z=-0.9, e dentro de cada
    // grupo duas posicoes cruzando a metade do nivel 1 (-0.5 e 0.5): com capacidade 2, a
    // raiz divide em 2 e cada grupo de 4 divide de novo — maxDepth 2 e exatamente o que a
    // populacao exige, e o maxDepth configuravel nao corta nada.
    const stars = [
      ...[ -0.6, -0.6, -0.4, -0.4 ].map((x, i) => star(i, [x, -0.9, -0.9], 10)),
      ...[ 0.4, 0.4, 0.6, 0.6 ].map((x, i) => star(i + 4, [x, -0.9, -0.9], 10)),
    ];
    const result = buildOctree(stars, { tileCapacity: 2, maxDepth: 2, bounds: BOUNDS });
    expect(result.maxDepth).toBe(2);
    for (const node of result.nodes) {
      expect(node.depth).toBeLessThanOrEqual(2);
    }
    // Nenhuma estrela ficou de fora: 4 folhas de 2 estrelas.
    const leaves = leavesOf(result.root);
    expect(leaves.length).toBe(4);
    for (const leaf of leaves) {
      expect(leaf.tileStars.length).toBe(2);
    }
  });

  it('maxDepth 0 produz so a raiz (folha com todas as estrelas) quando cabem', () => {
    const stars = [star(0, [-0.9, -0.9, -0.9], 1), star(1, [0.9, 0.9, 0.9], 2), star(2, [0, 0, 0], 3)];
    const result = buildOctree(stars, { tileCapacity: 4, maxDepth: 0, bounds: BOUNDS });
    expect(result.nodes.length).toBe(1);
    expect(result.root.children.length).toBe(0);
    expect(result.root.tileStars.length).toBe(3);
  });

  it('maxDepth 0 com populacao acima da capacidade: falha alto (regra #6)', () => {
    expect(() =>
      buildOctree(cornerCluster(), { tileCapacity: 4, maxDepth: 0, bounds: BOUNDS }),
    ).toThrowError(expect.objectContaining({ reason: 'CAPACITY_AT_MAX_DEPTH' }));
  });

  it('estoura a capacidade na profundidade maxima: falha alto com contagens', () => {
    // 30 estrelas num canto com capacidade 4 e maxDepth 1: o canto continua com 30.
    expect(() =>
      buildOctree(cornerCluster(), { tileCapacity: 4, maxDepth: 1, bounds: BOUNDS }),
    ).toThrowError(
      expect.objectContaining({
        name: 'OctreeError',
        reason: 'CAPACITY_AT_MAX_DEPTH',
      }),
    );
  });

  it('estrela fora dos bounds: falha alto (nada cai fora da arvore em silencio)', () => {
    const stars = [star(0, [1.5, 0, 0], 10)];
    expect(() => buildOctree(stars, { bounds: BOUNDS })).toThrowError(
      expect.objectContaining({
        name: 'OctreeError',
        reason: 'STAR_OUT_OF_BOUNDS',
      }),
    );
  });

  it('posicao NaN ou infinita: falha alto', () => {
    expect(() => buildOctree([star(0, [NaN, 0, 0], 10)], { bounds: BOUNDS })).toThrowError(
      expect.objectContaining({ reason: 'STAR_NOT_FINITE' }),
    );
    expect(() => buildOctree([star(0, [0, Infinity, 0], 10)], { bounds: BOUNDS })).toThrowError(
      expect.objectContaining({ reason: 'STAR_NOT_FINITE' }),
    );
  });

  it('entrada vazia sem bounds: falha alto', () => {
    expect(() => buildOctree([])).toThrowError(expect.objectContaining({ name: 'OctreeError' }));
  });

  it('entrada vazia com bounds: raiz folha vazia (universo sem estrelas)', () => {
    const result = buildOctree([], { bounds: BOUNDS });
    expect(result.nodes.length).toBe(1);
    expect(result.root.tileStars.length).toBe(0);
    expect(result.totalStars).toBe(0);
  });

  it('paths dos filhos seguem a grade: filho de octante i herda os bits de x/y/z', () => {
    // Duas estrelas, uma em cada canto: a raiz tem filhos nos octantes 0 e 7.
    const stars = [
      star(0, [-0.9, -0.9, -0.9], 1),
      star(1, [0.9, 0.9, 0.9], 2),
    ];
    const result = buildOctree(stars, { tileCapacity: 1, bounds: BOUNDS });
    const children = result.root.children;
    expect(children.length).toBe(2);
    const byOctant = new Map(children.map((c) => [`${c.x}/${c.y}/${c.z}`, c]));
    expect(byOctant.has('0/0/0')).toBe(true); // octante 0: canto negativo.
    expect(byOctant.has('1/1/1')).toBe(true); // octante 7: canto positivo.
    for (const child of children) {
      expect(child.depth).toBe(1);
      expect(child.tileStars.length).toBe(1);
    }
  });

  it('sem bounds fornecidos, computa o envelope apertado da entrada', () => {
    const stars = [star(0, [-0.5, 0.25, 2], 1), star(1, [3, -1, 0.5], 2)];
    const result = buildOctree(stars, { tileCapacity: 1 });
    expect(result.bounds.min).toEqual([-0.5, -1, 0.5]);
    expect(result.bounds.max).toEqual([3, 0.25, 2]);
    // Com capacidade 1, a raiz divide: cada estrela vira uma folha (octante diferente).
    expect(result.root.children.length).toBe(2);
    for (const child of result.root.children) {
      expect(child.tileStars.length).toBe(1);
      // A bbox da celula filha e uma metade exata da grade — nunca maior que o pai.
      expect(child.cellMin[0]).toBeGreaterThanOrEqual(result.root.cellMin[0]);
      expect(child.cellMax[0]).toBeLessThanOrEqual(result.root.cellMax[0]);
    }
  });

  it('regiao do no interno contem todas as estrelas dos filhos (bbox honesta)', () => {
    const stars = cornerCluster();
    const result = buildOctree(stars, { tileCapacity: 8, bounds: BOUNDS });

    for (const node of internalOf(result.root)) {
      // Bbox da regiao cobre todas as estrelas do no e dos descendentes.
      const stack = [node];
      while (stack.length > 0) {
        const current = stack.pop()!;
        for (const idx of current.tileStars) {
          const p = stars[idx]!.position;
          expect(p[0]).toBeGreaterThanOrEqual(node.regionMin[0]);
          expect(p[0]).toBeLessThanOrEqual(node.regionMax[0]);
          expect(p[1]).toBeGreaterThanOrEqual(node.regionMin[1]);
          expect(p[1]).toBeLessThanOrEqual(node.regionMax[1]);
          expect(p[2]).toBeGreaterThanOrEqual(node.regionMin[2]);
          expect(p[2]).toBeLessThanOrEqual(node.regionMax[2]);
        }
        stack.push(...current.children);
      }
    }
  });
});

describe('octreeToIndexEntries + encodeOctreeIndex', () => {
  it('gera entradas ordenadas por (depth, x, y, z), com bbox e contagem de cada tile', () => {
    const stars = cornerCluster();
    const result = buildOctree(stars, { tileCapacity: 8, bounds: BOUNDS });
    const entries = octreeToIndexEntries(result);

    expect(entries.length).toBe(result.nodes.length);
    for (let i = 1; i < entries.length; i++) {
      const prev = entries[i - 1]!;
      const curr = entries[i]!;
      const key = (e: typeof prev) => [e.depth, e.x, e.y, e.z] as const;
      const pk = key(prev);
      const ck = key(curr);
      expect(
        ck[0] > pk[0] ||
          (ck[0] === pk[0] && (ck[1] > pk[1] || (ck[1] === pk[1] && (ck[2] > pk[2] || (ck[2] === pk[2] && ck[3] > pk[3]))))),
      ).toBe(true);
    }

    // A raiz e a primeira entrada, com starCount da amostra (8) e bbox da regiao.
    const rootEntry = entries[0]!;
    expect(rootEntry.depth).toBe(0);
    expect(rootEntry.x).toBe(0);
    expect(rootEntry.y).toBe(0);
    expect(rootEntry.z).toBe(0);
    expect(rootEntry.starCount).toBe(8);

    // starCount de cada entrada bate com o tile que ela representa.
    const byPath = new Map(result.nodes.map((n) => [`${n.depth}/${n.x}/${n.y}/${n.z}`, n]));
    for (const entry of entries) {
      const node = byPath.get(`${entry.depth}/${entry.x}/${entry.y}/${entry.z}`)!;
      expect(entry.starCount).toBe(node.tileStars.length);
      expect(entry.bboxMin).toEqual(node.regionMin);
      expect(entry.bboxMax).toEqual(node.regionMax);
    }
  });

  it('encode/decode do tile_index.bin: header e entradas fecham o round-trip', () => {
    const stars = cornerCluster();
    const result = buildOctree(stars, { tileCapacity: 8, bounds: BOUNDS });
    const buffer = encodeOctreeIndex(result);

    const decoded = decodeTileIndex(buffer);
    expect(decoded.maxDepth).toBe(result.maxDepth);
    expect(Array.from(decoded.boundsMin)).toEqual(result.bounds.min);
    expect(Array.from(decoded.boundsMax)).toEqual(result.bounds.max);
    expect(decoded.entryCount).toBe(result.nodes.length);

    const entries = octreeToIndexEntries(result);
    for (let i = 0; i < entries.length; i++) {
      expect(decoded.depth[i]).toBe(entries[i]!.depth);
      expect(decoded.x[i]).toBe(entries[i]!.x);
      expect(decoded.y[i]).toBe(entries[i]!.y);
      expect(decoded.z[i]).toBe(entries[i]!.z);
      expect(decoded.starCount[i]).toBe(entries[i]!.starCount);
      // Bbox passa por f32 no codec: comparacao com tolerancia, nao igualdade exata.
      expectVecClose(Array.from(decoded.bboxMin.subarray(i * 3, i * 3 + 3)), entries[i]!.bboxMin);
      expectVecClose(Array.from(decoded.bboxMax.subarray(i * 3, i * 3 + 3)), entries[i]!.bboxMax);
    }
  });

  it('byteLength segue 40 + 44E', () => {
    const result = buildOctree(cornerCluster(), { tileCapacity: 8, bounds: BOUNDS });
    const buffer = encodeOctreeIndex(result);
    expect(buffer.byteLength).toBe(
      TILE_INDEX_HEADER_BYTES + result.nodes.length * TILE_INDEX_BYTES_PER_ENTRY,
    );
  });

  it('determinismo: mesmas estrelas em qualquer ordem produzem o mesmo indice byte a byte', () => {
    const base = cornerCluster();
    const resultA = buildOctree(base, { tileCapacity: 8, bounds: BOUNDS });
    const bufferA = encodeOctreeIndex(resultA);

    // Reverso + rotacionado: a mesma populacao, em outra ordem de linhas.
    const shuffled = [...base].reverse();
    const rotated = [...base.slice(15), ...base.slice(0, 15)];
    const resultB = buildOctree(shuffled, { tileCapacity: 8, bounds: BOUNDS });
    const resultC = buildOctree(rotated, { tileCapacity: 8, bounds: BOUNDS });

    expect(encodeOctreeIndex(resultB)).toEqual(bufferA);
    expect(encodeOctreeIndex(resultC)).toEqual(bufferA);

    // A arvore em si: mesmo conjunto de paths e os MESMOS devIds por tile (os indices de
    // entrada variam com a ordem das linhas, os devIds nao — e o devId que o writer de
    // GU-604 encoda no tile).
    const paths = (r: typeof resultA, input: readonly OctreeStarInput[]) =>
      r.nodes
        .map(
          (n) =>
            `${n.depth}/${n.x}/${n.y}/${n.z}:${Array.from(n.tileStars)
              .map((idx) => input[idx]!.devId)
              .join(',')}`,
        )
        .join('|');
    expect(paths(resultB, shuffled)).toBe(paths(resultA, base));
    expect(paths(resultC, rotated)).toBe(paths(resultA, base));
  });

  it('determinismo com massas iguais: desempate por devId', () => {
    // Todas com a MESMA massa: a amostra tem que ser os devIds menores.
    const stars = cornerCluster().map((s) => ({ ...s, metricMass: 5 }));
    const result = buildOctree(stars, { tileCapacity: 8, bounds: BOUNDS });
    const internal = internalOf(result.root)[0]!;
    expect(Array.from(internal.tileStars)).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
  });

  it('OctreeError e uma instancia de Error com reason', () => {
    try {
      buildOctree([star(0, [2, 0, 0], 1)], { bounds: BOUNDS });
      expect.unreachable('deveria lancar');
    } catch (error) {
      expect(error).toBeInstanceOf(Error);
      expect(error).toBeInstanceOf(OctreeError);
      expect((error as OctreeError).reason).toBe('STAR_OUT_OF_BOUNDS');
    }
  });
});