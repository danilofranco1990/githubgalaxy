# GU-203 — Migrations iniciais — repo_languages, pipeline_runs e tile_manifest

- **Agent**: `data-engineer` (declarado em `task.agent`; nao ha agent em `.claude/agents/` — usado o subagent `data-engineer` do ambiente, registrado conforme a regra do skill)
- **Executado em**: 2026-07-31
- **Camada**: L2 — Linguagem
- **DependsOn**: GU-007 (DONE)

## O que foi feito

1. `infra/postgres/migrations/001_initial.sql` — cria `repo_languages`,
   `pipeline_runs` e `tile_manifest` (donas do Postgres segundo o
   ADR-divisao-de-armazenamento: serving curado / mutavel / relacional).
2. `packages/pipeline/src/db/migrate.ts` — runner de migrations forward-only e
   idempotente com tabela de controle `schema_migrations`, exposto como CLI
   (`pnpm --filter @gu/pipeline migrate:up` via `tsx`) e como funcoes puras
   (`runMigrations`, `listMigrations`, `pgConfigFromEnv`, `defaultMigrationsDir`)
   para consumo do teste e das tasks futuras (GU-103, GU-204, GU-605).
3. `packages/pipeline/src/db/migrate.test.ts` — 3 testes de integracao contra
   Postgres real (banco temporario `universe_test`), com skip explicito se o
   Postgres nao estiver acessivel.
4. `packages/pipeline/package.json` — deps `pg` (+ `@types/pg`), devDep `tsx`
   (mesmo range do schema), script `"migrate:up": "tsx src/db/migrate.ts"`.

## Por quê

`repo_languages` e o cache permanente de linguagem definido no
ADR-atribuicao-de-linguagem (a API REST do GitHub nao entra no GH Archive; a
linguagem do repo so existe aqui). `pipeline_runs` e o checkpoint retomavel de
GU-103 e o log de etapas de GU-605 — sem ele, reprocessar a hora 90.000 de
130.000 comeca do zero. `tile_manifest` e o indice do octree servido do R2.
Nenhuma das tres tem home no ClickHouse (nenhuma e agregacao de evento).

## Criterio → evidencia

| # | Criterio de aceite | Evidencia | Resultado |
|---|---|---|---|
| 1 | `infra/postgres/migrations/001_initial.sql` cria as 3 tabelas | `migrate:up` aplica `001_initial.sql`; `docker exec universe-postgres psql -c "\dt"` mostra as 3 tabelas + `schema_migrations` | PASS |
| 2 | `repo_languages`: repo_id BIGINT PK, repo_name TEXT UNIQUE, language TEXT NULL, topics TEXT[] NULL, resolved_at TIMESTAMPTZ, http_status SMALLINT | Teste "creates the three tables with the acceptance contract columns and indexes" — information_schema coluna a coluna (6/6 tipos e nulabilidade conferem) | PASS |
| 3 | `language` NULL com `resolved_at` preenchido = 'resolvido sem linguagem' ou 'inacessivel', distinguido por http_status | Contrato: `resolved_at TIMESTAMPTZ NOT NULL` + `http_status SMALLINT NOT NULL` — a linha so existe apos a tentativa de API; o status desambigua 200-vazio de 404/451. Testado no teste de contrato | PASS |
| 4 | `topics` guarda os topicos da mesma resposta da API (insumo das nebulosas, sem request adicional) | Coluna `topics TEXT[]` presente (data_type ARRAY, nullable) no teste de contrato | PASS |
| 5 | `pipeline_runs`: run_id, stage, target ('2015-03-01-14'), status, rows, started_at, finished_at, error — checkpoint de GU-103 e log de GU-605 | 8/8 colunas conferidas no teste de contrato. `UNIQUE (stage, target)` — ver Decisoes | PASS |
| 6 | `tile_manifest`: tile_id, version, depth, bbox, star_count, etag, s3_path | 7/7 colunas conferidas no teste de contrato | PASS |
| 7 | Indice em `repo_languages(resolved_at)` e em `pipeline_runs(stage, target)` | `pg_indexes` confere os 7 indices (3 pkey + 3 uidx + resolved_at_idx); `pipeline_runs_stage_target_uidx` e `repo_languages_resolved_at_idx` presentes | PASS |
| 8 | Runner forward-only, idempotente, com tabela de controle `schema_migrations` | `schema_migrations(version PK, name, applied_at)` criada pelo runner; 2o `migrate:up` real: `skipped 001_initial.sql`, exit 0 | PASS |
| 9 | Teste: aplicar migrations duas vezes seguidas nao falha | Teste "applies the repo migrations twice without failing" — 2a aplicacao `applied: []`, `skipped` = 1a aplicacao; PLUS: teste de rollback (migration com erro sintatico nao e registrada e e aplicada no run seguinte) | PASS |

`task.verify` (`pnpm --filter @gu/pipeline migrate:up` + `pnpm --filter @gu/pipeline
test src/db/migrate.test.ts`): PASS — `commands.txt` §1–2. Suite completa:
`pnpm -r test` 317 verdes (294 schema + 23 pipeline).

## Decisoes nao obvias

