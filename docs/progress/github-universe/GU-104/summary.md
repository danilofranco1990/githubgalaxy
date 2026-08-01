# GU-104 — Orquestrador de ingestao com janela parametrizada por ambiente

- **Agent**: `data-engineer` (declarado em `task.agent`; nao ha agent em `.claude/agents/` — usado o subagent `data-engineer` do ambiente, mesma convencao do GU-102/GU-103)
- **Executado em**: 2026-08-01
- **Camada**: L1 — Ingestao
- **DependsOn**: GU-103 (DONE)

## O que foi feito

`packages/pipeline/src/ingest/orchestrator.ts` + `packages/pipeline/src/cli.ts`
— o orquestrador que percorre a janela de horas UTC e orquestra
downloader (GU-102) + loader (GU-103) + checkpoint (GU-103):

- **`orchestrator.ts`** — `ingestWindow(opts)`:
  - Iteracao SEQUENCIAL por hora UTC de `from` (inclusive) a `to` (inclusive):
    checkpoint `done` -> **skip** (o downloader nem e chamado); senao
    download -> `downloaded`/`gap`/`error`, cada um contabilizado no relatorio
    e no log — hora ruim (rede, load) NAO derruba o run (~130k horas do
    backfill); lacuna 404 NAO grava checkpoint (re-run re-testa).
  - `hoursInRange(from, to)` (helper puro, inclusive, trunca para a hora UTC;
    `from > to` -> `[]`, janela vazia legitima no incremental) e
    `truncateHourUtc(date)`.
  - `ingestWindowFromEnv()`: dev=24h, staging=30d, prod=2011-02-12->agora
    (ADR-escala-github-completo). So a janela muda — nenhum branch condicional
    por ambiente no fluxo.
  - `lastIngestTarget(pool)`: MAX(target) do stage='ingest' (formato
    zero-padded: ordem lexicografica == cronologica) — usado pelo CLI no
    `--since-last`.
  - Progresso a cada hora: ETA (horas restantes x tempo medio por hora) e
    eventos/s; `opts.progress` ou linha de log por hora.
  - Relatorio final SEMPRE no log (tambem em dry-run e lock em uso):
    planejadas/processadas/puladas/lacunas/falhas/linhas/duracao (acceptance #6).

- **Lock (DIVERGENCIA REGISTRADA com o acceptance #5 "Lock via Redis")** —
  ver "Decisoes" abaixo. Implementado como **advisory lock do Postgres**
  (`pg_try_advisory_lock(0x47554e49)` / `pg_advisory_unlock`) numa **conexao
  dedicada do pool** segurada ate o fim: advisory lock e por sessao; via
  `pool.query` cada query poderia cair numa conexao diferente e o lock
  "sumiria". Lock em uso -> `lockHeldByOther: true`, nenhuma ingestao, exit 0.
  **dry-run nao adquire lock nem escreve nada** (decisao documentada: o verify
  da task roda sem efeitos colaterais). Conexao e SEMPRE devolvida ao pool
  (vazamento foi pego por teste de integracao e corrigido).

- **`cli.ts`** — `pnpm pipeline ingest [--from AAAA-MM-DD] [--to AAAA-MM-DD]
  [--window 24h|30d|full] [--since-last] [--dry-run]`:
  - `parseIngestArgs` puro (testavel sem spawn): datas invalidas, `--window`
    invalido, argumento desconhecido, valor faltando, subcomando ausente ->
    RangeError (exit 1).
  - Prioridade da janela: `--from/--to` > `--since-last` > `--window` >
    `GU_ENV`; `--from/--to` dados ignoram `--window`/`--since-last` com warning
    (nunca erro confuso). `--window full` == janela prod.
  - `--since-last`: `from` = hora seguinte ao ultimo checkpoint; sem
    checkpoint, cai para a janela do ambiente com warning.
  - dataDir default `./data/gharchive` resolvido contra a raiz do monorepo
    (subida ate `pnpm-workspace.yaml`, padrao GU-006; INIT_CWD e undefined no
    pnpm 10). Downloader real com `concurrency: 1` (o orquestrador e
    sequencial — `downloadMany` nao participa deste caminho).
  - Barra de progresso SEM dependencia: stderr TTY -> `\r` com percentual/ETA/
    eventos/s; nao-TTY (CI) -> linha por hora.
  - Exit codes: 0 = sucesso (inclui lock em uso e dry-run), 1 = erro fatal.

- **Scripts**: `packages/pipeline` ganhou `"cli": "tsx src/cli.ts"`; raiz
  ganhou `"pipeline": "pnpm --filter @gu/pipeline cli"` (args repassados pelo
  pnpm). `index.ts` exporta o orchestrator.

- **`orchestrator.test.ts`** (task.verify): 12 unit (fakes, sem rede) + 2
  integracao (ClickHouse + Postgres locais, banco proprio
  `universe_test_orchestrator`, data antiga 2015-01-01/02 para isolar das horas
  reais) + 6 parseIngestArgs.

## Por quê

O backfill tem ~130k arquivos horarios; o orquestrador e a camada que faz a
retomada do GU-103 virar fluxo: janela por ambiente (ADR-escala), idempotencia
por checkpoint, tolerancia a lacunas (GU-102) e falhas de hora, e o relatorio
honesto do que aconteceu — corte silencioso e proibido em cada contador.

## Criterio -> evidencia

| # | Criterio de aceite | Evidencia | Resultado |
|---|---|---|---|
| 1 | CLI: `pnpm pipeline ingest --from/--to | --window 24h | --window 30d` | `cli.ts` `parseIngestArgs`/`resolveWindow`; teste real `pnpm pipeline ingest --window 24h --dry-run` (25 horas, exit 0) | PASS |
| 2 | Config por ambiente conforme ADR: dev=24h, staging=30d, prod=full | `ingestWindowFromEnv()` + teste com GU_ENV dev/staging/prod (set/unset/restauracao): dev = `to - 24h` (25 arquivos), staging = 30d, prod from == 2011-02-12T00:00Z | PASS |
| 3 | `--since-last` ingere so as horas nao processadas | `lastIngestTarget` (MAX target) + hora seguinte; teste real com checkpoint `2025-06-15-10` no banco dev: janela comecou em 2025-06-15T11:00Z; sem checkpoint -> fallback com warning | PASS |
| 4 | Barra de progresso com ETA e eventos/s | `makeProgressRenderer` (TTY `\r` / nao-TTY linha por hora) + `ProgressUpdate` com etaMs/eventsPerSec; teste unit asserta 2 updates com ETA 0 no fim | PASS |
| 5 | Lock via Redis | **DIVERGENCIA** — Redis eliminado pelo ADR-20260728-hospedagem; lock = advisory lock do Postgres em conexao dedicada (ver Decisoes). Testes: unit (try_lock false -> `lockHeldByOther`, sem downloads) e integracao real (run B no mesmo pool enquanto run A segura o lock -> `lockHeldByOther`) | PASS (com divergencia documentada) |
| 6 | Relatorio final: processadas, faltantes, linhas, duracao | `IngestReport` + `formatFinalReport` logado SEMPRE (dry-run e lock em uso incluidos); teste unit soma as contagens; relatorio real do dry-run | PASS |
| 7 | Codigo identico em dev e prod — so a janela muda | nenhum branch condicional por ambiente no fluxo (so `ingestWindowFromEnv` seleciona a janela); comentario no cabecalho do orchestrator | PASS |

`task.verify`: `pnpm --filter @gu/pipeline test src/ingest/orchestrator.test.ts`
21/21 PASS; `pnpm pipeline ingest --window 24h --dry-run` exit 0 com relatorio.
`pnpm -r typecheck` 5/5, `pnpm lint` limpo, `pnpm -r test` 384 verdes
(schema 294 + pipeline 90) — nada quebrou.

## Decisoes nao obvias

**Lock em conexao dedicada do pool, nao Redis.** O acceptance #5 pede "Lock
via Redis", mas o ADR-20260728-hospedagem eliminou o Redis ("cache e rate
limit | eliminado — nao ha API para limitar"); o GU-007 registrou a mesma
divergencia no compose (3 servicos). O lock e `pg_try_advisory_lock`/
`pg_advisory_unlock` com chave fixa 0x47554e49 ("GUNI") numa conexao DEDICADA
(`pool.connect()`) segurada ate o fim: advisory lock e por sessao e usar
`pool.query` direto faria cada query cair numa conexao diferente — o lock
sumiria e um segundo run o conseguiria. `pg_advisory_unlock` e chamado ANTES
do `release()` (devolver a conexao ao pool nao encerra a sessao; sem unlock o
lock ficaria preso). Vazamento da conexao no caminho lock-em-uso foi pego por
teste (afterAll pendurava 60s esperando `pool.end()`) e corrigido.

**dry-run sem lock e sem escrita** — decisao documentada no codigo: o verify
da task (`pnpm pipeline ingest --window 24h --dry-run`) roda sem efeitos
colaterais. Consulta checkpoints (read-only) e reporta o que faria.

**Lacuna 404 nao grava checkpoint** — um re-run re-testa a hora (o Archive
pode publicar arquivo atrasado); horas `error`/`running` sao reprocessadas
com reparo do loader.

**Erro de hora nunca derruba o run** — download `error` e load `error`
(loadHourFile lanca apos gravar checkpoint 'error') contam `hoursFailed` com a
mensagem no log e seguem; o relatorio final e o log tornam tudo visivel.

**`hoursInRange` com `from > to` retorna `[]`, nao RangeError** — o modo
incremental pode legitimamente nao ter horas novas (checkpoint na hora
corrente); janela vazia aparece no log e no relatorio. Data invalida (NaN) ->
RangeError.

**Progresso em dry-run conta horas ITERADAS** (`doneHours` local), nao os
contadores do relatorio (que nao avancam no dry-run) — a barra anda em vez de
travar em 0%.

**`--window 24h/30d/full` sao janelas, nao ambientes** — `--window full` ==
janela prod (2011-02-12->hoje) independente do `GU_ENV`; a prioridade
`--from/--to > --since-last > --window > GU_ENV` e documentada no cabecalho da
CLI.

## Notas honestas (sem corte silencioso)

- **Dry-run full (prod, 135.553 horas) leva ~3 min** e faz 135k queries de
  checkpoint (1 por hora, ~1 ms cada): e o caso "max" e o custo e
  aceitavel — nada e baixado nem gravado. A linha por hora no modo nao-TTY
  gera saida verbosa (2 linhas/hora: "seria processada" + progresso); por
  design, honesto.
- **Medicao real do fluxo completo (download+load) contra rede ainda nao
  feita** — a integracao usa downloader fake gravando gz local; o download de
  verdade pertence ao GU-108 (medicao do gate). O orquestrador em si foi
  validado ponta a ponta com bancos reais (checkpoints, ClickHouse,
  idempotencia, lock concorrente).
- **Caminho de memoria**: janela full materializa ~135k Dates (~4 MB) +
  `dataDir` precisa de disco para os arquivos gz (~20 MB/hora no archive real,
  ~60 GB para 30d) — numeros documentados para GU-108.

## Arquivos criados

```
packages/pipeline/src/ingest/orchestrator.ts      (GU-104 — deliverable)
packages/pipeline/src/cli.ts                      (GU-104 — deliverable)
packages/pipeline/src/ingest/orchestrator.test.ts (21 testes: 12 unit + 2 integracao + 6 parse CLI + 1 helper)
docs/progress/github-universe/GU-104/{summary.md, commands.txt}
```

Arquivos alterados:

```
packages/pipeline/package.json   (+ script "cli")
packages/pipeline/src/index.ts   (barrel exporta orchestrator)
package.json                     (+ script raiz "pipeline")
work/tasks.yaml                  (GU-104 DONE)
work/progress.md                 (entrada GU-104, contador L1 4/8)
```

## Desbloqueia

GU-108 (medicao do gate — usa `pnpm pipeline ingest --window 30d`), GU-603
(depende de GU-104 + GU-603) e o backfill historico (GU-1203).
