# GU-201 — Query de ranking de repos por peso de commits

- **Agent**: `data-engineer` (declarado em `task.agent`). Nota honesta: o
  subagente `data-engineer` do ambiente retornou vazio sem entregar resumo,
  embora tenha deixado a maior parte da implementacao em disco; a revisao, as
  correcoes e as medicoes foram feitas pelo orquestrador da task.
- **Executado em**: 2026-08-05
- **Camada**: L2 — Linguagem
- **DependsOn**: GU-106 (DONE)
- **RiskNotes herdados da cadeia**: GU-105 — "actor_login nao e chave estavel,
  sempre chavear por actor_id" (aqui: chavear por `repo_id`, nunca por
  `repo_name`); GU-103 — `PushEvent.commits[]` trunca em 20, `size` infla
  merges: usar `distinct_size`; ADR-20260802-re-sourcing-commits — formato novo
  (>= ~2025-11) NAO carrega `distinct_size`; commits indisponivel, nunca
  inventar numero.

## O que foi feito

A fila de resolucao de linguagem (Fase 1 do ADR-atribuicao-de-linguagem): uma
MV pre-agregada mensal por repo + um modulo de leitura paginado por cursor
keyset, consumivel por worker (GU-204) sem servidor e sem carregar o ranking
inteiro.

- **`infra/clickhouse/mv_repo_commits_monthly.sql`** (deliverable): commits e
  pushes por `(repo_id, month)`, `SummingMergeTree ORDER BY (repo_id, month)`,
  `commits = sum(push_distinct_size)`, fonte filtrada `event_type =
  'PushEvent'`, `argMaxState(repo_name, created_at)` (repos renomeiam — chave
  estavel repo_id, nome mais recente via argMax). Incremental SEM POPULATE,
  `IF NOT EXISTS` (mesmo padrao GU-105/106); backfill por ingestao (GU-1203).
- **`packages/pipeline/src/enrich/ranking.ts`** (deliverable):
  `listRepoRankingPage` — janela de 24 meses (`monthStartForWindow`, mes
  limite calculado TS-side e passado como UInt32 — determinismo), exclui repos
  ja em `repo_languages` (Postgres: `repo_id = ANY($1)`), cursor keyset
  `(commits DESC, repo_id DESC)`, varre em chunks de 10k com relatorio honesto
  (varridos/pulados/cursor via `log`). `scanned` e `resolved_skipped` nunca
  silenciam corte (regra 6).
- **`packages/pipeline/src/aggregate/mv.ts`**: compensacao do reparo de hora do
  loader estendida para a 4a MV (`MV_REPO_COMMITS_MONTHLY` em `REPAIRABLE_MVS`):
  DELETE dos grupos `(repo_id, month)` afetados + re-INSERT do agregado real do
  MES INTEIRO espelhando `event_type='PushEvent'` (contrato de GU-105 — sem
  isso a hora reparada soma duas vezes na fila).
- **`ranking.test.ts`**: 12 testes unitarios com fake que executa a SEMANTICA
  SQL real (filtro, GROUP BY+sum, keyset, ORDER BY, LIMIT, coercao
  UInt64-as-string) — cobrindo os criterios 1, 2, 3 e 5.
- **Cleanup de orfaos**: `CLEANUP_MV_SQL` de `loader.test.ts` e
  `orchestrator.test.ts` ganharam a 4a MV (os testes rodam no ClickHouse
  DEFAULT e os DELETEs leves nao propagam para MVs — classe de defeito de
  GU-105/106).

## Por quê (medicoes, nao opiniao)

- **MV em vez de events_raw**: query direta `GROUP BY repo_id ORDER BY
  sum(distinct_size) DESC` medida em 9.2s sobre 110M push events reais (30d).
  Escalada para a base completa (~1.5B+ PushEvents na janela de 24m) projeta
  ~2min+ — estouraria o criterio #4. A MV deixa a leitura em ~7.4M grupos
  (dados reais de 30d; 24m real ~dezenas de M de grupos) e a pagina 1 sai em
  1.1s.
- **DUAS etapas na leitura**: com `argMaxMerge(repo_name_state)` embutido no
  ranking, a query inteira mediu **51.2s** sobre 7.4M grupos (estoura o
  criterio); sem o state, **3.7s**. A etapa 2 resolve nomes por point lookup
  `repo_id IN (...)` usando a chave primaria da MV — 278ms para 4 ids; a
  paginacao real com cursor mediu 0.57s a 7s (10k linhas). Total < 60s com
  folga ~10x.

## Bug real do ClickHouse 24.8 pego pela verificacao cruzada (nao pelo fake)

O fake unitario e cego ao parser do servidor — a confirmacao contra o 24.8
real pegou dois mode de falha do HAVING:

1. **Alias homonimo da coluna**: `sum(commits) AS commits` faz o CH resolver
   `sum(commits)` no HAVING como `sum(alias)` -> ILLEGAL_AGGREGATION
   "aggregate function found inside another aggregate function". Com alias
   distinto (`commits_total`) a mesma query roda (5-7s com cursor). Literal
   sem alias tambem roda.
2. **Parenteses em volta do agregado** disparam o mesmo erro. A forma validada
   (teste de shape asserta) e: `HAVING sum(commits) < {c} OR (sum(commits) =
   {c} AND repo_id < {r})` — sem parentese externo no agregado.

Licao registrada: testes com fake devem ser cruzados com o servidor real —
aquela assercao de shape passou por tres rodadas no fake antes de o CH real
rejeitar a query.

## Criterio -> evidencia

