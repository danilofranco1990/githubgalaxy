// Quadtree Barnes-Hut para a repulsao mutua — GU-502 (L5-02).
//
// Repulsao mutua do SDD Secao 5 ("Afastamento de vizinhos, k2 / distancia²")
// sobre o conjunto de estrelas de uma galaxia, em O(n log n) via quadtree com
// aproximacao de Barnes-Hut. E o modulo que o GU-503 (forcas) consume.
//
// DECISOES CENTRAIS (brief GU-502; evidencia em GU-502/summary.md):
//
//  1. NUNCA PAR A PAR (aceite #2, risco R-07): repulsao par a par a 30M
//     estrelas sao 4.5e14 operacoes por iteracao — nao termina. O unico
//     par-a-par do projeto vive DENTRO dos testes de corretude (referencia),
//     nunca neste modulo. A aproximacao e o algoritmo, com theta configuravel
//     (aceite #1, default 0.5): uma celula interna a distancia d com lado s
//     contribui como massa concentrada no centroide quando s/d < theta.
//     theta = 0 nunca aproxima -> resultado EXATO (aceite #4).
//
//  2. SEM OBJETO POR ESTRELA (aceite #5): posicoes e massas entram como
//     Float32Array; a arvore mora em arrays tipados (SoA) — um indice de no,
//     nao um ponteiro; o par (x, y) de cada estrela e lido do buffer de
//     entrada, nunca embrulhado em objeto. A ordem das estrelas vive num
//     Int32Array (indices), reordenado por particao in-place em QUATRO
//     quadrantes a cada nivel (sem alocar por estrela). Acumuladores de
//     centroide em Float64Array (soma de n massas em float32 perderia
//     precisao silenciosamente em 30M).
//
//  3. MODELO DE FORCA: F_ij = k * m_i * m_j / d² na direcao de afastamento.
//     A constante k (o "k2" do SDD) e parametro com default 1 — o GU-503
//     calibra as constantes do sistema; este modulo nao fabrica escala.
//     Massa zero e INERTE (contribui zero em quem sofre e recebe zero) — o
//     GU-503 decide o que passar como massa.
//
//  4. REGULARIZACAO DE DISTANCIA ZERO: duas estrelas no MESMO ponto dao
//     d = 0 -> forca infinita. Piso de distancia configuravel (minDist) com
//     default relativo: MIN_DIST_FRAC * rootSide (1e-6 — robusto a qualquer
//     escala de coordenadas; o default ABSOLUTO fixo quebraria num universo
//     cujos raios galacticos mudam de ordem). No caso degenerado em que dx =
//     dy = 0 (mesma posicao), a forca e ZERO (nao ha direcao de afastamento)
//     e FINITA — sem NaN/Infinity, testado.
//
//  5. BUCKETS (leaf capacity): cada folha guarda ate bucketSize estrelas
//     (default 64) — limita a profundidade (e a memoria) da arvore. Dentro da
//     folha o calculo e par a par entre os membros do bucket (bounded: <= 64,
//     constante pequena). bucketSize = 1 da a arvore classica. A corretude NAO
//     depende do bucket: o teste prova theta=0 x par-a-par e a consistencia
//     entre bucketSize 1 e 64. A folha LONGE o suficiente (s/d < theta) tambem
//     vira massa pontual — medido no bench: sem isso a repulsao desce na
//     vizinhanca de ~47 folhas (~3000 pares por estrela) em vez de ~12; com o
//     MAC na folha, 1M estrelas cai de ~107s para < 60s (aceite #3).
//
//  6. LIMITE DE PROFUNDIDADE: profundidade maxima 40 (celula ~1e-12 do
//     rootSide) — guarda contra divisao infinita com estrelas coincidentes:
//     no nivel maximo a folha aceita qualquer quantidade (regra 6: nunca
//     silencioso — o caso e documentado aqui e coberto por teste com
//     estrelas identicas).
//
//  7. DETERMINISMO: construcao por particao na ordem de entrada, filhos
//     visitados em ordem fixa, stack LIFO explicita — mesmas entradas,
//     mesmas forcas bit a bit (testado). Sem sorteios, sem dependencia de
//     ordem de hash.
//
//  8. VALIDACAO NA FRONTEIRA: posicoes/massas com NaN/Infinity ou lengths
//     inconsistentes LANÇAM (fronteira de dominio, mesma postura dos
//     classificadores) — lixo de entrada nao vira lixo de saida em silencio.
//     n = 0 devolve Float32Array vazio; n = 1 devolve forca zero.
//
//  Concorrencia: puro e stateless (nenhum estado global) — seguro para o
//  GU-504 (worker_threads, um quadtree por worker).

