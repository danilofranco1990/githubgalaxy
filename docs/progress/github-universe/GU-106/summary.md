# GU-106 — Materialized views mv_dev_language_monthly e mv_repo_stars

- **Agent**: `data-engineer` (declarado em `task.agent`). Nota honesta: o
  subagente `data-engineer` do ambiente foi acionado mas retornou vazio sem
  tocar no repositorio; a implementacao foi feita diretamente pelo orquestrador
  da task, seguindo o padrao de GU-105.
- **Executado em**: 2026-08-01
- **Camada**: L1 — Ingestao
- **DependsOn**: GU-105 (DONE)
- **RiskNotes herdados de GU-105**: "actor_login nao e chave estavel — sempre
  chavear por actor_id" (tratado em GU-105; as MVs novas chaveiam por
  actor_id/repo_id, nunca por login/name).

## O que foi feito

Dois DDLs novos + compensacao do reparo estendida para as tres MVs derivadas
de events_raw + testes. Mesmo padrao de GU-105 (MV incremental sem POPULATE,
`IF NOT EXISTS`, `SummingMergeTree`).

- **`infra/clickhouse/mv_repo_stars.sql`**: `(repo_id, stars UInt64, forks
  UInt64)`; `countIf(event_type='WatchEvent') AS stars`,
  `countIf(event_type='ForkEvent') AS forks`, fonte filtrada
  `WHERE event_type IN ('WatchEvent','ForkEvent')`; `SummingMergeTree
  ORDER BY (repo_id)` (criterio #3 literal). Cada WatchEvent = 1 star, cada
  ForkEvent = 1 fork (ADR-gharchive-clickhouse: WatchEvent alimenta a lente
  Impacto / tamanho do planeta). Leitura de L3 e por repo (join com
  repo_languages usa o mesmo repo_id).
- **`infra/clickhouse/mv_dev_language_monthly.sql`**: `(actor_id, repo_id,
  month, commits UInt64)`; `sum(push_distinct_size) AS commits`, fonte
  filtrada `WHERE event_type='PushEvent'`; `SummingMergeTree ORDER BY
  (actor_id, repo_id, month)` (criterio #4 literal). Materia-prima da
  atribuicao de galaxia: pesos de commits por (dev, repo, mes) — a resolucao
  para linguagem acontece em L4 via join com repo_languages (Postgres).
- **Criterio #5 documentado no DDL e aqui**: a MV chaveia por repo_id, NAO por
  language, porque a linguagem NAO e conhecida no momento da ingestao — o GH
  Archive nao carrega linguagem em PushEvent (ADR-atribuicao-de-linguagem);
  ela so existe em GET /repos/{owner}/{repo}, resolvida por worker top-down
  com orcamento (~10,8M repos/mes) gravando em repo_languages. Agregar por
  repo_id e o que permite o join em L4. Devs de repos nao resolvidos caem na
  galaxia 'unknown' (cinza, honesta) — nunca numa linguagem adivinhada.
- **`packages/pipeline/src/aggregate/mv.ts`**: `compensateRepairedHour`
  (mesma assinatura, o loader nao muda) agora cobre as 3 MVs de
  `REPAIRABLE_MVS = [commits, language, stars]`. Fluxo: consulta
  `system.tables` (filter IN + query_params) -> so as MVs presentes sao
  compensadas (MV ausente loga a nota honesta); chaves da hora via
  `distinctKeyInHour` (actor_id e repo_id); por MV: DELETE dos grupos
  afetados (commits/language por actor_id+month, stars por repo_id — sem
  dimensao de mes, o grupo e o repo inteiro) + re-INSERT do agregado real.
  Resultado evoluiu para `{ groupsByMv, mvsFound }`.
- **Bug real pego pelo teste de integracao (e corrigido)**: o re-INSERT da
  compensacao NAO replicava o WHERE de event_type da definicao da MV — um
  grupo tocado pela hora mas sem PushEvent ganhava linha falsa `commits=0` na
  MV de commits (actor so com WatchEvents). Corrigido: os tres re-INSERTs
  espelham exatamente o filtro de evento da MV de origem. O adversarial que
  pegou (MV != oraculo com linha fantasma) ficou como teste.
- **Testes** (`mv.test.ts`, 9 -> 17): 8 unit (fake com `existingTables` e
  chaves por coluna) cobrindo o shape das queries das 3 MVs, params, ordem de
  REPAIRABLE_MVS, casos MV-ausente / hora sem eventos / hora sem push; 9
  integracao reais (ClickHouse+Postgres locais, banco proprio
  `universe_test_mv`, DDLs lidos do repo — valida que os arquivos aplicam
  limpos) — para as novas MVs: MV == oraculo, incremental a cada INSERT, e o
  adversarial de stars duplicadas em reparo (3 != oraculo 2) restaurado pela
  compensacao com as tres MVs == oraculo.

## Por quê

mv_repo_stars alimenta a lente Impacto (tamanho do planeta) e a regra do
"repo mais popular" da atribuicao (ADR-atribuicao-de-linguagem, fase 3);
mv_dev_language_monthly e a materia-prima da lente Linguagem (galaxia). Sem
elas, L3 (GU-107) e L4 nao tem de onde ler. A compensacao estendida e
obrigatoria pelo contrato de GU-105 ("Nova MV sobre events_raw deve herdar o
mesmo padrao de compensacao") — sem ela, o reparo de hora do loader
duplicaria stars e commits de linguagem em silencio.

## Criterio -> evidencia

| # | Criterio de aceite | Evidencia | Resultado |
|---|---|---|---|
| 1 | mv_repo_stars agrega WatchEvent por repo_id (stars) e ForkEvent por repo_id | `mv_repo_stars.sql`; teste integracao "MV == agregacao direta" — repos 10 {2,1}, 20 {1,0}, 30 {0,1}, PushEvent do repo 40 ausente | PASS |
| 2 | mv_dev_language_monthly agrega commits por (actor_id, repo_id, mes) — resolucao em L4 via join com repo_languages | `mv_dev_language_monthly.sql`; teste integracao "MV == agregacao direta" — 4 grupos exatos, soma de distinct_size por grupo (3+2=5), WatchEvent excluido | PASS |
| 3 | mv_repo_stars: SummingMergeTree ORDER BY (repo_id) | DDL literal; aplicado no dev + `SHOW CREATE TABLE` confirma engine/ORDER BY; leitura consolidada com sum()+GROUP BY no teste | PASS |
| 4 | mv_dev_language_monthly: SummingMergeTree ORDER BY (actor_id, repo_id, month) | DDL literal; idem (aplicado no dev); teste da virada de mes (202605 -> 202606) em grupos distintos | PASS |
| 5 | Documentado por que chaveia por repo_id e nao por language | Secao "POR QUE CHAVEAR POR repo_id" no DDL + cabecalho do teste + esta evidencia — ADR-atribuicao-de-linguagem citado | PASS |
| 6 | Teste de consistencia contra agregacao direta | 9 testes de integracao comparam MV vs oraculo (SELECT direto sobre events_raw), inclusive apos reparo+compensacao nas 3 MVs | PASS |

`task.verify` (`pnpm --filter @gu/pipeline test src/aggregate/mv.test.ts`):
17/17 PASS. `pnpm -r typecheck` 5/5, `pnpm lint` limpo, `pnpm -r test` 401
verdes (schema 294 + pipeline 107 — 8 novos do GU-106) — nada quebrou.

## Decisoes nao obvias

**A compensacao cresceu para as 3 MVs dentro da MESMA funcao que o loader ja
chama.** O DDL de GU-105 manda herdar o padrao; o loader nao mudou (uma linha,
mesma assinatura). O resultado evoluiu para `groupsByMv` + `mvsFound` (quais
MVs existem de fato no banco e quantos grupos cada uma recompôs) — a nota
honesta de MV ausente e por MV.

**Grupo de mv_repo_stars e o repo INTEIRO, sem dimensao de mes.** A MV soma
todos os Watch/ForkEvents da historia do repo; o reparo de uma hora apaga e
re-insere o grupo completo do repo (idempotente). As MVs com mes (commits,
language) usam `monthKey(hour)` — uma hora UTC nunca cruza fronteira de mes.

**O re-INSERT espelha o WHERE de evento da MV de origem.** Descoberto por
teste: sem `event_type = 'PushEvent'` (e `IN ('WatchEvent','ForkEvent')` para
stars), a recomposicao fabricava linhas que a MV jamais produziria — ator com
so WatchEvents ganhava (actor, month, commits=0). O DELETE apaga e o re-INSERT
devolve exatamente o que a definicao da MV computaria; sem isso, "MV ==
oraculo" era falso pos-reparo (o oraculo filtra evento, a reposicao nao).

**Nota honesta sobre stars (limite do schema atual, aceito e documentado):**
o GH Archive emite WatchEvent tambem em unstar (payload.action =
'deactivated'); events_raw (GU-101) nao tem coluna de action, entao um unstar
aparece como star — superestimativa local, registrada no DDL e nesta
evidencia. Filtrar exigiria coluna nova no parser + schema (fora do escopo;
candidato a follow-up quando a metrica de stars virar gate).

**Achado fora do escopo desta task, herdado de GU-105 e agora corrigido:**
`loader.test.ts` roda a integracao no ClickHouse DEFAULT (nao isolado) e seu
afterAll limpava so events_raw — cada run da suite completa deixava grupos
orfaos nas MVs do dev (medido: 6 linhas em mv_dev_commits_monthly, atores
9000000000+ envoltos em UInt32, hora 2026-07-30-14). Mesma classe de defeito
que o GU-105 corrigiu no orchestrator.test.ts. Adicionado `CLEANUP_MV_SQL`
(3 MVs, por actor_id/repo_id) antes dos cleanups de events_raw no
beforeAll/afterAll. Dev medido limpo (0/0/0/0) apos a suite completa.

**O orchestrator.test.ts (GU-104) ganhou o mesmo tratamento:** o
`CLEANUP_MV_SQL` virou lista de 3 comandos (uma MV por dimensao de chave) —
sem isso, as 2 MVs novas acumulariam orfaos no dev a cada run (o teste mede
agora 0/0/0/0 apos run).

## Nao-objetivos (escopo preservado)

- Nenhuma mudanca em `packages/schema` (contrato intocado; TILE_SCHEMA_VERSION
  nao existe para MVs).
- Nao foi criada coluna de payload.action (limite do schema, documentado).
- Nao foi alterada a definicao das MVs para incluir POPULATE ou TTL — o
  backfill (GU-1203) alimenta por ingestao, arquivo por arquivo.
- `mv_dev_totals` (GU-107) NAO foi tocado — ele deriva de
  mv_dev_commits_monthly e mv_repo_stars, que agora existem.

## Arquivos

```
infra/clickhouse/mv_dev_language_monthly.sql     (GU-106 — deliverable)
infra/clickhouse/mv_repo_stars.sql               (GU-106 — deliverable)
packages/pipeline/src/aggregate/mv.ts            (compensacao das 3 MVs)
packages/pipeline/src/aggregate/mv.test.ts       (9 -> 17 testes)
docs/progress/github-universe/GU-106/{summary.md, commands.txt}
```

Alterados (fora do filesHint, classe de defeito de GU-105):

```
packages/pipeline/src/ingest/loader.ts           (comentario do call site + cabecalho)
packages/pipeline/src/ingest/loader.test.ts      (CLEANUP_MV_SQL: 3 MVs, default DB)
packages/pipeline/src/ingest/orchestrator.test.ts (CLEANUP_MV_SQL: 3 MVs, default DB)
work/tasks.yaml                                  (GU-106 DONE)
work/progress.md                                 (entrada GU-106, contador L1 6/8)
```

## Desbloqueia

GU-107 (mv_dev_totals deriva de mv_dev_commits_monthly + mv_repo_stars) e a
resolucao de linguagem L4 (join de mv_dev_language_monthly com repo_languages).
