# GU-205 — Metrica language_coverage_pct e gate de release — VERIFY

**Veredito: PASS-COM-LACUNA (6/6 criterios, 1 lacuna)**

**Precedencia de contexto: SUSPEITO POR DEFAULT.** Esta sessao comecou como
`/execute-task GU-205` (apenas preflight; nenhum codigo escrito; arvore limpa) e
foi trocada para verify no meio. A implementacao NAO foi escrita aqui: o commit
`02bbe3a` (metrica + gate, 20 testes) ja existia em HEAD antes do inicio da
sessao, com a task ainda `TODO` e sem evidencia em docs/progress. Verificacao
feita de forma adversarial, assumindo que tudo que parecia certo podia estar
errado. `/task-review` nao rodou antes desta verificacao.

## 1. Comandos re-executados (do zero)

| Comando | Resultado |
|---|---|
| `pnpm -r typecheck` | 5/5 pacotes Done, exit 0 |
| `pnpm -r test --no-cache` | schema 307/307; pipeline 210 no total — **flaky em batch** (ver lacuna L-2) |
| `pnpm --filter @gu/pipeline test src/enrich/coverage.test.ts --no-cache` | **20/20 PASS**, estavel em 5 rodadas |
| `pnpm --filter @gu/pipeline test src/ingest/loader.test.ts src/ingest/orchestrator.test.ts --no-cache` | 30/30 PASS isolado |
| `pnpm --filter @gu/pipeline test src/aggregate/totals.test.ts src/aggregate/mv.test.ts --no-cache` | 29/29 PASS isolado |
| `pnpm lint` | 5/5 pacotes limpos, exit 0 |
| `pnpm pipeline coverage` | Reporta honestamente; historico persistido; exit 0 |
| `pnpm pipeline coverage --gate` | Exit 1, erro claro "NAO VERIFICADO" (metrica unavailable) |
| `pnpm --filter @gu/pipeline migrate:up` | aplicou `003_language_coverage.sql` (faltava no dev DB) |

Contagem vs GU-204 (baseline em `GU-204/outputs/suite-final.txt`): pipeline 190
testes / 14 arquivos -> 210 testes / 15 arquivos. **Diferenca = +20 testes, o
arquivo `coverage.test.ts` inteiro — nenhuma queda silenciosa.**

O batch falhou 7/8 testes de integracao ClickHouse (loader/orchestrator/mv/totals)
em rodadas paralelas por timeouts/aborts — **todos passam isolados** (30/30, 29/29)
e `coverage.test.ts` nunca falhou em nenhuma das 5 rodadas. Nao e regressao do
GU-205: o commit 02bbe3a toca apenas cli.ts, coverage.ts, coverage.test.ts,
003_language_coverage.sql e index.ts.

## 2. Vacuidade dos comandos de verify

| Padrao/comando | Ocorrencias | Vacuidade |
|---|---|---|
| `pnpm --filter @gu/pipeline test src/enrich/coverage.test.ts` | 20 testes executados, todos com `expect` real (0 testes vazios) | NAO vacuo |
| `pnpm pipeline coverage` | CLI real contra ClickHouse+Postgres dev: 1 consulta de totais, chunks IN, INSERT em language_coverage_history | NAO vacuo |

Nota ambiental: o CLI real reportou `commits: 0/0 -> INDISPONIVEL` com
`pushes: 0/110728567` — janela inteira no formato novo do GH Archive
(ADR-20260802). O relatorio honesto de "INDISPONIVEL" em vez de "0%" e o
comportamento correto, medido ao vivo.

## 3. Tabela de mutacao

| # | Mutacao | Criterio | MORTA (teste:linha) | SOBREVIVE |
|---|---|---|---|---|
| M1 | Gate: trocar `<` por `>` na comparacao `coverage_pct < thresholdPct` | #6 | `#6 coverage 80%... gate falha` (coverage.test.ts:263) e `#6 coverage 90%... gate passa` (:277) | — |
| M2 | Razao invertida: `commitsTotal / commitsResolved` | #1 | `#1/#2 cobertura global...` (esperado 60, obtido 166.67; :179) e `sem nenhum repo resolvido` (Infinity) | — |
| M3 | Remover guarda de metrica indisponivel (coverage_pct = NaN em vez de null) | #1/#7 | `metrica indisponivel: commits_total = 0 vira coverage_pct null` (esperado null, obtido NaN; :216) | — |
| M4 | Inverter exigencia da metrica de commits (`=== 'complete'` em vez de `!==`) | #5 | 4 testes: `#6 80%`, `#6 90%`, `limiar configuravel`, `metrica parcial/unavailable` | — |
| M5 | Remover validacao do limiar (threshold 0..100) | #5 | `threshold invalido fora de 0..100: erro` (caso NaN; :307) | — |
| M6 | Trocar commits/pushes na soma por linguagem | #2 | `#1/#2 cobertura global...` e `repo resolvido sem linha na MV` | — |
| M7 | Chunk IN truncado (`ids.slice(0,1)`) | #1 | `chunking: resolved maior que o chunk...` (esperado 50, obtido 30) | — |
| M8 | Ordenacao do breakdown invertida (asc em vez de desc) | #2 | `#1/#2 cobertura global...` (by_language na ordem errada) | — |
| M9 | Tabela de persistencia renomeada (`language_coverage_histo`) | #4 | `grava a linha completa...` (unit; :325) E `#4 migration 003... round-trip` (integracao Postgres real) | — |
| M10 | `process.exitCode = 0` no catch do gate no CLI | #5 | — | ~~**SOBREVIVEU**~~ → **MORTA no follow-up** (ver addendum, sec. 11) |

