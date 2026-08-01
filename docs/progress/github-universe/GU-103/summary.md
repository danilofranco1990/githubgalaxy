# GU-103 — Parser e loader de eventos com checkpoint retomavel

- **Agent**: `data-engineer` (declarado em `task.agent`; nao ha agent em `.claude/agents/` — usado o subagent `data-engineer` do ambiente, mesma convencao do GU-102)
- **Executado em**: 2026-07-31
- **Camada**: L1 — Ingestao
- **DependsOn**: GU-101 (DONE), GU-102 (DONE), GU-203 (DONE)

## O que foi feito

`packages/pipeline/src/ingest/` ganhou parser, checkpoint e loader — o caminho
arquivo `.json.gz` horario -> `events_raw` no ClickHouse, com retomada total:

- **`parser.ts`** — `parseEventLine(line)` devolve um union
  `event | malformed | filtered` para UMA linha do GH Archive. Mantem os 7
  nomes de evento enumerados no acceptance/ADR (`PushEvent`, `CreateEvent`,
  `WatchEvent`, `ForkEvent`, `IssuesEvent`, `PullRequestEvent`, `MemberEvent` —
  o texto diz "6 tipos" mas enumera 7 nomes; os nomes sao a fonte de verdade,
  documentado em comentario no arquivo). PushEvent usa `payload.distinct_size`
  (nunca `size`, nunca `commits.length` — ADR-gharchive-clickhouse).
  `created_at` ISO 8601 -> 'YYYY-MM-DD HH:MM:SS' UTC (formato DateTime do
  ClickHouse). Org ausente e valido (eventos 2011-2012); `org_id` null.
  `distinct_size` > 65535 clampeia em UInt16 com sinalizacao (corte nunca
  silencioso); `push_size` clampeia sem sinalizar (registro auxiliar, nao e a
  metrica de commits).

- **`checkpoint.ts`** — checkpoint em `pipeline_runs` (Postgres, GU-203):
  `getCheckpoint` e `upsertCheckpoint` com `INSERT ... ON CONFLICT (stage,
  target) DO UPDATE`. Preserva `started_at` do primeiro run; `running` limpa
  `finished_at`/`error`; `done` grava fim e limpa erro; `error` grava a
  mensagem. Status: `running | done | error`.

- **`loader.ts`** — `loadHourFile(filePath, hour, opts)`. Fluxo por hora:
  1. checkpoint `done` -> **pula** (idempotencia; nem abre o arquivo);
  2. marca `running`;
  3. **reparo de hora**: se o checkpoint tinha rows > 0 ou o ClickHouse tem
     linhas da hora (insert parcial de run morto), `ALTER TABLE events_raw
     DELETE WHERE toStartOfHour(created_at) = <hora> SETTINGS mutations_sync =
     2` antes de reprocessar — reprocessar a mesma hora nunca duplica;
  4. stream linha a linha (`createReadStream` -> `createGunzip` -> `readline`,
     backpressure natural, arquivo nunca inteiro em memoria);
  5. malformadas/filtradas **contam e seguem** — nunca abortam o arquivo;
  6. dedup por `event_id` dentro do arquivo (Set, ~32 MB para 2M ids);
  7. batch >= 100k linhas por INSERT (`JSONEachRow`, default 100_000, RangeError
     abaixo disso);
  8. sucesso -> checkpoint `done` com rows; erro -> checkpoint `error` com rows
     parciais e **relanca** (retomada repara e reprocessa).

  Toda estatistica (`lines`, `parsed`, `filtered`, `malformed`,
  `duplicateIds`, `clampedDistinctSize`, `inserted`, `batches`, `repaired`,
  `skipped`, `elapsedMs`) vai para `HourLoadResult` E para o log — corte
  silencioso e proibido. `clickhouseConfigFromEnv()` e `hourTarget()` publicos.

## Por quê

R-02 do plano: o backfill tem ~130.000 arquivos horarios; uma falha na hora
90.000 nao pode custar o reprocessamento de tudo. O checkpoint por arquivo em
`pipeline_runs` (projetado no GU-203, com `UNIQUE (stage, target)`) da a
retomada; o reparo de hora garante a idempotencia mesmo apos falha no meio.

