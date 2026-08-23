# ADR-20260729: Errata Aritmetica do Tamanho do Tile — 40 + 36N, nao 32 + 34N

**Status**: ACCEPTED
**Date**: 2026-07-29
**Deciders**: Danilo (owner)
**Depende de**: ADR-20260728-tiles-binarios-octree
**Emenda**: ADR-20260728-tiles-binarios-octree (linhas 57 e 79) — **somente os totais em bytes**

## Contexto

`ADR-20260728-tiles-binarios-octree` define o layout do tile binario e declara dois totais:

- "Header (32 bytes)"
- "Custo por estrela: **34 bytes**"

Ao implementar `GU-004` (`encodeTile`/`decodeTile`), a soma dos campos que a propria ADR
lista nao fecha com nenhum dos dois numeros:

**Header** — declarado 32 bytes:

| Campo | Tipo | Bytes |
|---|---|---|
| `magic` | u32 | 4 |
| `schema_version` | u16 | 2 |
| `depth` | u16 | 2 |
| `star_count` | u32 | 4 |
| `bbox_min[3]` | f32 | 12 |
| `bbox_max[3]` | f32 | 12 |
| `reserved` | u32 | 4 |
| | | **40** |

**Corpo, por estrela** — declarado 34 bytes:

| Campo | Tipo | Bytes |
|---|---|---|
| `position` | f32 x3 | 12 |
| `dev_id` | u32 | 4 |
| `galaxy_id` | u16 | 2 |
| `color_class` | u8 | 1 |
| `brightness_class` | u8 | 1 |
| `radius` | f32 | 4 |
| `metric_mass` | u32 | 4 |
| `metric_recent` | u32 | 4 |
| `metric_impact` | u32 | 4 |
| | | **36** |

O erro se propagou para `CLAUDE.md`, `README.md`, `.claude/agents/graphics-engineer.md` e
para os criterios de aceite de `GU-004` e `GU-602`. Em `GU-004` ele produzia uma lista de
aceite internamente contraditoria: o criterio "buffer.byteLength === 32 + N * 34" e
insatisfazivel contra os criterios que enumeram os campos.

## Decisao

**A lista de campos e a fonte de verdade. Os totais estavam errados e passam a ser
`40` bytes de header e `36` bytes por estrela — `byteLength === 40 + N * 36`.**

Nenhum campo e adicionado, removido, reordenado ou reencodado. Esta ADR corrige aritmetica,
nao altera layout.

### Por que os campos mandam, e nao os numeros

1. **A ordem dos campos ja e a de um layout projetado para acesso sem copia.** Com header de
   40 bytes, todo array do corpo cai num offset naturalmente alinhado ao seu elemento, que e
   o requisito para `decodeTile` devolver `TypedArray` como view sobre o `ArrayBuffer`
   original (criterio de aceite de `GU-004`):

   | Array | Offset | Alinhamento exigido | OK |
   |---|---|---|---|
   | `position` f32 | `40` | 4 | sim |
   | `devId` u32 | `40 + 12N` | 4 | sim |
   | `galaxyId` u16 | `40 + 16N` | 2 | sim |
   | `colorClass` u8 | `40 + 18N` | 1 | sim |
   | `brightnessClass` u8 | `40 + 19N` | 1 | sim |
   | `radius` f32 | `40 + 20N` | 4 | sim |
   | `metricMass` u32 | `40 + 24N` | 4 | sim |
   | `metricRecent` u32 | `40 + 28N` | 4 | sim |
   | `metricImpact` u32 | `40 + 32N` | 4 | sim |

   Isso vale para todo `N`, sem byte de padding em lugar nenhum. Um layout que fechasse 34
   por estrela nao teria essa propriedade de graca.

2. **A justificativa da ADR original sobrevive.** O argumento e "34 bytes contra ~800 B do
   JSON — 23x menor". A 36 bytes sao 22x. A decisao de trocar JSON por binario nao dependia
   da diferenca entre 22x e 23x.

3. **Fechar 34 exigiria inventar perda de precisao.** As unicas formas de cortar 2 bytes por
   estrela seriam degradar `radius` de f32 para u16 normalizado, ou remove-lo do tile (ele e
   derivavel de `metric_mass` via `starRadius()`, GU-003). Ambas sao decisoes de design com
   consequencia visual, tomadas para satisfazer uma soma errada. O header, alem disso, nao
   fecha 32 de forma nenhuma sem descartar `bbox` ou `reserved`.

## Alternativas Consideradas

### A. Corrigir os totais, manter os campos (aceita)
- Errata pura: nenhum tile muda de formato, nenhum consumidor muda de codigo
- Preserva o alinhamento natural para acesso sem copia

### B. Cortar 2 bytes por estrela para honrar o "34" (rejeitada)
- `radius` f32 -> u16 perde precisao no raio visual de toda estrela do universo
- Remover `radius` empurra `Math.sqrt` para o cliente a cada frame ou para um passo extra
- Nao resolve o header, que continuaria somando 40 contra 32 declarados
- Trocaria um erro de aritmetica por uma decisao de produto nao pedida

### C. Manter os dois numeros e documentar a divergencia (rejeitada)
- `packages/schema` e contrato de tres pacotes; numero declarado que nao bate com o codec
  e exatamente o "lixo silencioso" que a ADR original lista como risco principal

## Consequencias

### Positivas
- `GU-004` passa a ter criterios de aceite satisfazíveis
- O teste de tamanho exato (`GU-004`, `GU-602`) vira um guarda-corpo real de offset

### Negativas
- Seis arquivos carregavam o numero errado e precisam de atualizacao junto desta ADR:
  `CLAUDE.md`, `README.md` (2 ocorrencias), `.claude/agents/graphics-engineer.md`,
  `work/tasks.yaml` (aceite de `GU-004` e de `GU-602`)
- Tile fica 5,9% maior do que o material de divulgacao dizia. A 30M estrelas: ~1,08 GB de
  corpo de tile contra os ~1,02 GB anunciados

### Neutras
- `TILE_SCHEMA_VERSION` **nao** muda: nenhum tile foi publicado ainda e o layout de campos
  nao foi alterado por esta ADR. O bump continua obrigatorio para qualquer mudanca futura
  que mexa em campo, ordem ou tipo