export interface BarnesHutOptions {
  /** Limiar de aproximacao: celula com s/d < theta vira massa pontual (default 0.5). theta=0 => exato. */
  readonly theta?: number;
  /** Constante da repulsao (o "k2" do SDD Secao 5); o GU-503 calibra (default 1). */
  readonly k?: number;
  /** Piso de distancia (regularizacao de estrelas coincidentes). Default: MIN_DIST_FRAC * rootSide. */
  readonly minDist?: number;
  /** Capacidade de cada folha (default 64). bucketSize=1 => quadtree classica. */
  readonly bucketSize?: number;
}

/** Limiar default de Barnes-Hut (aceite #1). */
export const BARNES_HUT_DEFAULT_THETA = 0.5;
/** Constante default da repulsao (decisao 3). */
export const BARNES_HUT_DEFAULT_K = 1;
/** Capacidade default de folha (decisao 5). */
export const BARNES_HUT_DEFAULT_BUCKET_SIZE = 64;
/** Piso de distancia default, relativo ao lado da raiz (decisao 4). */
export const BARNES_HUT_MIN_DIST_FRAC = 1e-6;
/** Profundidade maxima da arvore (decisao 6). */
export const BARNES_HUT_MAX_DEPTH = 40;

/**
 * Piso de distancia default: MIN_DIST_FRAC * lado da raiz (decisao 4).
 * Exportada para que o par-a-par de REFERENCIA dos testes use o MESMO piso
 * que a producao — sem isso o teste de corretude compararia modelos
 * diferentes e aprovaria divergencia.
 */
export function defaultMinDist(positions: Float32Array): number {
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  for (let i = 0; i < positions.length; i += 2) {
    const x = positions[i]!;
    const y = positions[i + 1]!;
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
  }
  const side = Math.max(maxX - minX, maxY - minY);
  return (side > 0 ? side : 1) * BARNES_HUT_MIN_DIST_FRAC;
}

/** Buffers SoA da arvore (GU-504: podem ser views sobre um SharedArrayBuffer). */
export interface BarnesHutTreeBuffers {
  nodeMass: Float64Array;
  nodeSx: Float64Array; // soma de m*x (centroide: sx/mass)
  nodeSy: Float64Array;
  nodeCountArr: Int32Array;
  nodeStart: Int32Array;
  nodeDepth: Uint8Array;
  nodeChildBase: Int32Array;
  child: Int32Array;
  /** Ordem das estrelas apos a particao por quadrante — parte da arvore (a travesia le desta ordem). */
  order: Int32Array;
}

/** Arvore construida — o que a travesia le (somente leitura, concorrente). */
export interface BarnesHutTree {
  n: number;
  root: number;
  rootSide: number;
  minDist2: number;
  theta: number;
  k: number;
  nodeCount: number;
  /** Posicoes/massas usadas na construcao — a travesia le as MESMAS referencias (shared ou plain). */
  positions: Float32Array;
  masses: Float32Array;
  buffers: BarnesHutTreeBuffers;
}

