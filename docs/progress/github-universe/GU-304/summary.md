# GU-304 — Sync de repos, orgs e metricas mensais

**Data:** 2026-08-12 · **Agent:** data-engineer (retomada de sessao interrompida) · **Status:** DONE

## O que foi feito

Sessao anterior deixou a implementacao pronta mas SEM commit, SEM evidencia e SEM status
(lacuna de bookkeeping percebida na retomada). Esta sessao: revisou os 3 syncs, corrigiu
6 bugs em testes e 1 codigo morto, validou contra o stack real, escreveu evidencia e fechou.

### 1. `sync-repos.ts` — planetas (SDD Secao 2/14)

- Fonte: `mv_repo_stars` (GU-106) por keyset cursor na PK; nomes via `argMaxMerge` de
  `mv_repo_commits_monthly` (GU-201); linguagem do cache `repo_languages`; owner por
  lookup do LOGIN (prefixo do full_name) em `devs`, pagina a pagina.
- **Orbita deterministica (aceites #2/#3):** `orbitParams(repoId)` e pura funcao do id via
  FNV-1a 64 bits sobre o decimal (`eccentricity = 0.05 + high*0.15`, `radius = 10 + low*40`,
  `speed = 1.5/sqrt(radius)` — SDD Secao 14 literal). Mesmo id = mesma orbita entre builds;
  o rerun de integracao prova `after.rows == before.rows`.
- Stage PERSISTENTE por `scan_id` (mesmo desenho do GU-303, migration 007):
  `repos_sync_stage` + `repos_sync_unresolved` (auditoria, regra 6). Upsert atomico so no
  commit do scan completo; sem mark (fonte cumulativa — stars/forks nao decrescem).
- `owner_ausente`/`sem_nome` viram `repos_sync_unresolved`, nunca owner inventado.
- Contagens em `pipeline_runs` incl. a nova coluna `unresolved` (migration 007).

### 2. `sync-orgs.ts` — constelacoes (SDD Secao 2)

- Fonte: UMA query agregada no ClickHouse sobre o slice MemberEvent (`GROUP BY org_id`,
  `argMax(splitByChar('/', repo_name)[1], created_at)` = login corrente, `groupUniqArray`
  de membros) consumida via `stream()` com backpressure — paginacao por keyset nao fazia
  sentido (org_id nao participa da ordering key; re-varreria o slice por pagina).
- Orgs sao 'usuarios' no modelo GitHub: neste sync entram em `devs` (DO NOTHING se ja
  existem com metricas reais do GU-303; defaults 0, nunca metrica inventada) — sem isso os
  maiores planetas (repos de org) ficariam sem estrela dona.
- `org_members` cresce por upsert idempotente, NUNCA decai (remocao nao e distinguivel na
  fonte); membro fora de devs vira contagem `unresolved` + log (converge no run seguinte).

### 3. `sync-metrics.ts` — dev_metrics_monthly (janela rolante)

- Fonte: `mv_dev_commits_monthly` com leitura consolidada `sum(commits)` + `GROUP BY`
  (SummingMergeTree) e keyset de 2 colunas `(actor_id, month)`.
- Janela `[ref-12, ref]` (13 meses = as 13 particoes da migration 005); `ref` vem do relogio
  do proprio ClickHouse (`toYYYYMM(now())`) — uma unica fonte de verdade, calculada uma vez.
- SEM stage: por construcao convergente — cada pagina e upsert por `(dev_id, month)` e todo
  run completo reescreve a janela inteira; crash no meio converge na re-execucao.
- Rotacao `rotate_dev_metrics_monthly(p_ref)` na migration 005 via `SELECT * FROM`, so ao
  fim do run completo (DROP PARTITION, nunca DELETE). Provado na integracao: 14o mes cai,
  sobram 13 particoes.

### 4. CLI

`pnpm pipeline sync-universe` — ordem `orgs -> repos -> metrics`: o sync de repos resolve
owner por login em `devs`, e orgs entram em `devs` por este sync (o sync-devs GU-303 roda
antes para os devs de pessoa existirem). Reusa `parseSyncDevsArgs` (page-size).

### 5. Migration `007_sync_repos_orgs.sql`

`repos_sync_stage`, `repos_sync_unresolved` (PK por scan_id) + `pipeline_runs.unresolved
BIGINT NOT NULL DEFAULT 0`. SQL estrito, runner forward-only do GU-203.

## Mapeamento criterio → evidencia

| Criterio | Onde | Prova |
|---|---|---|
| 1. Repos de mv_repo_stars + repo_languages, owner_dev_id resolvido | sync-repos.ts + integracao | repo de org (acme, owner 500) + repo de pessoa (alice, 101) + language 'Go' do cache |
| 2. Orbita deterministica por repo_id (SDD Sec 14) | `orbitParams` (FNV-1a) | teste unit dos 3 parametros vs SDD; integracao confere orbita gravada = funcao pura |
| 3. Mesmo repo_id, mesma orbita entre builds | rerun de integracao | `after.rows == before.rows` (2 repos, 0 inseridos, 2 atualizados) |
| 4. Orgs + org_members de MemberEvent | sync-orgs.ts + integracao | org vira dev (honesto, defaults 0), pares (org, membro) com FK valida |
| 5. dev_metrics_monthly so os 12 meses rolantes | janela `[ref-12, ref]` | integracao: 13 linhas alice + 1 bob; 14o mes excluido |
| 6. Rotacao de particoes ao fim do sync | `ROTATE_SQL` + integration | DROP PARTITION do 14o mes provado; 13 particoes restantes |

## Bugs encontrados e corrigidos NESTA sessao (todos em testes, 1 codigo morto)

1. `sync-metrics.test.ts`: `metricsWindowStartMonth(100001)` era input VALIDO (ano 1000,
   mes 1) — caso invalido trocado por `202600`.
2. `sync-metrics.test.ts`: chave do fake errada (`2026-05-01` vs `2025-07-01` de
   `monthKeyToFirstDay(202507)`) — o teste teria passado com o codigo errado de conversao.
3. `sync-repos.test.ts`: eventos carregavam `repo_name` generico `owner/repo_N`; o MV
   devolvia esse nome e o prefixo `owner` nao existia em devs → 4 unresolved em vez de 2.
   Helpers ganharam param `repoName` (`acme/tool`, `alice/kit`, `ghost/legacy`). Confirmado
   por probe contra o ClickHouse real antes do fix.
4. `sync-metrics.test.ts` integracao: bob NUNCA era inserido (`id % 50` com 14 eventos)
   — push incondicional no mes corrente.
5. `sync-repos.test.ts`: `stars`/`forks` INT do Postgres voltam como numeric, nao string.
6. `sync-repos.ts:220`: `ownerLogin` computado e nunca usado em `normalizeRepoRow` (morto).
7. `migrate.test.ts`/`coverage.test.ts`: contratos atualizados para a migration 007
   (coluna `unresolved` em pipeline_runs; lista de migrations 6→7).

## Verificacao

- `pnpm -r typecheck` 5/5 · `pnpm lint` limpo (0 problemas).
- **`pnpm -r test --no-cache --maxWorkers=1`: 601/601** — schema 307 + pipeline 294,
  incl. integracao ClickHouse+Postgres reais (syncs 48/48: 6 unit suites + integracao).
- CLI: rodada completa `pnpm pipeline sync-universe` NO dev NAO foi executada (varredura
  real de ~7M grupos no dev; coberto por testes de integracao que exercitam o mesmo caminho
  contra CH/PG reais).
- Flakiness pre-existente registrada: sob paralelismo cheio o vitest derruba `beforeAll`
  (60s) das suites de integracao quando o Docker daemon esta carregado (mesmo padrao medido
  em GU-107/109/204/303). Sequencial e runs isolados: 100% verde. Nao e regressao.

## Desvios e notas ambientais

- **Portas locais remapeadas em `infra/docker/.env` (gitignored, contrato intocado):**
  Postgres 5433→5434, MinIO 9000/9001→9010/9011 — o stack do InsightFlow (outro projeto)
  ocupa 5433/9000/9001 nesta maquina. `.env.example` intacto.
- Verificacao roda com `POSTGRES_PORT=5434`.
- `pnpm -r test` com `--maxWorkers=1` e o registro verde de suite cheia; o contador oficial
  novo: **schema 307 + pipeline 294 = 601**.