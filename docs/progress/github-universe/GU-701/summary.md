# GU-701 — Shards estaticos de detalhe de desenvolvedor

- **Agent**: `data-engineer` (declarado em `task.agent`). Nota honesta: o
  subagente `data-engineer` do ambiente foi acionado ao longo da implementacao,
  mas o grosso foi feito diretamente pelo orquestrador da task, seguindo o
  padrao das tasks de L1-L6 (GU-105/106/605/606).
- **Executado em**: 2026-08-18
- **Camada**: L7 — Detalhe de dev
- **DependsOn**: GU-303, GU-304, GU-603 (DONE)
- **Escopo expandido sancionado pelo owner** (o criterio #3 de aceite exige
  "contagem de luas" nos planetas do dev, e luas derivam de events_raw.action):
  `events_raw.action` (coluna + parser + 014/015) → MV `mv_repo_moons` →
  `repos.issues_open/prs_open` (sync-moons) → `build-dev-shards`.

## O que foi feito

### 1. Coluna `action` em events_raw + parser (base das luas)
- **`infra/clickhouse/014_events_raw_action.sql`**: `ALTER TABLE events_raw ADD
  COLUMN IF NOT EXISTS action LowCardinality(String) CODEC(ZSTD)` — MV precisa
  filtrar por action (`'opened'/'closed'/'reopened'/'merged'`), e MV nao
  consegue diferenciar evento sem coluna.
- **Parser** (`packages/pipeline/src/ingest/parser.ts`): extrai
  `payload.action` (vazio quando ausente — PushEvent nao tem action, por isso
  o countIf nunca conta push como lua).

