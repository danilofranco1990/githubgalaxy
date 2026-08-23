# GU-204 — Worker continuo de resolucao de linguagem

- **Agent**: `data-engineer` (declarado em `task.agent`).
- **Executado em**: 2026-08-05
- **Camada**: L2 — Linguagem
- **DependsOn**: GU-201 (DONE), GU-202 (DONE), GU-203 (DONE)
- **RiskNotes herdados da cadeia**: GU-201 — a fila `mv_repo_commits_monthly`
  tem `commits=0` na janela atual (formato novo, ADR-20260802-re-sourcing) e o
  ranking ordena pelo peso disponivel; o worker **nunca fabrica contagem**;
  repos renomeiam — a chave e `repo_id`, nunca `repo_name`. GU-202 —
  `getRepo` ja encapsula JWT/installation token/backoff; o worker nao repete
  isso. GU-203 — `repo_languages` e o contrato das colunas gravadas (`repo_id`
  e PK, `repo_name` UNIQUE).

## O que foi feito

A Fase 2 do `ADR-20260728-atribuicao-de-linguagem`: um worker continuo que
consome a fila de GU-201 (ordem decrescente de peso), chama
`GET /repos/{owner}/{repo}` via GitHubClient de GU-202 e grava em
`repo_languages` (Postgres) — sem servidor, e a posicao mora no banco.

- **`packages/pipeline/src/enrich/language-worker.ts`** (deliverable):
  `LanguageWorker` com `runOnce()` (uma passada ate a fila exaurir) e
  `runForever()` (loop continuo com poll de 60s quando a fila esvazia, com
  `AbortSignal` para graceful shutdown — Ctrl+C vira abort, a linha em
  andamento termina). `parseFullName` extrai `owner/repo` do full_name do
  GH Archive. `PostgresRepoLanguageStore` faz o upsert `ON CONFLICT
  (repo_id)`.
