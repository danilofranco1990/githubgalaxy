# GU-601 — Construtor de octree com capacidade por tile

**Data:** 2026-08-16 · **Agent:** data-engineer · **Status:** DONE

## O que foi feito

`packages/pipeline/src/tile/octree.ts` (L6-01) — o construtor de octree que
subdivide o espaco recursivamente ate que nenhum tile exceda `tile_capacity`
(default **8192**, ADR-20260728-tiles-binarios-octree). Cobre os 6 criterios de
aceite:

1. **Capacidade** (aceite #1): folhas e amostras internas nunca passam de
   `tileCapacity`; tiles de niveis superiores carregam a **amostra
   representativa** (topo de `metricMass`, desempate por `devId`) e nunca ficam
   vazios (aceite #2) — e o que faz o zoom "Universo" mostrar estrelas em vez
   de vazio.
2. **Profundidade maxima** (aceite #3): `maxDepth` configuravel (default 9).
   Regiao que estoura a capacidade na profundidade maxima lanca
   `OctreeCapacityError` com contagens na mensagem — corte silencioso e
   proibido (regra inviolavel #6).
3. **`tile_index.bin`** (aceite #4): `octreeToIndexEntries` + `encodeOctreeIndex`
   emitem o indice binario com path, bbox (da regiao, envelope apertado) e
   contagem de cada tile, ordenado por (depth, x, y, z) — o contrato de ordem
   que o cliente (GU-803) le para o frustum culling sem ordenar nada.
4. **Determinismo** (aceite #5): mesmas estrelas em QUALQUER ordem de linhas
   produzem a mesma arvore, os mesmos `devIds` por tile e o mesmo
   `tile_index.bin` byte a byte — folhas ordenadas por `devId`, amostras por
   (massa desc, devId asc), particao por octante estavel, sem PRNG/hash/Set.
5. **Testes** (aceite #6): nenhum tile excede a capacidade; toda estrela
   aparece em exatamente um tile folha (as folhas particionam a entrada — a
   amostra de um no interno TAMBEM desce para as folhas dos filhos; o tile
   interno e uma vista de longe, nao um destino).

## Contrato novo: `tile_index.bin` em `packages/schema`

O indice e lido pelo motor 3D (GU-803) — contrato entre dois pacotes, mesma
natureza do tile. Seguindo a disciplina do projeto (risco R-05: writer e
reader divergindo produzem lixo silencioso; regra #4: um unico codec), o
formato foi definido em `packages/schema/src/tile-index-codec.ts` com
`encodeTileIndex`/`decodeTileIndex` no MESMO arquivo e offsets compartilhados:

- **Header 40 bytes**: magic `0x54494E44` ("TIND"), schemaVersion u16
  (`TILE_INDEX_SCHEMA_VERSION = 1`), maxDepth u16, entryCount u32, reserved,
  boundsMin/boundsMax f32 x3 (bounds da raiz = os do manifest).
- **Corpo SoA, 44 bytes por entrada**: depth u32[E], x/y/z u32[E],
  starCount u32[E], bboxMin f32[3E], bboxMax f32[3E] — zero-copia total
  (views sobre o buffer original), mesma escolha do `tile-codec.ts`.
- `decodeTileIndex` valida magic, versao e o comprimento EXATO (menor e MAIOR
  rejeitados: um append de bytes nao pode decodificar "na tolerancia").

Decisao de design registrada: `depth` e u32 (nao u8) para manter o alinhamento
de 4 bytes e a contiguidade dos arrays SoA — u8 + padding quebraria a
zero-copia.

## Decisoes de design (por que assim)

- **Bounds da raiz**: opcionais no builder; quando ausentes, envelope apertado
  dos dados (GU-604 passara os do manifest). Estrela fora dos bounds ou com
  posicao nao finita lanca `OctreeBoundsError` — nada cai fora da arvore em
  silencio.
- **Duas bboxes por no**: `cellMin/cellMax` (grade exata, filhos tileiam o
  pai) e `regionMin/regionMax` (envelope apertado das estrelas da regiao). O
  indice publica a da REGIAO — frustum culling mais justo.
- **`tileStars` guarda INDICES da entrada** (u32), nao registros: GU-604 mapeia
  de volta para o registro completo na hora de encodar o tile. O writer de
  GU-604 itera `result.nodes` em ordem BFS.
- **Estrela exatamente na metade**: regra fixa `>=` — vai para o octante
  "alto". Particionamento determinista por construcao.
- Memoria no pior caso real (~30M estrelas, 8192/tile): ~3.7k folhas + ~3.7k
  internos, amostras de 8192 estrelas ≈ ~120 MB de indices — aceitavel para o
  build local; GU-604 pode iterar nodes streaming se precisar.

## Bugs encontrados pelos testes (todos corrigidos antes do verde)

1. **AoS vs SoA no codec do indice**: a primeira versao do `tile_index.bin`
   gravava entrada a entrada (Array of Structures) — `depth` como u8+padding
   quebrava a zero-copia (`Uint8Array` e contiguo; "um byte a cada 44" nao e
   expressavel). Reescrito como SoA, seguindo o mesmo padrao do tile-codec.
2. **Teste de determinismo comparava indices de entrada, nao devIds**: com a
   entrada invertida, os TILES (que guardam indices) diferem nos numeros mas
   representam os MESMOS devIds na mesma ordem — a arvore, os paths e o
   `tile_index.bin` sao identicos. O teste passou a comparar devIds (que e o
   que o writer encoda).
3. **Bbox do indice e f32, a da entrada e f64**: `-0.95` f64 != f32(-0.95);
   o teste de round-trip passou a comparar com tolerancia 1e-6 por eixo.
4. **Dados de teste com estrelas exatamente em cima das metades**: 4 estrelas
   em y=z=-0.5 (metade exata) nunca se separam naquele eixo — o dataset de
   maxDepth 2 foi redesenhado para cruzar as metades de verdade.
5. **`regionStars` no teste de amostra coletava duplicatas**: amostras de nos
   internos descendentes contavam 2x na regiao do ancestral; coleta passou a
   ser so pelas folhas (que particionam a regiao sem duplicar).

## Cobertura de teste (octree.test.ts — 22 testes)

- Capacidade: nenhum tile > tileCapacity (incl. default 8192, 20k estrelas).
- Particionamento: toda estrela em exatamente 1 folha; soma das folhas = n.
- Amostra representativa: topo de massa com desempate por devId; nunca vazia.
- maxDepth configuravel (0, 2, default); overflow na profundidade maxima
  falha alto; maxDepth 0 + capacidade suficiente = raiz folha.
- Bounds: fora dos bounds, NaN/Infinity e entrada vazia sem bounds falham
  alto; envelope computado quando ausente; bbox da regiao cobre os filhos.
- Indice: ordem (depth,x,y,z); starCount/bbox batem com a arvore; round-trip
  com o codec; byteLength 40+44E; determinismo byte a byte (reverso e
  rotacionado).
- Codec (tile-index-codec.test.ts — 11 testes): bytes literais do header e do
  corpo, round-trip, views zero-copia, erros (buffer curto, magic, versao,
  comprimento menor e MAIOR).

## Fora de escopo (GU-604+)

- Writer que encoda os tiles (`encodeTile`) e publica no R2 — GU-604.
- Leitor do indice no cliente — GU-803.
- Manifest (bounds/octree params) — GU-604/GU-606 (ManifestOctreeSchema ja
  existe em packages/schema, GU-005).