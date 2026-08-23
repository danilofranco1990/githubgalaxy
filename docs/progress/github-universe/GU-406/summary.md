# GU-406 — Agregacao de constelacoes (organizacoes) com recorte por relevancia

**Data:** 2026-08-14 · **Agent:** data-engineer · **Evidencia:** `docs/progress/github-universe/GU-406/`

## O que

`packages/pipeline/src/classify/constellations.ts` (L4-06): deriva as constelacoes
(SDD Secao 2) a partir de `org_members` (GU-304) + `devs` (GU-303/GU-402), calcula por
org o total de membros, a soma de commits dos membros, o no central (membro com mais
commits **nos repos da org**) e o centroide (media das posicoes dos membros), recorta
as top N orgs (default 2000) por soma de commits e persiste em `constellations`
(migration 013) — a fonte do writer do manifest (GU-604), que ja tem o contrato
`ManifestConstellationSchema` em `packages/schema/src/manifest.ts`.

CLI `pnpm pipeline classify-constellations [--page-size N] [--top-n N]`.

## Por que / decisoes

1. **Keyset composto `(org_id, dev_id)` no pass 1** (lição medida do GU-402): cursor de
   coluna unica LOOPARIA em org com membros suficientes para encher a pagina.
2. **Pass 1 so acumula o ranking** (memberCount + totalCommits por org — ~24 bytes/org,
   5M orgs cabem na memoria); centroide/galaxia/central so sao resolvidos para os top N
   (chunks de 500 orgs). Nao ha segunda varredura do universo.
3. **`total_commits` = soma de `devs.commits_total`** — "commits publicos desde
   2011-02-12" (regra inviolavel 7). No dev a metrica e 0 (formato novo do GH Archive,
   ADR-20260802) — honesto, nunca inventada; o desempate deterministico decide
   (`memberCount DESC, orgId ASC`).
4. **No central = membro com maior soma de commits NOS REPOS DA SUA org** (aceite #2,
   `repos.owner_dev_id = org_id` cruzado com `mv_dev_language_monthly` no ClickHouse,
   por chunk). Desempate: menor `dev_id`. **NULL quando nenhum membro tem commits > 0**
   na MV — no dev (MV vazia) todas as 50 ficam sem central, contadas no relatorio.
5. **Centroide = media dos membros COMPLETAMENTE posicionados; NULL se nenhum** — a
   espacializacao (L5) roda depois da L4, mesmo precedente das nebulosas (regra 7).
6. **Galaxia da constelacao = galaxia do no central** (a estrela central e para onde as
   linhas apontam); NULL quando central ausente ou sem galaxia — `galaxy_id` e OPCIONAL
   no manifest "melhor omitir do que adivinhar".
7. **id `con_<org_id>`**: org_id e a chave estavel (login renomeia — CLAUDE.md);
   nebulosas usam slug do nome porque topic nao renomeia, org renomeia.
8. **Recorte explicito e honesto (regra 6)**: top N por (commits DESC, membros DESC,
   orgId ASC), `cut = visto - incluido` no relatorio + `total_orgs` vs
   `constellations_included` ja validados pelo schema do manifest; orgs sem membros
   contadas (248 no dev); orgs fora do top N continuam no Postgres (aceite #4, ja era
   verdade — orgs/org_members/devs ficam la).
9. **Nenhum limiar no SQL** (regra 2): topN/pageSize/chunk moram no TS.
10. **Substituicao atomica** (DELETE + INSERT em transacao, na ordem do ranking),
    idempotente; `pipeline_runs` stage `classify-constellations` / target
    `constellations`, rows = constelacoes emitidas.
11. **Sem FK na tabela**: cache derivado recriado a cada run; FK criaria risco de ordem
    de exclusao com o opt-out (GU-404 exclui devs/orgs — as derivadas nascem limpas).

## Nao-objetivos

- Nao alimenta GU-1004 (lente Conselacao) diretamente — o manifest writer (GU-604) le
  a tabela `constellations`.
- Nao computa "intersecao de commits" literal (SDD descreve dimensao; o aceite #2 fixa
  o que calcular: membros, soma, centroide, no central).
- Nao resolve "owner do org" (o GitHub Archive nao carrega essa relacao; o aceite #2
  define o no central como o membro mais ativo nos repos da org).

## Mapeamento criterio -> evidencia

| Aceite | Evidencia |
|---|---|
| #1 constelacao = org, membros + commits | header de `constellations.ts` (D1-D3); integracao real (seed sintetico) |
| #2 membros, soma commits, centroide, no central | `assembleConstellation` + teste de integracao real (central via MV, centroide via posicoes) |
| #3 top N por soma de commits, default 2000 | `CONSTELLATION_TOP_N_DEFAULT` + `rankOrgs` + relatorio `cut` |
| #4 fora do top N continuam no Postgres | por construcao: nada e deletado de orgs/org_members/devs |
| #5 lente GU-1004 | tabela `constellations` e o contrato (id/name/galaxy_id/position/member_count/total_commits/central_dev_id) |
| #6 total vs incluidas no manifest | schema do manifest ja exige `total_orgs`/`constellations_included`; relatorio loga `359 com membros, 248 sem (total 607)` + `cut` |
| #7 teste org sintetica | testes de integracao: org com 3 membros em galaxias diferentes, central = membro com mais commits nos repos da org, centroide = media das posicoes; idempotencia (2 runs, mesmo resultado) |

## Suite

- `pnpm --filter @gu/pipeline test src/classify/constellations.test.ts` — **33/33**
  (puras + SQL shapes + fluxo com fakes + CLI + integracao real PG+CH).
- `pnpm -r typecheck` — 4/4 pacotes. `pnpm lint` — 4/4.
- Arquivos tocados isolados: 152/152 (coverage.test.ts com a lista de migrations
  atualizada para 013; nebulas/stars/galaxy/black-holes/opt-out intocados e verdes).
- CLI real (stack local): 359 memberships varridos, 50 constelacoes de 359 orgs
  (248 sem membros, 309 cortadas), 0 central/0 centroide/0 galaxia — todos honestos
  (MV vazia + L5 nao rodou), re-run idempotente, `pipeline_runs` done rows=50.

## Blocker ambiental registrado (nao e regressao)

A suite cheia (`pnpm -r test -- --maxWorkers=1`, 3 tentativas) abortou em todas com o
**crash do postmaster do compose** (`server process exited with exit code 2` +
`database system is in recovery mode`), em arquivos **nao tocados por esta task**
(mv.test.ts, reconcile, sync-orgs, sync-metrics, checkpoint, orchestrator, migrate).
Causa: host Windows com 3,9 GB livres de 31,9 GB — pressao de memoria derruba o
backend do PG dentro do VM do Docker (flakiness ambiental pre-existente documentada
em GU-107/109/204/303, hoje agravada). Antes do crash: 434 passed | 47 skipped.
Nao-regressao provada arquivo-a-arquivo (itens acima + migrate+checkpoint 15/15).