/**
 * Capacidade MAXIMA de nos da arvore para um dado n (GU-504 — buffers
 * compartilhados tem tamanho fixo). Limite estrutural: cada no folha contem
 * >= 1 estrela (folhas <= ceil(n/bucketSize) com a folha de profundidade
 * maxima absorvendo o excesso) e cada no interno de grau >= 2 contribui
 * com <= folhas - 1 nos; cadeias de nos de grau 1 (estrelas concentradas
 * num quadrante) tem comprimento <= BARNES_HUT_MAX_DEPTH por folha.
 * Cota: nos <= (MAX_DEPTH + 4) * folhas + 16. O construtor com buffers
 * compartilhados LANÇA se o limite estourar (regra 6 — nunca silencioso);
 * a margem sobre galaxias reais (folhas ~ n/bucketSize) e de 10-40x.
 */
export function maxSharedNodes(n: number, bucketSize: number): number {
  return (BARNES_HUT_MAX_DEPTH + 4) * Math.ceil(n / Math.max(1, bucketSize)) + 16;
}

/**
 * Constroi a quadtree Barnes-Hut (decisoes 1-7) e devolve a arvore pronta
 * para a travesia. Com `buffers` (GU-504): os arrays sao fornecidos pelo
 * chamador (tipicamente views sobre um SharedArrayBuffer) e o build NAO
 * cresce — estourar a capacidade LANÇA com as contagens (nunca em silencio).
 * Sem `buffers`: aloca com crescimento por dobragem (comportamento do GU-502).
 * Pura e deterministica: mesmas posicoes/massas => mesmos bytes.
 */