Toda mutacao foi restaurada; `git status --porcelain` vazio apos cada uma e ao
final.

## 4. Criterios de aceite -> evidencia

| # | Criterio | Veredito | Evidencia |
|---|---|---|---|
| 1 | Calcula commits resolvidos / totais na janela de 24 meses | PASS | `computeLanguageCoverage` (coverage.ts:111-208); janela via `monthStartForWindow(RANKING_WINDOW_MONTHS=24)` (coverage.ts:114, ranking.ts:49); M2/M3/M7 mortas |
| 2 | Reporta cobertura global e por linguagem candidata | PASS | `by_language` + `formatCoverageReport` (coverage.ts:190-192, 291-311); M6/M8 mortas |
| 3 | Exposta via CLI e como metrica de observabilidade | PASS | `runCoverage` em cli.ts:385-419; rodada real `pnpm pipeline coverage` imprimiu o relatorio e persistiu; exportada em index.ts:4 |
| 4 | Persistida historicamente | PASS | `recordLanguageCoverage` (coverage.ts:264-288) + migration `003_language_coverage.sql`; teste de integracao com Postgres REAL (coverage.test.ts:402-454) roda migrations 001-003 e valida round-trip com JSONB; M9 morta nos dois niveis |
| 5 | GATE: aborta com erro claro se coverage < 85% (limiar configuravel) | PASS-COM-LACUNA | `assertLanguageCoverageGate` (coverage.ts:231-261) lanca CoverageGateError com os numeros; M1/M4/M5 mortas; `pnpm pipeline coverage --gate` ao vivo saiu com exit 1 e mensagem clara — porem a fiação do exit code no CLI nao tem teste (M10) |
| 6 | Gate verificavel: 80% falha, 90% passa | PASS | `#6 coverage 80%` (coverage.test.ts:263) e `#6 coverage 90%` (:277); M1 morta nesses dois testes |

## 5. Conformidade com ADR + sanidade do backlog

- **ADR-20260728-atribuicao-de-linguagem** (ACCEPTED): a metrica `language_coverage_pct`
  e o gate >= 85% sao exatamente os definidos na secao "Decisao". O calculo em
  commits (nao repos) e o recorte de 24 meses seguem o ADR. HONRADO.
- **ADR-20260802-re-sourcing-commits** (ACCEPTED): decisao A/3 — metrica de commits
  indisponivel vira `coverage_pct = null` e o gate nunca passa com metrica
  'partial'/'unavailable' ("nunca 85% maquiado"). Implementado em coverage.ts:186-188
  e no `requireCompleteCommitMetric` do gate (M4 prova que e exigencia real).
  HONRADO.
- **INDICE**: nenhum ADR substitui a secao 6/cobertura alem do atribuicao-de-linguagem,
  que esta honrado. A implementacao NAO segue o SDD onde o ADR o substituiu.
- Backlog: `deps invalidas: nenhuma`, 77 tasks. OK.

## 6. Orcamento

Nao se aplica: GU-205 nao toca render, tiles nem R2 (CLI e funcoes puras + uma
tabela Postgres). Nenhuma regressao de free tier.

## 7. Escopo

`git diff HEAD` vazio ao final (toda mutacao restaurada). O commit 02bbe3a toca
apenas: `enrich/coverage.ts`, `enrich/coverage.test.ts`, `cli.ts`, `index.ts` e
`infra/postgres/migrations/003_language_coverage.sql` — todos da propria task.
`packages/schema` intocado. Escopo OK.

## 8. Lacunas