| # | Criterio de aceite | Evidencia | Resultado |
|---|---|---|---|
| 1 | Repos ordenados por sum(distinct_size) desc na janela de 24 meses | `mv_repo_commits_monthly.sql` (commits = sum(push_distinct_size)); teste "ordena decrescente por commits e desempata por repo_id DESC"; E2E real (ClickHouse+Postgres) pagina 1 e 2 ordenadas | PASS |
| 2 | Exclui repos ja em repo_languages — a fila e sempre o que falta | teste "exclui repos ja em repo_languages" (FakePool com ids resolvidos; resolved_skipped>0) + E2E real (repo_languages vazia -> 0 pulados) | PASS |
| 3 | Paginado por cursor por peso decrescente, consumivel por worker sem carregar tudo | teste "cursor: pagina 2 continua exatamente depois da pagina 1, sem pular nem duplicar", "chunk todo resolvido varre ate achar nao-resolvido", pageSize=1 ate exaustao; E2E real: 2 paginas, 6 ids distintos | PASS |
| 4 | < 60s sobre a base completa | medidas reais: ranking 1.1s (p1), 0.57s (p2, 3 linhas), 7.0s (p2, 10k linhas); sem state 3.7s; point lookup 278ms; projecao 24m (~5x grupos) ~20-35s < 60s | PASS |
| 5 | Teste valida ordenacao decrescente e que repos resolvidos nao reaparecem | testes "ordena decrescente..." e "exclui repos ja em repo_languages... nunca reaparecem na fila" (cursor avanca sobre repos pulados) | PASS |

`task.verify` (`pnpm --filter @gu/pipeline test src/enrich/ranking.test.ts`):
12/12 PASS. `pnpm -r typecheck` 5/5, `pnpm lint` limpo, `pnpm -r test` 460
verdes (schema 307 + pipeline 153) — nada quebrou. E2E real em
`commands.txt` secao 7.

## Decisoes nao obvias

**O cursor volta para a ULTIMA linha ENTREGUE, nao para a ultima varrida.**
Pagina cheia no meio de um chunk: as nao-entregues do chunk ainda nao foram
confirmadas resolvidas, entao sao re-varridas na proxima pagina (corretas,
custam uma varredura). Chunk inteiro consumido: cursor avanca para a ultima da
varredura. Ambas as regras convergem na borda da pagina — coberto por teste.

**Aliases distinctos e HAVING com expressao literal** — ver bug acima. Alem
do parser, o alias homonimo seria ambiguo (coluna da MV com o mesmo nome); a
expressao literal e inequivoca.

**`ORDER BY` e `HAVING` conversam no mesmo criterio**: o HAVING usa a
expressao `sum(commits)`, o ORDER BY usa o alias `commits_total` (padrao CH) —
nunca alias dentro de HAVING.

**Nota honesta (ADR re-sourcing)**: na janela atual todos os PushEvents sao do
formato novo — `commits = 0` e o ranking ordena pelo peso disponivel com
desempate por repo_id desc (chave estavel, nao numero inventado). A cobertura
da metrica fica para GU-109/commit_coverage; o modulo nunca fabrica contagem.

**Janela mensal com bias de fronteira**: `month >= toYYYYMM(now() - INTERVAL 24
MONTH)` inclui o mes-limite inteiro — aproximacao documentada no DDL, mesma
regra de GU-205 (cobertura).

**E2E real encontrou o Postgres do docker na porta 5433** (5432 ocupada por um
Postgres nativo do Windows na maquina dev) — o `.env` diz 5432 mas o compose
foi iniciado com `POSTGRES_PORT=5433`. Nao alterado (fora do escopo;
registrado aqui para o proximo E2E).

## Nao-objetivos (escopo preservado)

- Nenhuma mudanca em `packages/schema` — contrato e TILE_SCHEMA_VERSION
  intactos.
- Nenhum servidor: a fila e consulta + cursor, consumida por worker (GU-204);
  `repo_languages` continua o cache permanente em Postgres.
- O backfill historico da MV fica com a ingestao (GU-1203) — o dev recebeu o
  backfill manual para medir (INSERT SELECT ~15min, 7.449.499 grupos).

## Arquivos

```
infra/clickhouse/mv_repo_commits_monthly.sql   (GU-201 — deliverable)
packages/pipeline/src/enrich/ranking.ts        (GU-201 — deliverable)
packages/pipeline/src/enrich/ranking.test.ts   (GU-201 — 12 testes)
packages/pipeline/src/aggregate/mv.ts          (compensacao da 4a MV)
packages/pipeline/src/aggregate/mv.test.ts     (4a MV no cabecalho/REPAIRABLE)
packages/pipeline/src/index.ts                 (export ./enrich/ranking.js)
docs/progress/github-universe/GU-201/{summary.md, commands.txt}
```

Alterados (fora do filesHint, classe de defeito de GU-105/106):

```
packages/pipeline/src/ingest/loader.ts           (comentario do call site)
packages/pipeline/src/ingest/loader.test.ts      (CLEANUP_MV_SQL: 4 MVs)
packages/pipeline/src/ingest/orchestrator.test.ts (CLEANUP_MV_SQL: 4 MVs)
work/tasks.yaml                                  (GU-201 DONE)
work/progress.md                                 (entrada GU-201, contador L2 2/5)
```

## Desbloqueia

GU-202/GU-204 (worker de resolucao consome a fila): `listRepoRankingPage`
devolve `{ rows, nextCursor, exhausted, scanned, resolved_skipped }` — o
worker persiste `nextCursor` e sobrevive a restart; pagina vazia +
`exhausted` encerra a passada.