export function buildBarnesHutTree(
  positions: Float32Array,
  masses: Float32Array,
  options: BarnesHutOptions = {},
  buffers?: BarnesHutTreeBuffers,
): BarnesHutTree {
  const n = masses.length;
  if (positions.length !== n * 2) {
    throw new Error(
      `barnes-hut: positions (${positions.length}) != 2 * masses (${n * 2})`,
    );
  }
  for (let i = 0; i < positions.length; i++) {
    if (!Number.isFinite(positions[i])) {
      throw new Error(`barnes-hut: posicao nao-finita no indice ${i}`);
    }
  }
  for (let i = 0; i < n; i++) {
    if (!Number.isFinite(masses[i]!) || masses[i]! < 0) {
      throw new Error(`barnes-hut: massa invalida no indice ${i}: ${masses[i]!}`);
    }
  }
  if (n === 0) {
    throw new Error('barnes-hut: build de arvore com n = 0 (vazio e caso do chamador)');
  }

  const theta = options.theta ?? BARNES_HUT_DEFAULT_THETA;
  const k = options.k ?? BARNES_HUT_DEFAULT_K;
  const bucketSize = Math.max(1, Math.floor(options.bucketSize ?? BARNES_HUT_DEFAULT_BUCKET_SIZE));
  const minDist = options.minDist ?? defaultMinDist(positions);
  const minDist2 = minDist * minDist;

  // ---- bounds da raiz (decisao 4/6) ----------------------------------------
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  for (let i = 0; i < positions.length; i += 2) {
    const x = positions[i]!;
    const y = positions[i + 1]!;
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
  }
  const side = Math.max(maxX - minX, maxY - minY);
  const rootSide = side > 0 ? side : 1;
  const rootX = (minX + maxX) / 2 - rootSide / 2;
  const rootY = (minY + maxY) / 2 - rootSide / 2;

  // ---- ordem das estrelas: particao in-place por quadrante (decisao 2) -----
  // A ORDEM pertence a arvore (a travesia le dela); o `temp` da particao e
  // rascunho local do build (unico escritor, GU-504) — nunca compartilhado.
  const order = buffers?.order ?? new Int32Array(n);
  for (let i = 0; i < n; i++) order[i] = i;
  const temp = new Int32Array(n);

  // ---- arvore SoA -----------------------------------------------------------
  const shared = buffers !== undefined;
  let cap = shared
    ? buffers.nodeMass.length
    : Math.max(64, Math.ceil(n / bucketSize) * 4 + 16);
  let nodeCount = 0;
  let nodeMass: Float64Array = buffers?.nodeMass ?? new Float64Array(cap);
  let nodeSx: Float64Array = buffers?.nodeSx ?? new Float64Array(cap);
  let nodeSy: Float64Array = buffers?.nodeSy ?? new Float64Array(cap);
  let nodeCountArr: Int32Array = buffers?.nodeCountArr ?? new Int32Array(cap);
  let nodeStart: Int32Array = buffers?.nodeStart ?? new Int32Array(cap);
  let nodeDepth: Uint8Array = buffers?.nodeDepth ?? new Uint8Array(cap);
  let nodeChildBase: Int32Array = buffers?.nodeChildBase ?? new Int32Array(cap);
  let child: Int32Array = buffers?.child ?? new Int32Array(cap * 4);

  function ensure(extra: number): void {
    if (nodeCount + extra < cap) return;
    if (shared) {
      // Capacidade fixa dos buffers compartilhados (GU-504): a cota de
      // maxSharedNodes tem margem de 10-40x sobre galaxias reais; estourar
      // e uma distribuicao patologica e ABORTA em vez de cortar em silencio.
      throw new Error(
        `barnes-hut: arvore excedeu a capacidade compartilhada (${cap} nos, n=${n}, ` +
          `bucketSize=${bucketSize}) — aumente o bucketSize ou reporte como bug`,
      );
    }
    let next = cap * 2;
    while (nodeCount + extra >= next) next *= 2;
    nodeMass = grow(nodeMass, next);
    nodeSx = grow(nodeSx, next);
    nodeSy = grow(nodeSy, next);
    nodeCountArr = growInt(nodeCountArr, next);
    nodeStart = growInt(nodeStart, next);
    nodeDepth = growU8(nodeDepth, next);
    nodeChildBase = growInt(nodeChildBase, next);
    const childNext = child.length * 2;
    const nc = new Int32Array(childNext);
    nc.set(child);
    child = nc;
    cap = next;
  }

  function build(
    start: number,
    len: number,
    depth: number,
    cellX: number,
    cellY: number,
    cellSide: number,
  ): number {
    if (len <= bucketSize || depth >= BARNES_HUT_MAX_DEPTH) {
      ensure(1);
      const node = nodeCount++;
      let m = 0;
      let sx = 0;
      let sy = 0;
      for (let i = start; i < start + len; i++) {
        const s = order[i]!;
        const mi = masses[s]!;
        m += mi;
        sx += mi * positions[2 * s]!;
        sy += mi * positions[2 * s + 1]!;
      }
      nodeMass[node] = m;
      nodeSx[node] = sx;
      nodeSy[node] = sy;
      nodeCountArr[node] = len;
      nodeStart[node] = start;
      nodeDepth[node] = depth;
      nodeChildBase[node] = -1;
      return node;
    }

    const midX = cellX + cellSide / 2;
    const midY = cellY + cellSide / 2;
    let c0 = 0;
    let c1 = 0;
    let c2 = 0;
    let c3 = 0;
    for (let i = start; i < start + len; i++) {
      const s = order[i]!;
      const x = positions[2 * s]!;
      const y = positions[2 * s + 1]!;
      const q = (x < midX ? 0 : 1) | (y < midY ? 0 : 2);
      if (q === 0) c0++;
      else if (q === 1) c1++;
      else if (q === 2) c2++;
      else c3++;
    }

    ensure(1);
    const node = nodeCount++;
    const base = node;
    nodeChildBase[node] = base;
    nodeCountArr[node] = len;
    nodeDepth[node] = depth;
    for (let c = 0; c < 4; c++) child[base * 4 + c] = -1;

    const o0 = start;
    const o1 = start + c0;
    const o2 = start + c0 + c1;
    const o3 = start + c0 + c1 + c2;
    let p0 = o0;
    let p1 = o1;
    let p2 = o2;
    let p3 = o3;
    for (let i = start; i < start + len; i++) {
      const s = order[i]!;
      const x = positions[2 * s]!;
      const y = positions[2 * s + 1]!;
      const q = (x < midX ? 0 : 1) | (y < midY ? 0 : 2);
      if (q === 0) temp[p0++] = s;
      else if (q === 1) temp[p1++] = s;
      else if (q === 2) temp[p2++] = s;
      else temp[p3++] = s;
    }
    for (let i = start; i < start + len; i++) order[i] = temp[i]!;

    const half = cellSide / 2;
    let m = 0;
    let sx = 0;
    let sy = 0;
    if (c0 > 0) {
      const childNode = build(o0, c0, depth + 1, cellX, cellY, half);
      child[base * 4 + 0] = childNode;
      m += nodeMass[childNode]!;
      sx += nodeSx[childNode]!;
      sy += nodeSy[childNode]!;
    }
    if (c1 > 0) {
      const childNode = build(o1, c1, depth + 1, midX, cellY, half);
      child[base * 4 + 1] = childNode;
      m += nodeMass[childNode]!;
      sx += nodeSx[childNode]!;
      sy += nodeSy[childNode]!;
    }
    if (c2 > 0) {
      const childNode = build(o2, c2, depth + 1, cellX, midY, half);
      child[base * 4 + 2] = childNode;
      m += nodeMass[childNode]!;
      sx += nodeSx[childNode]!;
      sy += nodeSy[childNode]!;
    }
    if (c3 > 0) {
      const childNode = build(o3, c3, depth + 1, midX, midY, half);
      child[base * 4 + 3] = childNode;
      m += nodeMass[childNode]!;
      sx += nodeSx[childNode]!;
      sy += nodeSy[childNode]!;
    }
    nodeMass[node] = m;
    nodeSx[node] = sx;
    nodeSy[node] = sy;
    return node;
  }

  const root = build(0, n, 0, rootX, rootY, rootSide);

  return {
    n,
    root,
    rootSide,
    minDist2,
    theta,
    k,
    nodeCount,
    positions,
    masses,
    buffers: {
      nodeMass,
      nodeSx,
      nodeSy,
      nodeCountArr,
      nodeStart,
      nodeDepth,
      nodeChildBase,
      child,
      order,
    },
  };
}