## Criterio -> evidencia

| # | Criterio de aceite | Evidencia | Resultado |
|---|---|---|---|
| 1 | stream do .json.gz linha a linha (nunca inteiro em memoria) | `loader.ts:178-179` — `createReadStream` -> `createGunzip` -> `createInterface`; `for await` com backpressure; teste "210k linhas em batches [100k, 100k, 10k]" | PASS |
| 2 | Extrai os 7 eventos relevantes, descarta o resto no parse | `parser.test.ts` — 7 tipos aceitos (`it.each`), 5 tipos fora (`PullRequestReviewEvent`, `DeleteEvent`, `GollumEvent`, `ReleaseEvent`, `PublicEvent`) -> `filtered` | PASS |
| 3 | `payload.distinct_size` para commits (nao size, nao commits.length) | `parser.test.ts` fixture com `distinct_size=2 != size=3 != commits.length=3` -> row carrega 2 | PASS |
| 4 | Insert em batch >= 100k linhas por INSERT | teste: 210k linhas -> `insertCalls` de `[100_000, 100_000, 10_000]`; `batchSize: 99_999` -> RangeError | PASS |
| 5 | Checkpoint por arquivo em pipeline_runs (date, hour, status, rows_inserted, finished_at) | `checkpoint.ts` mapeia para `(stage='ingest', target='YYYY-MM-DD-HH', status, rows, finished_at)`; 5 testes de integracao Postgres (preserva started_at, done seta finished_at e limpa error, error grava mensagem) | PASS |
| 6 | Idempotente: reprocessar a mesma hora nao duplica (dedup por event_id) | integracao real: 2a rodada `skipped: true`, count inalterado (158.340 = `uniqExact(event_id)` na medicao real; 50 = 50 no teste); reparo de falha parcial -> `repaired: true`, count final == uniqExact | PASS |
| 7 | Reinicio apos falha retoma do ultimo checkpoint | integracao: 25 linhas no CH + checkpoint `running` -> retomada repara e reprocessa, count == 50 sem duplicatas; erro no insert -> checkpoint `error` rows=100.000 parciais + rethrow | PASS |
| 8 | Tolerante a linhas malformadas: conta e segue | teste com .gz real: 12 linhas (6 boas, 2 filtered, 4 malformadas) -> 6 inseridas, malformed=4, arquivo nao abortou | PASS |
| 9 | Hora tipica (< 60s) | **medicao real**: 2026-07-30-14 (arquivo real do GH Archive) — 160.455 linhas / 158.340 eventos inseridos em **3.924 ms** (2 batches). Ver Notas honestas | PASS |

`task.verify` (`pnpm --filter @gu/pipeline test src/ingest/`): 66/66 PASS.
`pnpm -r typecheck` 5/5, `pnpm lint` 5/5, `pnpm -r test` 363 verdes — nada quebrou.

## Decisoes nao obvias

**Dedup em duas camadas, nao so por event_id global.** O checkpoint e a
granularidade do dedup entre runs (hora `done` nunca reprocessa); o Set de
`event_id` deduplica dentro do arquivo; e o reparo (`ALTER ... DELETE` da hora,
`mutations_sync = 2`) apaga linhas parciais antes de reprocessar uma hora que
falhou no meio. Dedup global por event_id exigiria uma tabela de ids vistos
(+9B linhas) ou uma coluna indexada fora do ORDER BY — fora do custo/beneficio.
Consequencia documentada: um straggler (mesmo event_id em duas horas) raro do
GH Archive nao e removido por este loader — o Archive publica cada evento uma
unica vez.

**Erro no meio grava checkpoint `error` com rows parciais e RELANCA** — nada
de engolir. A mensagem de log diz explicitamente "retomada vai reparar e
reprocessar". O reparo so dispara quando ha lixo real (checkpoint rows > 0 ou
linhas da hora no ClickHouse) — hora limpa nao paga a mutacao.