- **L-1 (ALTO, prazo=GU-605) — RESOLVIDA em 2026-08-06**: a fiação do gate no CLI
  (`process.exitCode = 1` no catch de CoverageGateError, cli.ts:412) NAO tinha
  teste automatizado — a mutacao M10 sobreviveu. Resolvida extraindo o
  `runCoverage` com dependencias injetaveis (`RunCoverageDeps`: clickhouse, pool,
  log/out/err e `setExitCode`), defaults preservando o comportamento do processo.
  6 testes novos em coverage.test.ts cobrem o caminho CLI inteiro com fakes
  (gate REPROVADO => exit 1, gate PASS => sem exit code, metrica unavailable =>
  NAO VERIFICADO exit 1, sem --gate => nao aborta, --threshold configuravel,
  ClickHouse fora => exit 1). Mutacao M10 re-aplicada: 3 testes falharam
  (`expected [0] to equal [1]`) — **M10 agora morta**. CLI real re-exercitado
  pos-refactor: `pnpm pipeline coverage` exit 0, `--gate` exit 1 com erro claro.
  Enquanto o build-universe (GU-605) chamar `assertLanguageCoverageGate` puro, a
  metrica pura esta coberta; o caminho CLI agora tambem tem teste.

## 9. Follow-ups

- [x] ~~FOLLOWUP prazo=GU-605 sev=ALTO — teste da fiação do gate no CLI: CoverageGateError deve setar process.exitCode=1 (mutacao M10 sobreviveu); extrair o runCoverage ou injetar exit handler~~ **RESOLVIDO em 2026-08-06** (ver sec. 11)

## 10. O que esta verificacao NAO atesta

- **NAO atesta** que `pnpm -r test` e estavel em batch no pipeline package: 7-8
  testes de integracao ClickHouse (loader/orchestrator/mv/totals) flakearam por
  timeout sob paralelismo nas rodadas em batch. Passam isolados. Nao e regressao
  do GU-205 (arquivos nao tocados), mas a suíte completa em batch nao e verde
  neste ambiente hoje.
- **NAO atesta** o caminho de PASS do gate ao vivo: com a janela dev toda no
  formato novo (metrica 'unavailable'), o `pnpm pipeline coverage --gate` so foi
  exercitado no caminho NAO VERIFICADO (exit 1). O caminho "coverage 90% => PASS"
  e coberto apenas por teste de funcao pura, nao por CLI.
- **NAO atesta** que o build-universe (GU-605, inexistente) chama o gate antes de
  publicar — o contrato esta pronto (`assertLanguageCoverageGate` exportado), mas
  o consumidor real so existe com GU-605.
- **NAO atesta** numeros de cobertura reais com repos resolvidos: no dev DB,
  `repo_languages` esta vazia (0 repos resolvidos) e a janela nao tem commits
  contaveis — a razao real 85% so podera ser exercitada em staging com dados.
- **NAO atesta** que a migracao 003 estava aplicada no dev antes desta verificacao:
  `migrate:up` teve que aplica-la durante o verify (o commit criou o arquivo; o
  banco dev nao acompanhou). Comportamento do codigo correto; provisioning do dev
  ficou defasado.

## 11. Addendum — follow-up ALTO resolvido (mutacao M10)

- **Mudanca**: `runCoverage(argv)` -> `runCoverage(argv, deps)` em
  `packages/pipeline/src/cli.ts`. Nova interface `RunCoverageDeps` (cli.ts:393-400)
  injeta `clickhouse`, `pool`, `log`/`out`/`err` e `setExitCode`; `runCli` injeta
  `createClient(clickhouseConfigFromEnv())` + `new Pool({ ...pgConfigFromEnv(), max: 4 })`,
  defaults preservam `process.exitCode`. Comportamento do processo inalterado.
- **6 testes novos** em `coverage.test.ts` (20 -> 26) cobrindo o caminho CLI inteiro
  com fakes `FakeClickHouse`/`FakePool` e sink de exit code (sem processo real, sem
  bancos):
  1. gate REPROVADO (80.00% < 85%): exit 1 + stderr "REPROVADO" com os numeros;
  2. gate PASS (90.00% >= 85%): sem exit code + stdout "gate PASS";
  3. metrica de commits unavailable: "NAO VERIFICADO" exit 1 (nunca chega ao limiar);
  4. sem `--gate`: reporta e persiste, exit code intocado;
  5. `--threshold 90` com coverage 85.00%: REPROVADO exit 1;
  6. ClickHouse fora (falha ao calcular): exit 1 com log claro.
- **Mutacao M10 re-aplicada** apos a resolucao (`setExitCode(1)` -> `setExitCode(0)`
  no catch do gate): **3 testes falharam** com `expected [ +0 ] to deeply equal [ 1 ]`
  (testes 1, 3 e 5 acima). Mutacao restaurada; 26/26 PASS apos restauracao.
- **Suite final**: `pnpm -r typecheck` 5/5; `pnpm lint` 5/5; `pnpm pipeline coverage`
  real exit 0 + historico persistido; `pnpm pipeline coverage --gate` exit 1 "NAO
  VERIFICADO".
- Contagem atualizada: pipeline 210 -> 216 testes (15 arquivos).
