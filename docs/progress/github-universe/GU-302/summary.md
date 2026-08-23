# GU-302 — Migration dev_metrics_monthly particionada por mes

**Data:** 2026-08-10 · **Agent:** data-engineer · **Status:** DONE

## O que

Migration `005_dev_metrics_monthly.sql` cria `dev_metrics_monthly`, tabela
particionada por RANGE (month) com historico mensal de commits por dev (12
meses rolantes + mes corrente = 13 particoes), e a funcao de rotacao
`rotate_dev_metrics_monthly(p_reference)` que prové as particoes faltantes da
janela e faz DROP PARTITION das mais antigas (nunca DELETE). Teste de
contrato/rotacao em `packages/pipeline/src/db/partitions.test.ts` (4 testes).

## Criterio -> evidencia

| # | Criterio de aceite | Evidencia |
|---|---|---|
| 1 | Tabela particionada por RANGE (month) | `005_dev_metrics_monthly.sql` L44-49 (`PARTITION BY RANGE (month)`); teste #1 prova `partstrat = 'r'` e particao key contem month |
| 2 | Colunas dev_id, month DATE, commits INT, PK (dev_id, month) | L44-49; teste #1 asserta bigint/date/integer/NO e unico indice `dev_metrics_monthly_pkey` |
| 3 | 13 particoes (12 rolantes + corrente) + funcao de rotacao | L60-120 (funcao), L122-124 (provisao inicial); banco real: 13 particoes 2025_08..2026_08; teste #3 |
| 4 | Rotacao por DROP PARTITION (nao DELETE) | L98-116 (`DROP TABLE %I` da particao); teste #6 confirma perda de dados so no mes dropado e intactos nos 13 restantes |
| 5 | Duplicacao do ClickHouse documentada | Header L9-14: point lookup do painel lateral (lentes Ascensao/Supernova) e carga OLTP vs GROUP BY do ClickHouse — ADR-divisao-de-armazenamento |
| 6 | Teste: 14 meses, rotacao, sobram 13 (owner: 12 contradizia a linha 3) | teste #6: particao manual do 14o mes + inserts em 14 meses + rotacao => `dropped=[mes -13]`, 13 particoes restantes, count=13, sum=1300; teste extra de janela deslizante (futuro +1) |

## Decisoes nao obvias

- **Janela de 13 resolvida pelo owner**: o aceite dizia "sobram 12" (linha 6)
  contradizendo "13 meses (12 rolantes + corrente)" (linha 3). Owner manteve
  13, coerente com o ADR-divisao-de-armazenamento. Resolucao registrada no
  header do SQL.
- **Provisao dentro da migration via chamada a funcao**: a logica de janela
  vive em um unico lugar (a funcao); `SELECT rotate_dev_metrics_monthly()` na
  migration cria as 13 iniciais. CREATE FUNCTION/TABLE/DROP sao transacionais
  — seguro dentro do runner.
- **Particoes descobertas no catalogo** (pg_inherits), nunca assumidas por
  nome — o nome so deriva o mes. Bounds com literais gerados por aritmetica
  de datas (`%I`/`%L` no format, sem interpolacao de entrada).
- **Sem FK para devs**: historico autonomo; FK nao e pedida e uma FK tornaria
  o opt-out (delecao de dev) dependente de ordem de delecao.
- **dev_id BIGINT** (consistencia com GU-301; driver pg devolve string).
- **Teste com banco proprio `universe_test_partitions`** — NUNCA o mesmo nome
  de outro arquivo (a regra dos comentarios de language-worker.test.ts:
  DROP/CREATE do mesmo nome em paralelo colide no pg_database_datname_index).
  Migrations rodam UMA vez no beforeAll; testes isolam estado de ROW com
  TRUNCATE (DDL por teste sob 4 suites em paralelo satura o catalogo e estoura
  timeouts — medido na execucao). Desvio de padrao registrado no cabecalho do
  arquivo.

## Desvios do plano

- **Nome do arquivo `005_dev_metrics_monthly.sql`, nao `003_...`** como no
  aceite: `003_language_coverage.sql` (GU-205) ja existe; runner e lexico
  (mesmo desvio do GU-301).
- `coverage.test.ts`: +1 linha na lista hardcoded de migrations (4 -> 5) — o
  proprio proposito da task (mesma justificativa do GU-301).
- Aceite #6 "sobram 12" -> 13 (decisao do owner, acima).

## Verificacao

`commands.txt` com saidas reais. Resumo: migrate:up 2x (applied 005 / 2a
idempotente 5 skipped); partitions.test.ts 4/4; `pnpm -r typecheck` e
`pnpm lint` 5/5; `pnpm -r test` verde (schema 307; pipeline 16 files / 204
passed / 19 skipped). Nota: a suite cheia, no momento da execucao do agent,
apresentou 4 timeouts em arquivos pre-existentes — reproduzida no orquestrador
logo em seguida ficou 100% verde (12s); a causa foi carga transitoria do
Docker daemon (testcontainers externos), nao as mudancas desta task (o teste
novo usa banco proprio).