/**
 * Travesia da arvore por estrela (decisao 7) — SOMENTE leitura da arvore e
 * das posicoes/massas (GU-504: varios workers travessam a MESMA arvore
 * compartilhada em paralelo; o unico escritor e o construtor, que termina
 * antes da travesia). Escreve a forca das estrelas de `range` (indices
 * contiguos) nos slots [2i, 2i+1] de `out` — SOBRESCREVE os slots do range
 * (sem acumular), mesmo contrato da antiga saida de computeRepulsion.
 * Deterministico: a forca de cada estrela depende so da arvore (identica)
 * e das posicoes/massas — bit a bit identico ao serial para QUALQUER
 * particao de range (a estrela e processada por exatamente um worker).
 */
export function computeRepulsionFromTree(
  tree: BarnesHutTree,
  range: { start: number; end: number },
  out: Float32Array,
): void {
  const { n, root, rootSide, minDist2, theta, k, positions: positionsRef, masses: massesRef, buffers: b } = tree;
  const { nodeMass, nodeSx, nodeSy, nodeCountArr, nodeStart, nodeDepth, nodeChildBase, child, order } = b;
  if (range.start < 0 || range.end > n || range.start >= range.end) {
    throw new Error(
      `barnes-hut: range invalido [${range.start}, ${range.end}) para n=${n}`,
    );
  }
  if (out.length !== n * 2) {
    throw new Error(`barnes-hut: out (${out.length}) != 2 * n (${n * 2})`);
  }
  const stack = new Int32Array(512);
  for (let i = range.start; i < range.end; i++) {
    const xi = positionsRef[i * 2]!;
    const yi = positionsRef[i * 2 + 1]!;
    const mi = massesRef[i]!;
    if (mi === 0) continue; // massa zero e inerte (decisao 3)
    let fx = 0;
    let fy = 0;
    let top = 0;
    stack[top++] = root;
    while (top > 0) {
      const node = stack[--top]!;
      if (node < 0) continue;
      if (nodeChildBase[node] === -1) {
        // folha: o MAC vale TAMBEM aqui (decisao 9) — a folha longe o
        // suficiente vira massa pontual no centroide; senao, par a par entre
        // os membros do bucket (bounded por bucketSize). theta=0 nunca
        // aproxima: `cellSide / d < 0` e sempre falso -> par a par exato.
        const M = nodeMass[node]!;
        if (M > 0) {
          const cx = nodeSx[node]! / M;
          const cy = nodeSy[node]! / M;
          const dx = xi - cx;
          const dy = yi - cy;
          let d2 = dx * dx + dy * dy;
          if (d2 < minDist2) d2 = minDist2;
          const d = Math.sqrt(d2);
          const cellSide = rootSide * 2 ** -nodeDepth[node]!;
          if (cellSide / d < theta) {
            const f = (k * mi * M) / d2;
            fx += (f * dx) / d;
            fy += (f * dy) / d;
            continue;
          }
        }
        // folha proxima (inclui a propria): par a par entre os membros
        const end = nodeStart[node]! + nodeCountArr[node]!;
        for (let idx = nodeStart[node]!; idx < end; idx++) {
          const j = order[idx]!;
          if (j === i) continue;
          const xj = positionsRef[j * 2]!;
          const yj = positionsRef[j * 2 + 1]!;
          const dx = xi - xj;
          const dy = yi - yj;
          let d2 = dx * dx + dy * dy;
          if (d2 < minDist2) d2 = minDist2;
          const d = Math.sqrt(d2);
          const f = (k * mi * massesRef[j]!) / d2;
          fx += (f * dx) / d;
          fy += (f * dy) / d;
        }
      } else {
        const M = nodeMass[node]!;
        if (M <= 0) continue; // nada a espalhar
        const cx = nodeSx[node]! / M;
        const cy = nodeSy[node]! / M;
        const dx = xi - cx;
        const dy = yi - cy;
        let d2 = dx * dx + dy * dy;
        if (d2 < minDist2) d2 = minDist2;
        const d = Math.sqrt(d2);
        const cellSide = rootSide * 2 ** -nodeDepth[node]!;
        if (cellSide / d < theta) {
          const f = (k * mi * M) / d2;
          fx += (f * dx) / d;
          fy += (f * dy) / d;
        } else {
          const base = nodeChildBase[node]!;
          const b4 = base * 4;
          stack[top++] = child[b4 + 3]!;
          stack[top++] = child[b4 + 2]!;
          stack[top++] = child[b4 + 1]!;
          stack[top++] = child[b4]!;
        }
      }
    }
    out[i * 2] = fx;
    out[i * 2 + 1] = fy;
  }
}

