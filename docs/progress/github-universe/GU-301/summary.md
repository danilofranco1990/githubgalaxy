# GU-301 — Migrations Postgres: devs, repos, orgs, org_members

**Data:** 2026-08-10 · **Agent:** data-engineer · **Status:** DONE

## O que

Migration `004_core_entities.sql` cria as quatro tabelas centrais do universo
curativo (Postgres — ADR-divisao-de-armazenamento, camada serving): `devs`
(estrelas), `repos` (planetas), `orgs` + `org_members` (constelacoes, SDD
Secao 2). Tests de contrato, dominio u32 e FKs estendidos em
`migrate.test.ts`.

## Criterio -> evidencia

| # | Criterio de aceite | Evidencia |
|---|---|---|
| 1 | Migration cria devs, repos, orgs, org_members | `004_core_entities.sql` linhas 46-102; teste `creates devs, repos, orgs and org_members...` (6/6 passed) |
| 2 | devs com dev_id PK (actor_id GH), login, name, avatar_url, galaxy_id, color_class, brightness_class, pos_xyz REAL, commits_total/12m, repos_count, stars_received, followers, updated_at | `004_core_entities.sql` L46-64; assert de colunas (bigint/text/real vs nullable) no teste |
| 3 | repos: repo_id BIGINT PK, name, owner_dev_id FK, language, stars, forks, orbit_radius/speed/eccentricity | `004_core_entities.sql` L69-79 |
| 4 | orgs/org_members modelam constelacoes (SDD Secao 2) | `orgs.central_dev_id` = no central (owner ou dev mais ativo); `org_members` = linhas da constelacao; `org_members_dev_id_idx` cobre o lookup "orgs de um dev" do GU-406 |
| 5 | Indices: devs(login) busca, devs(galaxy_id), repos(owner_dev_id) | `devs_login_uidx` (UNIQUE), `devs_galaxy_id_idx`, `repos_owner_dev_id_idx`; assert de 9 indices via pg_indexes |
| 6 | devs.dev_id cabe em u32 (CHECK > 0 AND <= 4294967295) | `devs_dev_id_u32_check`; teste prova: 4294967295 aceito, 0 e 4294967296 rejeitados com o nome da constraint |
| 7 | Teste de migration idempotente | Coberto pelo teste pre-existente `applies the repo migrations twice` (migrate.test.ts L54-73) — runner registra em schema_migrations e skip na 2a aplicacao; confirmado no banco real: 1a run `1 applied`, 2a `0 applied, 4 skipped` |

## Decisoes nao obvias

- **`dev_id` BIGINT, nao INT.** O proprio aceite exige CHECK <= 4294967295 e
  que 4294967295 seja armazenavel (o tile grava u32); INT (max 2^31-1) nao
  comporta o dominio u32 que o CHECK declara. Mesma logica em org_id.
- **`color_class`/`brightness_class` TEXT sem CHECK de valores.** O vocabulario
  vive em packages/schema/src/constants.ts e os limiares em classification.ts
  (regra inviolavel 2 — nunca segunda fonte de verdade).
- **Sem tabela de galaxias.** galaxy_id TEXT em devs e o nome da linguagem
  (sentinela 'unknown' no universo publicado, regra 7).
- **Nullables honestos por estagio do pipeline**: pos_* NULL ate o spatializer
  (L5); galaxy_id/classes NULL ate a classificacao (L4); name/avatar_url NULL
  ate a API resolver (mesma limitacao estrutural de repo_languages).
- **FKs sem ON DELETE CASCADE** (NO ACTION): opt-out e delecao explicita em
  ordem (regra 8), sem cascata silenciosa.
- **repos.name = "owner/repo"** (igual a repo_languages.repo_name, join direto;
  sem UNIQUE porque nome sem owner nao e unico).
- **repos.owner_dev_id NOT NULL**: repos de org tem o id da org (orgs sao
  "usuarios" no GitHub); GU-304 garante a sync — senao os maiores planetas
  ficariam sem estrela dona.

## Desvios do plano

- **Nome do arquivo: `004_core_entities.sql`, nao `002_core_entities.sql`** como
  escrito no aceite. 002 (GU-109) e 003 (GU-205) ja existem; o runner aplica
  em ordem lexica (GU-203). Registrado no header do arquivo e aqui.
- **1 linha em coverage.test.ts**: a expectativa hardcoded da lista de
  migrations (3 -> 4 entradas) — o proprio proposito da task; sem mudanca de
  comportamento.

## Fixes pos-execucao (auditoria do orquestrador)

1. **Locale-dependence do teste de FK** (medido no run `pnpm -r test` sem
   PGPORT): o Postgres nativo do Windows (porta 5432, sem UAC para parar) tem
   `lc_messages` pt_BR — `/foreign key constraint/` nunca casa com "viola
   restricao de chave estrangeira". Assert migrado para os NOMES das
   constraints (`repos_owner_dev_id_fkey`, etc.) — identificadores nunca sao
   localizados. O Postgres do compose fica na 5433 (infra/docker/.env, GU-109).
2. **Ordem de checagem das FKs em org_members**: com org E dev invalidos o
   Postgres dispara a FK de org primeiro; o teste de FK de dev agora cria o
   org 1 antes (insert deterministico).

## Verificacao (comandos e resultado resumido)

Ver `commands.txt`. Resumo: migrate:up real 2x (idempotencia), teste
migrate.test.ts 6/6, `pnpm -r typecheck` e `pnpm lint` 5/5, `pnpm -r test`
schema 307/307 + pipeline 200 passed/19 skipped.

## Limites conhecidos

- devs ~30M linhas, 16 colunas (metricas BIGINT); org_members pode chegar a
  centenas de milhoes — PK composta + indice por dev_id cobrem os dois
  sentidos de lookup.