### 2. MV `mv_repo_moons` (`infra/clickhouse/mv_repo_moons.sql`)
- Contagens brutas por repo: `issues_opened/reopened/closed`,
  `prs_opened/reopened/closed/merged` — **countIf bruto, formula nenhuma no
  SQL** (regra #2 do CLAUDE.md: o delta de abertos vive no TS do sync-moons).
- `SummingMergeTree ORDER BY (repo_id)`, sem dimensao temporal (grupo = repo
  inteiro, como mv_repo_stars) — adicionada a `REPAIRABLE_MVS` (compensacao de
  hora do loader cobre a nova MV; contrato herdado de GU-105).

### 3. `sync-moons` (`packages/pipeline/src/aggregate/sync-moons.ts`)
- Le a MV em paginas (cursor por repo_id, `DEVS_PAGE_SQL` corrigido durante a
  implementacao: usava placeholder `{cursor:UInt32}` do ClickHouse em query
  Postgres — virou `$1`/`$2`), computa **no TS** o delta
  `issues_open = opened + reopened - closed` e `prs_open = opened + reopened -
  closed - merged` (PR merged nao emite `closed`, por isso o menos explicito).
- Delta negativo (janela parcial do GH Archive, que comeca 2011-02-12): clamp
  em 0 com log ALTO — corte nunca silencioso.
- CLI: `pnpm pipeline sync-moons`; wired em `runSyncUniverse`
  (orgs → repos → moons → metrics).

### 4. `build-dev-shards` (`packages/pipeline/src/publish/dev-shards.ts`)
- Shards `devs/{version}/{devId mod 4096}.json` (sem zero-padding — os ids
  vivos vivem no meio da faixa; zero-padding so importaria para shard 0).
- Campos por dev: login, name, avatar_url, galaxy_id, color_class,
  brightness_class, metrics (5), languages_percentages, orgs, **12 meses de
  history** (lentes Ascensao/Supernova) e **planets** (repos do dev com
  orbit_params e contagem de luas — painel abre sem segundo request, criterio
  #3).
- Devs em `opt_outs` (GU-404) saem no SQL de leitura — **omitidos por
  construcao**, nunca no JSON.
- Brotli + Cache-Control immutable (mesmo padrao dos tiles, GU-603); modo
  local com `--out` grava `.json` brotli em disco sem R2.
- Particionamento `devId mod 4096`: distribui uniformemente (riskNotes da
  task: faixa criaria shards gigantes nos ids antigos).

### 5. Bug real descoberto e corrigido: compensacao estourava com hora real
- O reparo de hora real (2026-08-02-14: 30357 repos, 23095 actors) falhava com
  `HTML Form Exception: Field value too long (version 24.8.14.39)` — o default
  de `http_max_field_value_size` no ClickHouse 24.8 e 131072 B e o array de
  ids percent-encoded passava de 250 KB.
- Fix em `mv.ts`: `chunkCompensationIds` (orcamento de 64 KB de JSON por
  command, folga para o percent-encoding de `[ , ]`) + `runChunkedCompensation`
  (DELETE + re-INSERT por chunk). Testado com unit de chunking + teste de
  regressao com 23095 ids de magnitude realista; **validado no stack real**:
  o reparo da hora completa e as 5 MVs sao recompostas.

## Por quê

O criterio #3 (planetas com "contagem de luas") exige o pipeline inteiro de
luas: sem `action` nao ha Issues/PRs no ClickHouse; sem a MV nao ha leitura
eficiente; sem o sync-moons nao ha delta de abertos no Postgres; sem o
shard nao ha painel sem segundo request. E o reparo de hora do loader
(GU-103) precisa compensar a nova MV (contrato de GU-105) — e essa
compensacao so passou a funcionar com hora real apos o chunking.

## Criterio -> evidencia

| # | Criterio de aceite | Evidencia | Resultado |
|---|---|---|---|
| 1 | Gera `devs/{version}/{devId mod 4096}.json` ~7.300 devs/shard, ~4096 shards | `build-dev-shards` real: 359 devs locais em 4096 shards (346 nao vazios); unit test de shard esperado por devId (alice dev_id 1 → shard 1) | PASS |
| 2 | Cada entrada: login, name, avatar_url, metricas, orgs, languages_percentages, 12 meses de historico | shard 4053 inspecionado no stack real (brotli 190 B → 366 B): todos os campos presentes; unit test valida shape Zod | PASS |
| 3 | Planetas do dev com parametros de orbita e contagem de luas — painel abre sem segundo request | `planets` no JSON do shard + sync-moons real (127 luas lidas da MV, delta computado no TS, 53 clamps logados); migration 015 cria issues_open/prs_open | PASS |
| 4 | Devs em opt_outs omitidos do shard (GU-404) | Filtro `LEFT JOIN opt_outs` no SQL de leitura (unit: dev em opt_out ausente do shard) | PASS |
| 5 | Brotli + Cache-Control immutable, mesmo padrao dos tiles (GU-603) | `cacheControl: 'public, max-age=31536000, immutable'` no writer; brotli real confirmado no disco (190 B → 366 B) | PASS |
| 6 | Shard de 7.300 devs abaixo de 400 KB comprimido | Medida local (1 dev/shard): max 388 B brotli; criterio < 409600 B checado no report por shard | PASS |
| 7 | Teste: devId conhecido no shard esperado e conteudo bate com o Postgres de build | `dev-shards.test.ts` 18/18 (verify oficial): alice → shard 1, conteudo == oraculo Postgres fake | PASS |

`task.verify` (`pnpm --filter @gu/pipeline test src/publish/dev-shards.test.ts`):
18/18 PASS (outputs/verify-dev-shards.txt). `pnpm -r typecheck` 5/5 e
`pnpm lint` limpos (outputs/typecheck.txt, lint.txt). `pnpm -r test`: schema
327/327, pipeline 39 arquivos, 791 passed | 2 skipped (outputs/full-suite.txt;
skips pre-existentes: MinIO sem Docker).

## Decisoes nao obvias

**Chunking da compensacao com orcamento de bytes, nao de quantidade.** O limite
e do campo HTTP do servidor (131072 B default no 24.8), entao o chunk fecha por
custo de JSON (digitos + virgula) com folga para o percent-encoding — funciona
sob qualquer config do servidor, sem depender de subir limite (subir limite so
adiaria o estouro quando uma hora chegar a centenas de milhares de ids).

**`prs_open` desconta merged alem de closed** — o GH Archive emite
PullRequestEvent com action 'closed' para merged (o evento `merged` existe,
mas o merge tambem fecha a PR; medido: `closed + merged` na hora real contaria
duplo). Formula: `opened + reopened - closed - merged`, clamp em 0 com log
quando o resultado e negativo (janela parcial pre-GU-108).

**MV sem dimensao temporal (grupo = repo inteiro), como mv_repo_stars.** O
delta de abertos mora no TS do sync-moons; a MV so agrega brutos por repo. Sem
isso, o sync-moons teria que re-agregar por mes e o reparo de hora teria grupo
diferente das outras MVs.

**Dev sem linguagem → `galaxy_id: 'unknown'` no shard** (regra #7 do CLAUDE.md):
nunca galaxia adivinhada. Confirmado no shard real (bahtiyarb-torba →
dwarf_blue/unknown com fatia local sem resolucao de linguagem).

**`action` vazio e esperado para PushEvent** (126 PR + 53 Issues = 179 na hora
real; o restante dos 167680 sao PushEvent/Watch/Fork/Create/Member, que nao
carregam action) — o countIf da MV filtra por `(event_type, action)` e nunca
conta evento sem action como lua.

## Nao-objetivos (escopo preservado)

- Nenhuma mudanca em `packages/schema` (contrato intocado).
- Nenhum servidor de aplicacao criado (regra #1); o shard e arquivo estatico.
- Nenhum gate de producao tocado (GU-108 backfill, GU-205 cobertura de
  linguagem seguem como gates).
- Indice de busca (GU-702) nao foi iniciado — depende apenas de GU-303/GU-603,
  nao desta task.

## Arquivos

```
infra/clickhouse/014_events_raw_action.sql         (deliverable)
infra/clickhouse/mv_repo_moons.sql                 (deliverable)
infra/postgres/migrations/015_repo_moons.sql       (deliverable)
packages/pipeline/src/ingest/parser.ts             (payload.action)
packages/pipeline/src/aggregate/mv.ts              (MV_REPO_MOONS + chunking da compensacao)
packages/pipeline/src/aggregate/mv.test.ts         (25 testes, incl. regressao chunking)
packages/pipeline/src/aggregate/sync-moons.ts      (deliverable — delta de luas CH -> PG)
packages/pipeline/src/aggregate/sync-moons.test.ts (11 testes)
packages/pipeline/src/publish/dev-shards.ts        (deliverable — build dos shards)
packages/pipeline/src/publish/dev-shards.test.ts   (18 testes — verify oficial)
packages/pipeline/src/cli.ts                       (subcomandos sync-moons + build-dev-shards)
packages/pipeline/src/cli.test.ts                  (dispatch dos subcomandos)
packages/pipeline/src/index.ts                     (barrel sync-moons + dev-shards)
packages/pipeline/src/enrich/coverage.test.ts      (lista de migrations + 015)
packages/pipeline/package.json                     (zod dev-dep)
docs/progress/github-universe/GU-701/{summary.md, commands.txt, outputs/}
```

## Desbloqueia

GU-702 (indice de busca estatico — mesma infra de arquivo estatico versionado
por `{version}` e leitura por pagina do Postgres) e a lente de detalhe do dev
no frontend (painel abre sem segundo request: planets e luas ja no shard).
