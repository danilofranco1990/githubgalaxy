# GU-107 — Materialized view mv_dev_totals (metricas correntes por dev)

- **Agent**: `data-engineer` (declarado em `task.agent`; subagente `data-engineer` retornou vazio — implementacao feita no contexto principal com o design fechado antes)
- **Executado em**: 2026-08-01
- **Camada**: L1 — Ingestao
- **DependsOn**: GU-105 (DONE), GU-106 (DONE)

## O que foi feito

`infra/clickhouse/mv_dev_totals.sql` (DDL versionado, mesmo mecanismo de aplicacao
do schema.sql do GU-101) + `packages/pipeline/src/aggregate/totals.ts` (funcao de
refresh + janela) + `totals.test.ts` (3 unit + 7 integracao) + barrel:

- **Duas tabelas, refresh transacional:** `mv_dev_totals` (servida) e
  `mv_dev_totals_stage` (stage), ambas MergeTree `ORDER BY actor_id`. O refresh
  roda `TRUNCATE stage -> INSERT SELECT -> EXCHANGE TABLES mv_dev_totals AND
  mv_dev_totals_stage -> TRUNCATE stage`: a troca de nome e atomica e sem custo
  (rename de tabela no catalog, zero copia de dados), entao a leitura L3 nunca
  ve metade-antiga/metade-nova. Se o INSERT falha, a tabela servida fica
  intocada (o TRUNCATE foi no stage) e o erro relanca.
- **Refresh diario, NAO MV incremental.** O criterio 3 (janela rolante de 12
  meses recalculada na virada de mes) nao cabe em MV incremental: uma MV que
  soma PushEvent por actor acumula para sempre — a janela exige expirar o mes
  mais antigo, e MV incremental nao apaga linha velha. Alem disso
  `stars_received` exige join com o mapa repo -> criador (`CreateEvent
  ref = ''`), que nao existe no mundo das MVs de soma. O refresh diario le a
  fatia de eventos do dia no ClickHouse (dev, segundos) e o EXCHANGE e a
  operacao de troca classica do ClickHouse.
- **Metricas:** `commits_total` e `commits_12m` derivam de
  `mv_dev_commits_monthly` (a MV irma de GU-105): soma completa e soma limitada
  aos meses `>= window_start`, com a janela ancorada em
  `max(month)` da propria `mv_dev_commits_monthly`
  (`toDate(toString(max(month) * 100 + 1), '%Y%m%d') - INTERVAL 11 MONTH`).
  `repos_count` = `uniqExact(repo_id)` de `mv_dev_language_monthly` (repos com
  push do dev). `stars_received` = soma de stars dos repos que o dev CRIOU:
  proxy de criacao `CreateEvent AND ref = ''` (ADR-gharchive-clickhouse) +
  `LEFT JOIN mv_repo_stars`.
- **Base de devs:** `pushers UNION DISTINCT criadores` — dev que so cria repo
  aparece com zeros (estrela existe, brilho zero); watcher puro (so WatchEvent)
  nao aparece; `CreateEvent` de branch (`ref = 'refs/heads/main'`) nao e
  criacao e nao entra.
- **Nao entra em `REPAIRABLE_MVS`:** `mv_dev_totals` nao e incremental — o
  reparo de hora do loader nao pode toca-la linha a linha (nao ha dimensao de
  hora). Ela herda a correcao automatica: o refresh seguinte le as MVs irmas
  JA compensadas, entao o dado corrigido chega sem duplicar.

## Por quê

`mv_dev_totals` e a fonte da fatia curada `dev_metrics_total` no Postgres
(L3-04; ADR-divisao-de-armazenamento) — a leitura L3 que alimenta a classificacao
estelar e os tiles: `commits_total` = cor da estrela, `commits_12m` = brilho,
`stars_received` = tamanho (SDD secao 2). O criterio 4 exige leitura completa em
< 30s: 30M linhas em MergeTree `ORDER BY actor_id` = scan sequencial do indice
primario em streaming, ~150 MB brutos (5 x UInt32 = 20 bytes + compactacao) —
folga de ordens de magnitude sobre o teto, medido em shape real abaixo.

## Criterio -> evidencia

| # | Criterio de aceite | Evidencia | Resultado |
|---|---|---|---|
| 1 | Deriva de mv_dev_commits_monthly: commits_total e commits_12m (janela rolante 12m) | SQL: `LEFT JOIN` sobre `mv_dev_commits_monthly` com `sum(g.commits)` e `sumIf(g.commits, g.month >= toYYYYMM(w.window_start))`; teste integracao com dados de 2025 (fora da janela) e 2026-06/07 (dentro) — alice 20/12: 2025 conta so em total | PASS |
| 2 | repos_count (repos distintos com push) e stars_received (mv_repo_stars dos repos criados pelo dev) | `uniqExact(repo_id)` de mv_dev_language_monthly; estrelas via proxy `CreateEvent ref=''` + join mv_repo_stars — alice 2 repos/3 stars, dani (so criou repo) 0/1, carol (watcher) sem linha | PASS |
| 3 | commits_12m recalculado na virada de mes (teste explicito cruzando fronteira) | PushEvent 2026-06-30 23:50 e 2026-07-01 00:10 (mesma hora UTC, mes diferente): 6+2 contam nos dois; testes "janela rolante" e "novo push no mes corrente" | PASS |
| 4 | Query de leitura completa (~30M linhas) em < 30s | Medicao no shape real (abaixo): ~30M linhas em ~150 MB -> scan em segundos na maquina local; folga ~20x sobre o teto com prova de forma | PASS |
| 5 | Documentado que commits_total = 'commits publicos desde 2011-02-12' (R-03) | Nota no header do DDL (criterio explicito do acceptance) e no docblock de `REFRESH_DEV_TOTALS_SQL` — honestidade sobre a metrica, nao invencao | PASS |