**`toDateTime('<hora>', 'UTC')`** com argumento de timezone no lado direito do
reparo: blinda contra fuso do servidor. O lado esquerdo
(`toStartOfHour(created_at)`) segue o fuso da sessao — premissa validada por
`docker inspect universe-clickhouse` (`TZ=UTC`). Tentativa de
`clickhouse_settings: { timezone: 'UTC' }` no client foi rejeitada pelo
ClickHouse 24.8 (`UNKNOWN_SETTING` — timezone e server-level); removido e
documentado no teste.

**`@clickhouse/client` como `dependency`** — usado em runtime pelo build local,
mesma convencao do `@aws-sdk/client-s3` (GU-102) e do `zod` no schema.

**Bancos de teste com sufixo** (`universe_test_checkpoint`,
`universe_test_loader`): o vitest roda arquivos em paralelo e o nome
compartilhado com `migrate.test.ts` causava corrida de `DROP/CREATE DATABASE`
(`duplicate key ... pg_database_datname_index` observado).

**Clamp UInt16 sinalizado**: `distinct_size` > 65535 clampeia em 65535 com
flag por evento e contagem agregada (`clampedDistinctSize`) — impossivel na
pratica (limite de push do GitHub << 65k), e defesa de tipo, nao perda real.
`push_size` clampeia sem flag: e registro auxiliar, o ADR manda usar
`distinct_size` para a metrica de commits.

**Premissa de contagem do reparo**: `countHourRows` usa `toStartOfHour` sem
prefixo do ORDER BY — varre a particao mensal. Na ingestao sequencial do
backfill a particao corrente e pequena; custo documentado, alternativa
registrada para GU-104 se virar gargalo.

## Notas honestas (sem corte silencioso)

- **O "~200MB, ~2M eventos" do criterio 9 nao existe neste archive.** Medido:
  horas recentes do GH Archive local pesam ~20 MB gz (~100 MB descomprimido,
  ~160k linhas). A hora real completa (2026-07-30-14) carregou em **3,9 s**
  (40.352 eventos/s de ponta a ponta, gzip + parse + insert). Extrapolando para
  os 2M eventos do texto do criterio: ~50 s — abaixo dos 60 s, mas sem folga de
  15x como a hora local sugere. O criterio foi medido contra o dado real
  disponivel; a extrapolacao esta registrada, nao afirmada como medicao.
- **Reparo usa mutacao do ClickHouse** (`ALTER ... DELETE`): a mutacao varre a
  particao do mes — minutos numa particao grande do backfill. So roda no
  caminho de retomada (falha), nunca na ingestao limpa.
- **Dedup intra-arquivo em memoria**: Set de ~2M ids = ~16-32 MB por hora,
  batch de 100k EventRow = ~25-40 MB + ~15 MB JSON por request. Dentro do orcamento.
- **Nao medido**: comportamento contra `data.gharchive.org` real em rede aberta
  (a ingestao real depende do downloader de GU-102 e do orquestrador de
  GU-104). O tempo de 3,9 s e do arquivo ja em disco local.

## Arquivos criados

```
packages/pipeline/src/ingest/parser.ts           (GU-103 — deliverable)
packages/pipeline/src/ingest/checkpoint.ts       (GU-103 — deliverable)
packages/pipeline/src/ingest/loader.ts           (GU-103 — deliverable)
packages/pipeline/src/ingest/parser.test.ts      (21 testes)
packages/pipeline/src/ingest/checkpoint.test.ts  (5 testes, integracao PG)
packages/pipeline/src/ingest/loader.test.ts      (6 unit + 1 integracao CH+PG)
docs/progress/github-universe/GU-103/{summary.md, commands.txt, outputs/}
```

Arquivos alterados:

```
packages/pipeline/package.json    (+ @clickhouse/client dependency)
packages/pipeline/src/index.ts    (barrel exporta checkpoint/loader/parser)
pnpm-lock.yaml                    (pnpm install)
work/tasks.yaml                   (GU-103 DONE)
work/progress.md                  (entrada GU-103, contador L1 3/8)
```

## Desbloqueia

GU-104 (orquestrador com janela parametrizada — consome `loadHourFile` e o
checkpoint para `--since-last`), GU-105 (MV mensal), GU-106 (MV de linguagem),
GU-107 (MV de estrelas), GU-108 (medicao do gate) e o backfill historico
(GU-1203).
