# GU-702 — Indice de busca estatico particionado (L7-02)

- **Agent**: `data-engineer` (declarado em `task.agent`).
- **Executado em**: 2026-08-18
- **Camada**: L7 — Busca / detalhe de dev
- **DependsOn**: GU-303 (reconcile), GU-603 (octree), GU-701 (shards de dev) — DONE
- **Decisao de arquitetura**: `ADR-20260728-hospedagem` (secao "Busca: indice
  estatico particionado por prefixo — sem Workers, sem D1"): indice estatico
  particionado no R2, cliente baixa so o shard do prefixo digitado; sem
  servidor, regra #1 do CLAUDE.md.

## O que foi feito

### 1. Codec binario do shard de busca (`packages/schema/src/search-codec.ts`)

Contrato de **dois** pacotes (regra #3/#4 do CLAUDE.md — writer no pipeline,
reader no frontend `packages/universe`, nunca implementacoes separadas):

```
header (16 B)              corpo (57 B por entrada, AoS)
0  magic        u32 LE     0  login       39 B  UTF-8, zero-padded
4  schemaVersion u16 LE    39 devId       u32 LE
6  reserved     u16 LE     43 position    f32 LE x3 (x, y, z)
8  entryCount   u32 LE     55 galaxyId    u16 LE
12 payloadBytes u32 LE     -------------------------
                           total = 16 + 57E, sem padding
```

- `SEARCH_INDEX_MAGIC = 0x53455243`, `SEARCH_INDEX_SCHEMA_VERSION = 1`
  (constants.ts). Layout documentado no cabecalho do modulo.
- **Login em largura fixa 39 B** (teto real de username GitHub): leitura O(1)
  sem indice de offsets; brotli recupera o padding (medido: razao 4,8x).
- **Erros nomeados** com `code`: decode — `BUFFER_TOO_SHORT`, `BAD_MAGIC`,
  `SCHEMA_VERSION_MISMATCH`, `BUFFER_LENGTH_MISMATCH` (nunca RangeError cru na
  borda da rede); encode — `EMPTY_LOGIN`, `LOGIN_TOO_LONG` (>39 B, nunca
  truncar), `NOT_FINITE` (gate duplo do tile-codec).
- **Ordem das entradas e contrato do emissor**: (login lowercase, devId)
  ascendente. O codec nao reordena.
- `LITTLE_ENDIAN = true` explicito em cada DataView (armadilha do CLAUDE.md:
  round-trip e cego a endianness; bytes literais em disco sao o guarda-corpo —
  ver testes).

### 2. Builder do indice (`packages/pipeline/src/publish/search-index.ts`)

- **Particionamento** `searchShardKeyOf(login)` = `lower(login).slice(0, 2)`:
  `a-z0-9`² (1296 chaves); logins com <2 chars (`short`) ou com char fora de
  `[a-z0-9]` nos 2 primeiros (`sparse`) vao para o shard especial `_` — com
  razao registrada no relatorio (regra 6: corte nunca silencioso).
- **Paths**: `search/{version}/{aa}.bin`, `search/{version}/_.bin`,
  `search/{version}/manifest.json` — mesma convencao de `{version}` dos tiles
  (assertValidVersion herdado de GU-603) e dos dev-shards (GU-701).
- **Fonte (Postgres)**: keyset `dev_id > $1` com pagina de 50.000 sobre devs
  com `in_universe = true` **e** posicao nao-NULL — o mesmo filtro do octree
  (GU-605): o indice indexa so devs que estao nos tiles (fly-to sempre
  encontra a estrela). `in_universe=false` e posicionados-de-fora sao
  contados no relatorio (regra 6).
- **`galaxy_id` resolvido para u16** pela MESMA query de galaxias do tiling
  (`GALAXIES_SQL` importada de `tile/publish.js` — ordem COLLATE "C", nunca
  duplicada; >65536 galaxias aborta, nunca estoura o campo). Dev sem
  linguagem vai para `unknown` (regra #7).
- **Brotli q11 + Cache-Control immutable** (padrao dos tiles/dev-shards);
  shard acima de 300 KiB vira **ALERTA ALTO no log** com o tamanho exato —
  nunca corte (regra 6).
- **Manifest** (`searchIndexManifestSchema`, Zod): `{ version, generatedAt,
  shards[{key,path,entries}], shardsCount, devsCount, special? }` — lista
  **somente shards existentes** (aceite #4: o cliente nunca pede shard
  inexistente); superRefine valida `shardsCount === length`, soma das entradas
  `=== devsCount`, ordem lexicografica e keyspace — a regra 6 vira
  **executavel**, nao comentario.
- **Upload (R2/MinIO)**: sem HEAD (decisao 7 do ADR de busca), pool de 16 em
  flight, retry 429/5xx/rede com backoff+jitter (1s/2s/4s... teto 30s), falha
  final → AggregateError com as keys. **Manifest publicado por ultimo** —
  shard faltando nunca vira indice publicado (atomicidade).
- **Idempotencia/retomabilidade**: leitura em pages com cursor (reprocessar a
  mesma versao regrava os mesmos bytes — teste de determinismo); falha no
  meio nao grava manifest (rodada seguinte nao publica indice incompleto).
- Modo local `--out <dir>` grava os mesmos bytes brotli em disco, sem S3.

### 3. CLI (`packages/pipeline/src/cli.ts`)

`pnpm pipeline build-search-index [--version ISO-msZ] [--out <dir>]` — versao
default = instante do build; sem `--out`, S3 e obrigatorio (mesmo contrato do
GU-701). `parseBuildSearchIndexArgs` valida formato `^\d{4}-\d{2}-\d{2}T...Z`
no parser do CLI e no schema do manifest (sem depender de `z.iso.datetime`).

## Por quê

Sem o indice, o campo de busca teria que varrer o snapshot inteiro no
cliente (o SDD antigo: Fuse.js sobre snapshot unico — seccao 9 substituida
pelo ADR de indice estatico particionado). Com shards de 2 chars + brotli, o
cliente baixa ~270 KiB para um prefixo de 23k devs (criterio #3), e a entrada
carrega dev_id + position + galaxy_id — fly-to sem segundo request (aceite
#2). O codec em `packages/schema` garante que o reader do frontend e o writer
do pipeline nunca divirjam (regra #4).

## Criterio -> evidencia

| # | Criterio de aceite | Evidencia | Resultado |
|---|---|---|---|
| 1 | `search/{version}/{aa}.bin` — particao pelos 2 primeiros chars (lower) | `searchShardKeyOf`: 'octocat'→'oc', '0xdead'→'0x'; 1296 chaves alfanumericas + `_` | PASS |
| 2 | Entrada: login + dev_id u32 + position 3x f32 + galaxy_id u16 | bytes literais em disco no teste do codec (offsets 0/39/43/55); round-trip com valores de borda (dev_id 4294967295, galaxy_id 65535) | PASS |
| 3 | Shard de ~23.000 devs < 300 KB brotli | 23.000 logins realistas prefixo 'ab' (PRNG seedado): **1.311.016 B cru → 274.708 B brotli@11 (268,3 KiB), razao 4,8x** — teto 307.200 B | PASS |
| 4 | `manifest.json` lista so shards existentes e contagens | manifest do cenario 5 devs: 2 shards ('0x','oc') + special; 'ab' ausente; superRefine rejeita shardsCount/ordem/chave divergentes | PASS |
| 5 | Logins < 2 chars vao para shard especial | 'a'→`_` (short); '-lead'→`_` (sparse) — 2 devs no special do cenario, contados no relatorio | PASS |
| 6 | Busca case-insensitive, valor original preservado | 'OctoCat2' no shard 'oc'; `decoded.entries` com login original 'OctoCat2' | PASS |
| 7 | Login conhecido no shard esperado, posicao correta | 'octocat' → shard 'oc', position [1.5,-2.25,0.5], galaxyId 0 ('Go') | PASS |

`task.verify` (`pnpm --filter @gu/pipeline test src/publish/search-index.test.ts`):
29/29 PASS. Codec: `pnpm --filter @gu/schema test src/search-codec.test.ts`
24/24 PASS. `pnpm -r typecheck` 5/5 e `pnpm lint` limpos (outputs/). `pnpm -r
test`: schema 351/351, pipeline 819 passed | 2 skipped | **1 falha pre-existente
e flaky**: `src/ingest/loader.test.ts` (timeout 5s num teste de 210k linhas;
passa isolado 9/9; falha probabilisticamente sob carga da suite completa —
mesmo flake registrado desde GU-107). **Nao-regressao provada** com a suite
sem o arquivo novo desta task: 791 passed | 2 skipped, zero falhas (o flake
nao reproduziu com `--exclude`; ver outputs/full-suite-nocontrib.txt).

## Decisoes nao obvias

**Largura fixa de 39 B em vez de (offset, len) ou delimitador.** Login do
GitHub tem teto real de 39 chars; largura fixa da leitura O(1) sem indice de
offsets; brotli absorve o padding (medido). `LOGIN_TOO_LONG` aborta o build —
nunca truncar: dev truncado sumiria da busca em silencio (regra 6).

**Shard `_` cobre dois casos distintos (`short` e `sparse`) com razao
registrada.** 1296 + 1 shards; o `_` existe desde a v1 porque logins de 1 char
sao reais no GitHub (e o SDD exige 2 chars para particao). O manifest guarda
`special` opcional so quando ha devs nele.

**Manifest publicado por ultimo e a unica garantia de atomicidade.** O pool de
16 em flight nao tem ordem entre shards; o contrato e: todos os PUTs de shard
antes do PUT do manifest. Cliente que ler o manifest so ve shards existentes.
Falha 5xx de um shard aborta SEM manifest (teste de regressao com fake S3).

**`galaxy_id` u16 vem da MESMA query do tiling, importada.** Duas fontes de
verdade divergiriam em silencio (dev com galaxyId diferente entre tile e
busca). Import de `GALAXIES_SQL` de `tile/publish.js` + abort se >65536.

**Sem `z.iso.datetime()` no schema do manifest.** Zod 4 moveu a ISO para
plugin; a regex explicita do parser do CLI e o mesmo formato em ambos os
lados (parse e schema) — sem dependencia de runtime extra.

**Idempotencia por construcao.** Nenhum INSERT/UPSERT: o build le Postgres
(keyset, sem estado) e regrava bytes deterministas; `generatedAt` e o unico
campo nao deterministico (metadado, fora da comparacao de determinismo).

## Nao-objetivos (escopo preservado)

- Nenhuma mudanca em `packages/universe` (reader no cliente e task de
  frontend posterior — o codec ja e compartilhado via `@gu/schema`).
- Nenhum servidor criado (regra #1): o indice e arquivo estatico no R2.
- Nenhum limiar de classificacao reimplementado (esta task nao classifica —
  consome `galaxy_id`/`in_universe` prontos).
- Nenhum corte silencioso: vazios, excluidos, sparse/short, over-limit — tudo
  no relatorio e/ou ALERTA ALTO.
- Flakiness pre-existente do loader (GU-004/005) registrada, nao consertada
  (fora do escopo).

## Arquivos

```
packages/schema/src/search-codec.ts          (deliverable — codec compartilhado)
packages/schema/src/search-codec.test.ts     (24 testes — bytes literais + round-trip + erros)
packages/schema/src/constants.ts             (SEARCH_INDEX_MAGIC / SEARCH_INDEX_SCHEMA_VERSION)
packages/schema/src/index.ts                 (export do codec)
packages/pipeline/src/publish/search-index.ts      (deliverable — builder + manifest + upload)
packages/pipeline/src/publish/search-index.test.ts (29 testes — verify oficial)
packages/pipeline/src/cli.ts                 (subcomando build-search-index)
docs/progress/github-universe/GU-702/{summary.md, commands.txt, outputs/}
```

## Desbloqueia

Lente de busca do frontend (GU-7xx web): o cliente baixa
`search/{version}/{prefixo}.bin` + `manifest.json` (procurar primeiro shard
que comeca com o prefixo digitado, fallback `_`), decode via `@gu/schema`, e
o fly-to ja tem position — sem segundo request. Backfill completo segue
bloqueado por GU-108 (gate de tempo/disco) e GU-205 (cobertura de linguagem).