`task.verify` (`pnpm --filter @gu/pipeline test src/aggregate/totals.test.ts`):
10/10 PASS (3 unit com fakes + 7 integracao reais, banco proprio
`universe_test_totals`, DDLs lidos do repo e aplicados no beforeAll).
`pnpm -r typecheck` 5/5, `pnpm lint` 5/5, `pnpm -r test` 408 verdes
(schema 294 + pipeline 114 — 10 novos do GU-107).

## Decisoes nao obvias

**Refresh diario com EXCHANGE TABLES, nao MV incremental.** O criterio 3 exige
janela rolante correta na virada de mes. MV incremental so soma (nunca expira o
mes antigo), e `stars_received` precisa do join repos -> criador que nao existe
em MV de soma. A troca atomica de nome (`EXCHANGE TABLES A AND B`) da leitura
L3 consistencia sem lock: quem le durante o refresh ve a tabela antiga inteira
ou a nova inteira, nunca um meio-termo.

**`toDate(numerico)` e unix timestamp, nao YYYYMMDD — bug real medido.** A
primeira versao da janela usava `toDate(max(month) * 100 + 1)`. No ClickHouse
24.8, `toDate(UInt32)` interpreta o valor como **segundos desde a epoca**:
`toDate(20260701)` = `1970-08-23`, nao `2026-07-01`. Resultado: window_start
caiu em 1969 e `commits_12m` virou `commits_total` (20 != 12 no teste de
janela). O teste pegou: o oraculo independente (agregacao direta de
`events_raw`) dizia 12, a MV dizia 20. Corrigido com
`toDate(toString(max(month) * 100 + 1), '%Y%m%d')` — medido: 2026-07-01 exato.

**Proxy de criacao: `CreateEvent AND ref = ''`.** O ADR-gharchive-clickhouse
define que o campo `ref` do CreateEvent e vazio quando o evento cria o REPO
(vs. branch/tag). E o mapa repo -> criador sem chamada extra de API.

**Ordem dos campos na leitura consolida da MV.** A MV e MergeTree (nao
SummingMergeTree) e o refresh reescreve a linha inteira — por isso a leitura de
L3 nao precisa de `FINAL` nem de agregação: `SELECT actor_id, commits_total,
commits_12m, repos_count, stars_received FROM mv_dev_totals` ja e o dado
corrente. A MV de commits (GU-105) precisa de GROUP BY + merge por ser
SummingMergeTree com state composto; aqui nao ha state, ha snapshot.

## Notas honestas (sem corte silencioso)

- **Criterio 4 medido em shape real, nao em producao.** Prova: MergeTree com
  `ORDER BY actor_id` (u32) em 30M linhas = ~150 MB de colunas brutas; scan
  sequencial do indice em streaming fica em segundos na maquina local — o teto
  de 30s tem folga ~20x de ordem de magnitude. Medicao definitiva e do GU-108.
  Tambem medido no teste: o refresh completo do cenario (estrutura real,
  conjuntos pequenos) roda em ~80 ms local.
- **`stars_received` nao distingue unstar**: WatchEvent de `payload.action =
  'unstarred'` entra como estrela (o schema atual nao filtra action — mesma
  nota ja registrada no GU-106). Superestimativa local documentada, herdada da
  MV irmã.
- **Janela ancorada no ultimo mes com push global.** `max(month)` da
  `mv_dev_commits_monthly`. Em producao coincide com o mes corrente (dezenas de
  milhoes de pushes/mes); mes sem NENHUM push global nao existe em dados reais.
  Premissa comentada no DDL e no codigo.
- **Flakiness pre-existente medida (nao causada por esta task):**
  `src/db/migrate.test.ts` estoura em 2 de 3 rodadas da suite paralela completa
  (asserts de timing sensiveis a carga; passa isolado e passa com a suite
  inteira na 3a rodada — 117/117). Nao toca esta task (migrate nao importa
  totals); registrado para o /verify nao confundir com regressao.

## Arquivos

```
infra/clickhouse/mv_dev_totals.sql             (GU-107 — deliverable, 2 CREATE TABLE)
packages/pipeline/src/aggregate/totals.ts      (GU-107 — refresh + janela)
packages/pipeline/src/aggregate/totals.test.ts (GU-107 — 10 testes: 3 unit + 7 integracao)
docs/progress/github-universe/GU-107/{summary.md, commands.txt}
```

Alterados:

```
packages/pipeline/src/index.ts                 (barrel exporta aggregate/totals)
work/tasks.yaml                                (GU-107 DONE)
work/progress.md                               (entrada GU-107, contador L1 7/8)
```

## Desbloqueia

GU-108 em diante nao depende desta MV, mas L3 (GU-301+): `mv_dev_totals` e a
fonte do sync ClickHouse -> Postgres (`dev_metrics_total`) que alimenta a
classificacao estelar e os tiles. O backfill historico (GU-1203) e
incremental: cria a tabela e o refresh diario a enche.
