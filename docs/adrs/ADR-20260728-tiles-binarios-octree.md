# ADR-20260728: Octree de Tiles Binarios Substitui o Snapshot JSON Unico

**Status**: ACCEPTED
**Date**: 2026-07-28
**Deciders**: Danilo (owner)
**Depende de**: ADR-20260728-escala-github-completo
**Substitui**: SDD Secao 12 (Schema do Snapshot JSON)

## Contexto

O SDD (Secao 12) define o snapshot como **um arquivo JSON unico** contendo todas as estrelas, com planetas e luas aninhados. Esse arquivo e descrito como "o contrato central entre todos os squads".

A 10k devs isso funciona. A 30M nao:

| | 10k devs | 30M devs |
|---|---|---|
| Bytes por estrela (JSON do SDD, com planetas aninhados) | ~800 B | ~800 B |
| Tamanho do arquivo | ~8 MB | **~24 GB** |
| Gzip (~70%) | ~2,4 MB | **~7,2 GB** |
| `JSON.parse` no browser | ~80 ms | trava a aba / estoura heap |

O limite duro nao e a rede, e o heap do JS: 30M objetos JS com strings aninhadas passam do limite de memoria da aba muito antes do download terminar. Nao existe compressao que resolva — o problema e o formato ser textual e o carregamento ser total.

O SDD ja reconhece isso na Secao 13 ("Visao completa: tile-based streaming"), mas trata como fase futura. Com a decisao de escala total, tile streaming vira requisito do dia 1.

## Decisao

**O contrato entre squads passa a ser um octree de tiles binarios + um manifest JSON pequeno.**

### Manifest (JSON, ~2 MB gzip)

Baixado inteiro no boot. Contem so o que e global e pequeno:

```jsonc
{
  "version": "2026-07-28T03:00:00Z",
  "schema_version": "2.0.0",
  "bounds": { "min": [-4096, -4096, -512], "max": [4096, 4096, 512] },
  "meta": { "total_devs": 28430112, "total_repos": 51203944, "total_orgs": 4820113 },
  "galaxies": [
    { "id": "galaxy_js", "name": "JavaScript", "color": "#f7df1e",
      "position": [-300, -200, 0], "radius": 420,
      "stats": { "dev_count": 6120044, "total_commits": 8123400000 } }
  ],
  "octree": { "max_depth": 9, "root_tile": "0/0/0/0", "tile_capacity": 8192 },
  "tile_index_url": "/universe/2026-07-28T03:00:00Z/tile_index.bin"
}
```

Galaxias sao ~200 entradas — cabem no manifest. Estrelas nao.

### Tile de estrelas (binario, ~200 KB cada)

`/tiles/{version}/{depth}/{x}/{y}/{z}.bin` — layout fixo, little-endian, lido direto para `Float32Array`/`Uint32Array` sem parse:

```
Header (32 bytes)
  u32  magic          0x47554E49  ("GUNI")
  u16  schema_version 2
  u16  depth
  u32  star_count     N
  f32  bbox_min[3]
  f32  bbox_max[3]
  u32  reserved

Corpo — arrays paralelos, N elementos cada (Structure of Arrays):
  f32  position[N * 3]     x, y, z em unidades do universo
  u32  dev_id[N]           chave para o Postgres (detalhe sob demanda)
  u16  galaxy_id[N]
  u8   color_class[N]      0=ana_azul 1=ana_branca 2=gigante_amarela
                           3=gigante_laranja 4=supergigante_vermelha
  u8   brightness_class[N] 0=Ia 1=Ib 2=II 3=III 4=IV 5=V
  f32  radius[N]           sqrt(commits_total) normalizado
  u32  metric_mass[N]      commits_total
  u32  metric_recent[N]    commits_12m
  u32  metric_impact[N]    stars_received
```

Custo por estrela: **34 bytes** contra ~800 B do JSON — 23x menor, e `Float32Array` vai direto para o buffer da GPU sem conversao.

`metric_mass`, `metric_recent` e `metric_impact` viajam no tile porque as lentes de ranking (SDD Secao 8) precisam reordenar destaque **sem recarregar o universo** (requisito explicito da Secao 8).

### O que sai do tile

Planetas, luas, nome, avatar e orgs **nao viajam no tile**. Sao carregados sob demanda via `GET /api/devs/{dev_id}` (Postgres) quando o usuario chega ao nivel "Sistema estelar" (< 500 UA), onde no maximo algumas dezenas de estrelas estao visiveis.

### Selecao de tiles no cliente

A cada frame: frustum culling sobre o octree + screen-space error. Tiles fora do frustum sao descarregados por LRU com teto de memoria (default 512 MB). O `tile_index.bin` traz bbox e contagem de cada tile para decidir carga sem request.

## Alternativas Consideradas

### A. JSON unico gzip/brotli (rejeitada)
- 7,2 GB comprimido; parse impossivel no browser
- Falha por heap antes de falhar por rede

### B. JSON paginado por galaxia (rejeitada)
- SDD Secao 16 sugere isso como mitigacao
- Galaxia JavaScript sozinha teria ~6M devs = ~4,8 GB. So move o problema.

### C. Protobuf / FlatBuffers (considerada, rejeitada)
- Menor que JSON, schema versionado, ferramental maduro
- Ainda produz **objetos**, nao arrays tipados: 30M mensagens viram 30M objetos JS no heap
- Exigiria copia extra para chegar em `Float32Array` para a GPU
- Layout binario proprio e trivial aqui (campos fixos, sem opcionalidade) e entrega buffer pronto para GPU

### D. Octree de tiles binarios (aceita)
- Carrega so o viewport; memoria limitada por politica, nao por tamanho do dataset
- `ArrayBuffer` -> `Float32Array` -> `InstancedBufferAttribute` sem transformacao
- Padrao consolidado (3D Tiles, Potree) para nuvens de pontos massivas

## Consequencias

### Positivas
- Tempo de boot constante e independente do tamanho do universo
- Zero parse: o buffer da rede vira atributo de GPU
- Lentes de ranking operam sobre dados ja no cliente, sem round-trip (atende SDD Secao 8)

### Negativas
- **SDD Secao 12 fica obsoleta.** O JSON de exemplo la nao e mais o contrato. Fonte de verdade passa a ser `packages/schema`.
- Layout binario e **fragil a divergencia**: um offset errado no writer ou no reader produz lixo silencioso, nao erro. Mitigacao obrigatoria: o codec (encode/decode) mora em `packages/schema`, e usado pelos dois lados, e tem teste de round-trip (task L6-02).
- Debug e mais dificil: nao da para abrir um tile no editor. Precisa de CLI de inspecao (task L6-06).
- Alteracao de layout exige bump de `schema_version` + rebuild de todos os tiles

### Neutras
- `dev_id` como `u32` suporta 4,29B devs — folga confortavel sobre 30M
- Versionamento por diretorio permite rollback instantaneo trocando o manifest