/**
 * Repulsao mutua via quadtree Barnes-Hut (GU-502) — construir + travesia
 * completa. O resultado e bit a bit identico ao serial do GU-502; a
 * travesia por range e a forma paralela do GU-504.
 *
 * @param positions Float32Array interleaved [x0, y0, x1, y1, ...] (aceite #5).
 * @param masses    Float32Array com a massa de cada estrela (length n).
 * @returns         Float32Array [fx0, fy0, ...] — forca resultante por estrela.
 */
export function computeRepulsion(
  positions: Float32Array,
  masses: Float32Array,
  options: BarnesHutOptions = {},
): Float32Array {
  const n = masses.length;
  if (n === 0) return new Float32Array(0);
  if (n === 1) return new Float32Array(2);
  const tree = buildBarnesHutTree(positions, masses, options);
  const forces = new Float32Array(n * 2);
  computeRepulsionFromTree(tree, { start: 0, end: n }, forces);
  return forces;
}

function grow(src: Float64Array, size: number): Float64Array {
  const next = new Float64Array(size);
  next.set(src);
  return next;
}

function growInt(src: Int32Array, size: number): Int32Array {
  const next = new Int32Array(size);
  next.set(src);
  return next;
}

function growU8(src: Uint8Array, size: number): Uint8Array {
  const next = new Uint8Array(size);
  next.set(src);
  return next;
}