- **`UNIQUE (stage, target)` em `pipeline_runs`, nao indice simples.** O
  acceptance pede "indice"; UNIQUE e um indice e adiciona a semantica que o
  checkpoint precisa: reprocessar a mesma hora NAO duplica linha (P0) — GU-103
  faz upsert na linha existente. Sem UNIQUE, dois runs da mesma hora
  coexistiriam e a retomada nao teria linha unica para atualizar.
- **SQL estrito, sem `CREATE TABLE IF NOT EXISTS`.** A idempotencia e
  responsabilidade do runner via `schema_migrations` (cada arquivo roda exatamente
  uma vez, em transacao). `IF NOT EXISTS` mascararia drift entre o migration e um
  DDL manual — o erro que o projeto mais teme (divergencia silenciosa).
- **Uma transacao por migration** (`BEGIN`/`COMMIT`, `ROLLBACK` em falha) em
  conexao dedicada do pool — `pool.query` nao garante a mesma conexao entre
  chamadas. Falhou: a version NAO e registrada e o erro aborta o CLI com
  `exit 1` (nada de engolir). A retomada re-tenta so a migration pendente
  (testado).
- **Diretorio de migrations resolvido por `import.meta.url`** (`defaultMigrationsDir`),
  nunca por `INIT_CWD`/`cwd` — medido no GU-006: `INIT_CWD` e **undefined** no
  pnpm 10.32.1, e o cwd sob `pnpm --filter` e o pacote. `../../../..` a partir
  de `src/db/` cai na raiz do monorepo; o teste usa o mesmo helper.
- **`bbox REAL[]` com `CHECK (cardinality(bbox) = 6)`** — AABB de 3 eixos
  (minX..maxZ), coerente com `pos_x/y/z REAL` da tabela `devs` (GU-301). O CHECK
  impede bbox com aridade errada de virar indice espacial corrompido em silencio.
- **`resolved_at` e `http_status` NOT NULL** — a linha de `repo_languages` so
  existe apos a tentativa de API (GU-204 grava 200/404/451/403); nao ha estado
  "pendente" (a fila vive fora do Postgres). `language` e `topics` ficam NULL
  como pede o acceptance.
- **`run_id BIGINT GENERATED ALWAYS AS IDENTITY`** — id sequencial de auditoria;
  a chave de negocio do checkpoint e `(stage, target)`, o run_id e so log.
- **Config por env com defaults do compose** (`PGHOST=localhost, PGPORT=5432,
  PGUSER=postgres, PGPASSWORD=postgres, PGDATABASE=universe`); `PGPORT` invalido
  lanca `RangeError` (mesmo estilo do downloader). Nenhuma credencial commitada.
- **CLI guardado por comparacao de `process.argv[1]` com `fileURLToPath(import.meta.url)`**
  — importar `migrate.ts` de um teste nao dispara `main()`. Saida: `applied`/
  `skipped` por arquivo + resumo (nada de corte silencioso).

## Divergencias registradas

- **filesHint vs acceptance (nota da propria task):** o filesHint diz
  `001_repo_languages.sql`; o acceptance (o contrato) diz `001_initial.sql`.
  Segui o acceptance. O filesHint tambem nao lista `migrate.test.ts`, exigido
  pelo acceptance #9 e pelo `task.verify`.
- **Desvio de ambiente, fora do escopo, resolvido para o verify rodar de
  verdade:** um servico PostgreSQL 16 nativo do Windows
  (`postgresql-x64-16`, data dir `C:\Program Files\PostgreSQL\16\data`,
  StartMode Auto) tomou a porta 5432 — `localhost:5432` servia os bancos de
  OUTRO projeto (erp_omie, sap_business_one, totvs_protheus, ...) e o container
  `universe-postgres` ficava inalcancavel (erro `3D000: banco "universe" nao
  existe` no primeiro `migrate:up`). Diagnosticado por probe: IP do container
  (172.19.0.2) inalcancavel do host, restart do container nao muda o
  roteamento. O servico foi **parado** (elevacao UAC aprovada) e o verify rodou
  contra o container real (store certo do compose GU-007). O servico segue
  PARADO — religar com `net start postgresql-x64-16` (admin) se outro projeto
  precisar; o re-run do verify exige a 5432 livre. Recomendacao: mudar o
  StartMode para Manual ou mover o servico local para outra porta, senao o
  conflito volta no proximo boot.

## Nao-objetivos respeitados

- Nao toquei em GU-103/204/605 (so as tabelas + runner + teste).
- Nao toquei em infra/clickhouse, infra/docker (o compose nao foi alterado — o
  problema era o servico do Windows, nao o compose), packages/schema, apps/*.
- Nenhum limiar de classificacao, nenhum `apps/api`, nenhum comentario em codigo.

## Limites conhecidos

- `schema_migrations` nao tem lock de concorrencia entre dois runners simultaneos
  (INSERT com PK `version` faz o perdedor falhar apos o vencedor commitar).
  Irrelevante para build local de um unico processo; documentado para GU-1203 se
  um dia houver paralelismo.
- O teste real contra Postgres e o unico teste do repo que depende de servico
  externo — skip via `describe.skipIf` se o Postgres nao estiver acessivel
  (registrado no summary do vitest).
- `migrate:up` valida `PGPORT` mas nao pre-valida `PGHOST`/senha — erros de
  conexao aparecem como falha do run com exit 1 (nada e engolido).
