# GU-105 — Materialized view mv_dev_commits_monthly

- **Agent**: `data-engineer` (declarado em `task.agent`; subagente `data-engineer` do ambiente)
- **Executado em**: 2026-08-01
- **Camada**: L1 — Ingestao
- **DependsOn**: GU-103 (DONE)
- **RiskNotes da task**: "actor_login nao e chave estavel — usuarios renomeiam. Sempre chavear por actor_id" — tratado abaixo (criterio 4).

## O que foi feito

`infra/clickhouse/mv_dev_commits_monthly.sql` (DDL versionado, mesmo mecanismo de
aplicacao do schema.sql do GU-101) + `packages/pipeline/src/aggregate/mv.ts`
(compensacao do reparo) + integracao no `loader.ts` (GU-103) + `mv.test.ts`
(unit + integracao real):

- **A MV** (`CREATE MATERIALIZED VIEW IF NOT EXISTS`, sem POPULATE): agrega
  PushEvent de `events_raw` por `(actor_id, month)` somando
  `push_distinct_size`, com `ENGINE = SummingMergeTree ORDER BY (actor_id, month)`
  (acceptance #1 e #2 literais) e coluna
  `last_login AggregateFunction(argMax, String, DateTime)`.
  Filtra `event_type = 'PushEvent'` na fonte — `event_type` e o prefixo da
  ordering key de `events_raw`, validado no GU-101.
- **Login mais recente (acceptance #4):** `argMaxState(actor_login,
  created_at)` por grupo; leitura com `argMaxMerge(last_login)`. Medido no
  ClickHouse 24.8: `SimpleAggregateFunction` NAO suporta `argMax`
  (BAD_ARGUMENTS); `AggregateFunction(argMax, ...)` funciona dentro de
  SummingMergeTree (o engine mergea os estados no merge de partes). O teste
  prova rename dentro do mesmo mes: 3 logins para o mesmo actor_id -> o de
  `created_at` mais novo vence.
- **Incremental (acceptance #3):** a MV dispara a cada INSERT em `events_raw`
  (bloco agregado dos grupos tocados, sem full scan); o teste insere um evento
  novo e a MV reflete sem nenhuma operacao manual. SEM POPULATE: o backfill
  (GU-1203) alimenta a MV na propria ingestao, arquivo por arquivo.
- **Compensacao do reparo do loader (a parte que o acceptance #6 exigiu):**
  DELETE leve em `events_raw` NAO propaga para a MV (medido no 24.8 — nao
  existe `apply_deleted_mask` nesta versao; `system.settings` sem a chave). O
  reparo de hora do loader (GU-103) apaga a hora e re-insere: sem compensacao,
  hora reparada soma duas vezes. `compensateRepairedHour(ch, hour, log)` roda
  no final do `loadHourFile` quando `repaired`: apaga da MV os grupos
  `(actor_id, month)` afetados (ids distinct da hora + `monthKey(hour)`) e
  re-insere o agregado real computado de `events_raw`. Repor o grupo INTEIRO
  (nao so a hora) e obrigatorio: a linha da MV soma todos os eventos do mes.
  MV ausente no banco -> loga a nota honesta e segue (o loader nao quebra sem
  a MV). Falha na compensacao falha a hora (checkpoint 'error') e a retomada
  refaz o reparo do zero — nunca inconsistencia silenciosa.
- **`loader.ts` (GU-103, tocado de forma cirurgica):** a chamada de
  compensacao apos o re-insert, antes do checkpoint 'done' + nota no cabecalho.
  Nenhuma mudanca no fluxo sem reparo.
- **`orchestrator.test.ts` (GU-104, tocado):** o teste de integracao usa o DB
  `default` e limpa so `events_raw`; com a MV viva no dev, cada run deixava
  grupos orfaos. Cleanup ganhou o `CLEANUP_MV_SQL` (apaga da MV os grupos dos
  actors das horas do teste) rodando ANTES do `CLEANUP_SQL` (o SELECT precisa
  ver os dados). Medido: com a correcao, dev fica `events_raw 0 / MV 0`.
- **`mv.test.ts`**: 4 unit (fakes, sem rede) + 5 integracao (ClickHouse +
  Postgres locais, banco proprio `universe_test_mv`, DDLs lidos do repo e
  aplicados — o que tambem valida que os arquivos aplicam limpos).

## Por quê

`mv_dev_commits_monthly` e a base da metrica "commits totais" (lente Ascensao,
brilho das estrelas) e alimenta a fatia curada `dev_metrics_monthly` no Postgres
(L3-04; ADR-divisao-de-armazenamento: agregado derivado de evento mora no
ClickHouse). O acceptance #6 (teste comparando MV vs agregacao direta) so e
honesto se o fluxo de reparo do GU-103 nao duplicar — por isso a compensacao
entrou no escopo e ficou coberta por teste ponta a ponta.

## Criterio -> evidencia

| # | Criterio de aceite | Evidencia | Resultado |
|---|---|---|---|
| 1 | MV agrega PushEvent por (actor_id, mes) somando distinct_size | `mv_dev_commits_monthly.sql`; teste integracao "MV == agregacao direta" — 3 grupos, soma exacta de distinct_size (3+5=8, 2, 7), WatchEvent do actor 999 fora da MV | PASS |
| 2 | Engine SummingMergeTree, ORDER BY (actor_id, month) | DDL literal; `SHOW CREATE TABLE default.mv_dev_commits_monthly` confirma engine, ORDER BY e colunas | PASS |
| 3 | Atualiza incrementalmente a cada INSERT em events_raw (sem full scan) | MV dispara por bloco de INSERT (arquitetura); teste "incremental a cada INSERT" — evento novo inserido direto em events_raw aparece na MV sem operacao manual | PASS |
| 4 | Guarda actor_login mais recente por actor_id | `AggregateFunction(argMax, String, DateTime)` + `argMaxState`/`argMaxMerge`; teste com rename no mes (alice -> alice_renamed) — o login de created_at mais novo vence no grupo; decisao medida: SimpleAggregateFunction nao suporta argMax no 24.8 | PASS |
| 5 | Query de verificacao de actor conhecido em < 1s | Teste "query de verificacao de actor conhecido em < 1s" — `WHERE actor_id = 101` (prefixo da PK) com `performance.now()`; nota honesta: escala real e do GU-108 | PASS |
| 6 | Teste compara MV com agregacao direta em janela pequena | `mv.test.ts` — oraculo (SELECT sobre events_raw com sum/argMax) vs MV em cada teste de integracao, inclusive apos reparo+compensacao; teste adversarial prova a divergencia SEM compensacao (15 != 12) antes de corrigir | PASS |

`task.verify` (`pnpm --filter @gu/pipeline test src/aggregate/mv.test.ts`):
9/9 PASS. `pnpm -r typecheck` 5/5, `pnpm lint` limpo, `pnpm -r test` 393 verdes
(schema 294 + pipeline 99 — 9 novos do GU-105) — nada quebrou.

## Decisoes nao obvias

**`AggregateFunction(argMax, String, DateTime)`, nao `SimpleAggregateFunction`.**
O design "obvio" (SimpleAggregateFunction) rejeita `argMax` no ClickHouse 24.8
(medido: `Unsupported aggregate function argMax`). `AggregateFunction` dentro de
SummingMergeTree funciona: o engine mergea os estados no merge de partes, e a
leitura consolidada usa `sum(commits)` + `argMaxMerge(last_login)` + GROUP BY
(merge-independente — nao depende do background merge ter rodado). `FINAL` +
argMaxMerge exige GROUP BY das chaves (medido); o padrao escolhido e o correto.

**Compensacao do reparo no loader (acceptance #6 obriga, nao e scope creep).**
DELETE leve nao propaga para MV no 24.8 (medido: row apagada de events_raw
continua na MV; sem `apply_deleted_mask` no `system.settings`). O reparo do
GU-103 (hora parcial -> DELETE da hora -> re-insert) duplicaria a hora na MV. O
teste adversarial (criterio 6) reproduz o double-count (15 != oraculo 12) e
prova a compensacao restaurando MV == oraculo. Repor o grupo INTEIRO e
obrigatorio: apagar/re-inserir so a hora subestimaria o mes (a linha da MV soma
todos os eventos do mes). `monthKey(hour)` e exato porque uma hora UTC e sempre
contida em um unico mes. Sem MV no banco, o loader loga a nota honesta e segue
— a MV e uma camada, nao um requisito do loader.

**O orchestrator.test.ts (GU-104) precisou de 9 linhas de cleanup.** Ele usa o
DB `default` (nao isolado) e limpa so `events_raw`; com a MV viva no dev, o
teste deixa grupos orfaos na MV a cada run (medido: 55 rows orfas apos 1 run).
`CLEANUP_MV_SQL` apaga da MV os grupos dos actors das horas do teste, rodando
ANTES do cleanup de events_raw. Sem isso, o dev acumula lixo que distorce
medicoes futuras (GU-108).

**Sem POPULATE e idempotente.** `CREATE MATERIALIZED VIEW IF NOT EXISTS` —
reaplicar e no-op (rodado 2x). POPULATE re-varreria a tabela inteira na criacao
e nao resolve o backfill (a MV se enche por ingestao).

## Notas honestas (sem corte silencioso)

- **O `< 1s` do criterio 5 foi medido em dados de teste (dezenas de linhas).**
  A query usa o prefixo da PK (`actor_id`), entao a latencia e de lookup, nao
  de scan — mas o shape real (distribuicao de commits/actor, ~9B linhas) so se
  mede no backfill (GU-108/GU-1203). Registrado, nao escondido.
- **Residuo medido e corrigido no dev:** a primeira aplicacao da MV pegou 55
  grupos orfas do teste de integracao do orchestrator (GU-104) — evidencia viva
  da interacao DELETE-leve/MV. Corrigido (drop + recriacao) e a correcao
  definitiva entrou no cleanup do teste.
- **Uma hora UTC e sempre contida em um mes** — premissa de `monthKey(hour)`
  (uma hora nao cruza fronteira de mes; 2026-07-30-23 termina em 23:59:59).
  Se o loader um dia processar janelas nao-horarias, a premissa cai — comentada
  no codigo.
- **Nao medido:** comportamento da MV com merges de fundo em escala (o teste
  usa `sum()` + GROUP BY, correto com ou sem merge; o custo de merge real e
  do backfill). `FINAL` documentado mas nao usado em runtime.

## Arquivos

```
infra/clickhouse/mv_dev_commits_monthly.sql       (GU-105 — deliverable)
packages/pipeline/src/aggregate/mv.ts             (GU-105 — compensacao do reparo)
packages/pipeline/src/aggregate/mv.test.ts        (GU-105 — 9 testes: 4 unit + 5 integracao)
docs/progress/github-universe/GU-105/{summary.md, commands.txt}
```

Alterados:

```
packages/pipeline/src/ingest/loader.ts            (chamada de compensacao no reparo + nota)
packages/pipeline/src/ingest/orchestrator.test.ts (cleanup da MV no teste de integracao)
packages/pipeline/src/index.ts                    (barrel exporta aggregate/mv)
work/tasks.yaml                                   (GU-105 DONE)
work/progress.md                                  (entrada GU-105, contador L1 5/8)
```

## Desbloqueia

GU-106 em diante (MV de linguagem herda o padrao de compensacao), L3-04 (sync
ClickHouse -> Postgres le desta MV), GU-108 e o backfill historico (GU-1203)
— criar a MV ANTES do backfill (sem POPULATE, se enche por ingestao).