- **Metricas** (criterio #5): `metricsSnapshot()` — `reposResolvedTotal`,
  `ratePerHour` (desde o inicio, `now()` injetavel nos testes), `byStatus`
  por HTTP, `erros`, `queueSize` (ultima pagina — amostra honesta, nunca
  contagem falsa), `queueExhausted`, `pages`. Expostas por log periodico da
  CLI (`--metrics-ms`), sem servidor de observabilidade (ADR-hospedagem).
- **Posicao derivada do Postgres** (criterio #6): o cursor avanca SOMENTE
  quando a pagina INTEIRA foi processada. Falha no meio aborta a passada com
  o cursor anterior — o restart re-varre e o ranking (GU-201) pula as linhas
  em `repo_languages` (`resolved_skipped`). Falha de upsert aborta a passada,
  nunca engole a linha (engolir faria o repo sumir da fila sem resolucao nem
  log).
- **Resolvido-sem-linguagem** (criterio #3): `language=NULL` + `http_status`
  para 404/451/403/429/5xx — o repo NUNCA volta para a fila (GU-201 exclui do
  ranking quem ja esta em `repo_languages`).
- **`cli.ts`**: subcomando `pnpm pipeline resolve-language [--once]
  [--poll-ms N] [--page-size N] [--metrics-ms N]` — as flags viram o worker
  real (ClickHouse + Postgres + GitHubClient + store real) ligado a SIGINT/
  SIGTERM. `parseResolveLanguageArgs` puro (unit-testavel), defaults
  poll/metrics 60s, page 1000.
- **`index.ts`**: export `./enrich/language-worker.js`.
- **`language-worker.test.ts`**: 17 testes — 2 `parseFullName`, 5 `runOnce`
  (ordem + grava tudo, 404/451/403 sem-linguagem, nome malformado conta erro
  e nao grava, taxa/hora, falha no meio nao avanca cursor), 5 `runForever`
  (graceful stop no meio da fila, pre-abort, passada que falha nao derruba o
  servico, abort durante poll), 5 parse do CLI (precedente GU-104) e 1
  integracao de 1000 repos (abaixo).

## Criterio -> evidencia

| # | Criterio de aceite | Evidencia | Resultado |
|---|---|---|---|
| 1 | Consome a fila de GU-201 em ordem decrescente de peso e chama GET /repos/{owner}/{repo} | `runOnce` itera `listRepoRankingPage(cursor)` em ordem; teste `#1/#2 consome paginas em ordem e grava language, topics, resolved_at e http_status`; integracao #7: 1000 chamadas reais via GitHubClient | PASS |
| 2 | Grava language, topics, resolved_at e http_status em repo_languages — topics na mesma resposta | `PostgresRepoLanguageStore.upsert` (ON CONFLICT repo_id) grava as 4 colunas; teste #1/#2 (FakeStore) + integracao (SELECT real no Postgres, linha 1: language 'Rust', topics ['t1','t2'], http_status 200) | PASS |
| 3 | 404, 451 e 403 gravados como resolvidos-sem-linguagem — repo NUNCA volta para a fila | teste `#3 404, 451 e 403 viram resolvido-sem-linguagem com http_status preservado`; integracao: 40 repos 404 com language NULL / topics NULL / http_status 404; a fila fake espelha repo_languages (repos resolvidos nunca reaparecem) | PASS |
| 4 | Servico continuo (nao job do pipeline diario), com graceful shutdown | `runForever` + `AbortSignal`; testes `#4 abort no meio...` (termina a linha, para) e `abort durante o poll...`; CLI liga SIGINT/SIGTERM ao abort e so sai por erro fatal ou Ctrl+C | PASS |
| 5 | Metricas expostas: repos_resolvidos_total, taxa/hora, tamanho da fila, erros por status | `metricsSnapshot` (todos os campos de teste `#5 taxa/hora...` + `byStatus` na integracao `{'200':960,'404':40}`); log periodico via CLI `--metrics-ms` | PASS |
| 6 | Sobrevive a restart sem perder posicao (posicao = Postgres, nao memoria) | teste `#6 posicao deriva do Postgres: falha no meio da pagina NAO avanca o cursor`; integracao: worker2 em cima do MESMO Postgres variou `reposResolvedTotal=0` (nada reprocessado) | PASS |
| 7 | Teste de integracao com API mockada processando 1000 repos incluindo 404s e rate limit | teste `#7 processa 1000 repos (200/404/rate limit), grava no Postgres e restart nao reprocessa`: 1000 repos, 404 a cada 25, 403 com Retry-After (incluindo header de 1s real), todos gravados | PASS |

`task.verify` (`pnpm --filter @gu/pipeline test src/enrich/language-worker.test.ts`):
17/17 PASS. `pnpm -r typecheck` 5/5, `pnpm lint` limpo, `pnpm -r test` 497
verdes (schema 307 + pipeline 190) — nada quebrou. Logs em `commands.txt` e
`outputs/suite-final.txt`.

## Decisoes nao obvias

**Teste de integracao com GitHubClient REAL (API mockada por fetch).** O
worker chama `client.getRepo` — o contrato de GU-202 (JWT, installation
token, backoff). A integracao instancia o `GitHubClient` real com chave RSA
gerada em memoria e o rate limit alto para isolar o cenario do worker; o
rate limit propriamente dito e cenario do GU-202 (relogio virtual). Cobrimos
o caminho real de auth/retry (403 secondary -> 200) sem rede.

**Nome malformado na fila e erro, nao resolucao.** `parseFullName` rejeita
barra na borda/owner vazio; o worker conta `errors` e loga — NUNCA grava
(gravar inventaria resolucao). A anomalia fica visivel em `metrics.errors`.

**Repo renomeado entre fila e fetch grava o nome FRESCO da API**, porque
`repo_name` e UNIQUE no Postgres (GU-203) e o ranking decide por `repo_id`.
Se a resposta trazer owner/repo validos, o nome da api atualiza; senao,
mantem o observado na fila.

**Nenhum cron nem servidor**: `runForever` re-consulta a fila com poll
quando ela exaure (ranking cresce a cada ingestao horaria); o shutdown e
Ctrl+C. Mesma linha do ADR-hospedagem (custo recorrente R$0).

**`resolved_at` vem do relogio do worker** (injecao `now()` nos testes) —
nao usa o campo do arquivo, porque o 'quando resolvemos' e o frame de coleta,
nao do evento.

## Nao-objetivos (escopo preservado)

- Nenhuma mudanca em `packages/schema`; contrato e TILE_SCHEMA_VERSION intactos.
- `ranking.ts` e `github-client.ts` (GU-201/202) consumidos como estao — sem
  copia nem melhoria (comentario no topo do arquivo).
- Nenhum servidor, nada de Redis (ADR-hospedagem); metricas via log, nao via
  servico de telemetria.
- O backfill historico da MV e da ingestao (GU-1203); o worker consome o
  ranking real que existir.

## Arquivos

```
packages/pipeline/src/enrich/language-worker.ts        (GU-204 — deliverable)
packages/pipeline/src/enrich/language-worker.test.ts  (GU-204 — 17 testes)
packages/pipeline/src/cli.ts                          (subcomando resolve-language)
packages/pipeline/src/index.ts                        (export ./enrich/language-worker.js)
docs/progress/github-universe/GU-204/{summary.md, commands.txt, outputs/}
```

## Desbloqueia

GU-205 (metrica `language_coverage_pct` e gate >= 85%): o worker preenche
`repo_languages` com `resolved_at`/`http_status` — a cobertura e calculada
sobre os repos resolvidos, e a resolucao nao e mais gargalo (cache
permanente). GU-405 (nebulosas por topics): `topics` vem na mesma resposta e ja gravado em `repo_languages` sem custo extra de rate limit. Build local
roda o worker junto com o pipeline (GU-1205/fase L12).