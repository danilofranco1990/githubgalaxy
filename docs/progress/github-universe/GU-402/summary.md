# GU-402 — Atribuicao de galaxia (linguagem)

**Data:** 2026-08-13 · **Agent:** data-engineer · **Status:** DONE

## O que foi feito

`packages/pipeline/src/classify/galaxy.ts` (motor L4-02): funcao pura `assignGalaxy(commitsByLanguage, resolvedCommits, topStarsRepos)` que implementa a regra da Fase 3 do `ADR-20260728-atribuicao-de-linguagem` com aritmetica INTEIRA de fracao (nunca float — 0.6 nao e exato em binario), processador por keyset COMPOSTO sobre `mv_dev_language_monthly` (ClickHouse) com batch lookups em `repo_languages` (Postgres) e `mv_repo_stars` (ClickHouse) no momento do flush, gravacao de `devs.galaxy_id` + `devs.languages_percentages` (JSONB, migration 009) via UPDATE zipped, varredura final de devs sem linha na MV para `'unknown'`, relatorio de distribuicao por galaxia e CLI novo `pnpm pipeline classify-galaxies [--page-size N]`. 33 testes novos. Suite completa: **698/698** (schema 307 + pipeline 391; antes 665).

## Decisoes centrais (documentadas no header de classify/galaxy.ts, decisoes GU-402-D1..D9)

1. **Regra PURA (D1/D6):** `commits * 5 > total * 3` <=> pct > 3/5 (0.6) dominate; `commits * 5 > total * 2` <=> pct > 2/5 (0.4). Fronteiras EXATAS (60%, 40%) NAO contam — teste de fronteira asserta 6/10 nao domina e 4/10 nao dispara o tiebreak. Limiares como constantes nomeadas em `classification.ts` do pipeline (`GALAXY_DOMINANT_FRACTION`/`GALAXY_NO_MAJORITY_FRACTION`), nunca literais soltos; **nenhum limiar vaza para SQL** (teste de shape varre as 10 SQLs).
2. **Empate do tiebreak (D2):** `topStarsRepos` = conjunto de repos RESOLVIDOS no maximo de stars. Linguagens diferentes -> `mixed`; mesma -> essa linguagem. Repo sem linha em `mv_repo_stars` vale 0.
3. **Percentagens (D3):** JSONB linguagem -> fracao dos commits RESOLVIDOS a 4 casas pelo metodo do MAIOR RESTO (soma armazenada = 1.0 EXATO; 1/3+1/3+1/3 = 0.3333+0.3334+0.3333, testado). NULL para `unknown`. Comparacao changed/unchanged por JSON canonico (ordem de chaves nao gera UPDATE — testado).
4. **Leitura cross-DB (D4):** pagina no ClickHouse, batch lookups no instante do FLUSH (acumulador do dev atravessa paginas; repos so completos no flush). Stars vem de `mv_repo_stars` (fonte literal da ADR Fase 3 — mais completa que `repos` do Postgres, que perde repos com owner nao resolvido do GU-304).
5. **DESVIO DO BRIEF — keyset COMPOSTO (D4/D5):** o brief prescreve `actor_id > {cursor}`. Isso LOOPA quando um dev tem linhas suficientes para encher a pagina: o cursor so avanca com o flush, o flush so acontece ao ver actor DIFERENTE, e o actor diferente nunca chega (pagina inteira = re-leitura do mesmo dev, toda descartada). Loop infinito MEDIDO em desenvolvimento. Com a posicao composta `(actor, repo)` a proxima pagina comeca exatamente apos o prefixo acumulado do dev pendurado — progresso garantido a cada pagina (teste: dev com 10 repos e pageSize 3 termina em 4 paginas; as chamadas do fake provam a sequencia de posicoes). `cursorRepo = 4294967295` com pendurado null equivale ao `actor_id > cursor` do brief. O `MAX_U32` e documentado como constante nomeada.
6. **Retomada (D4/D6):** run anterior `running`/`error` => retoma do cursor (ultimo actor COMPLETO, nunca o pendurado do run morto — re-leitura dele do zero e segura e idempotente); `done` => varredura do zero. Checkpoint por pagina em `sync_cursors` stage `classify-galaxies`.
7. **Varredura final (D5):** devs sem NENHUMA linha na MV -> `unknown` via UPDATE com `galaxy_id IS NULL` (protege retomada) `NOT EXISTS` na TEMP table `galaxy_processed` (30M devs > array de parametro de ~240MB; temp table da sessao, derrubada no finally). A varredura roda DENTRO do try, antes do drop — bug real encontrado no CLI (relation does not exist) e corrigido com teste.
8. **Honestidade (regra 6):** changed/unchanged via leitura batch do estado corrente; unchanged nao reescrito; missingInDevs (streaming sem linha em devs — opt-out/deletado) contado e logado; distribuicao = estado-ALVO dos varridos (soma == scanned) + sweptUnknown em linha propria; tudo no log e no report.
9. **Registro (D9):** `pipeline_runs` stage `classify-galaxies` target `devs` — reusa as constantes `INSERT_RUN_RUNNING/DONE_SQL` do classifyStars (GU-401): SQL identico, uma unica fonte (evita ambigidade de export no barrel do index).

## Criterios de aceite (mapeamento direto)

| Criterio | Evidencia | Status |
|---|---|---|
| 1. Junta mv_dev_language_monthly com repo_languages para commits por linguagem por dev | `classifyGalaxies()` pagina a MV (keyset composto), `resolveLanguages` batch em `repo_languages` no flush | DONE |
| 2. Regra do SDD Secao 6/ADR: >60% -> galaxia; nenhuma >40% -> repo com mais stars; empate -> mista | `assignGalaxy` pura, aritmetica inteira; testes: 7/10 domina, 6/10 nao domina (mista), 4/4/2 -> mais stars (Go), empate de linguagens no tiebreak -> mixed, 50/50 -> mixed | DONE |
| 3. Percentuais APENAS sobre commits em repos resolvidos | repos sem linguagem resolvida pesam zero no denominador (repo 8 da cena base: resolvido-sem-linguagem, dev 303 -> unknown); aceite D3 | DONE |
| 4. Dev sem nenhum repo resolvido -> `unknown` | caminho 4 unit + fluxo (303 na cena base) + varredura final; CLI real: 607 devs locais sem linha na MV -> `unknown` | DONE |
| 5. Grava languages_percentages (JSONB) para o halo cromatico | migration 009 (`ALTER TABLE devs ADD COLUMN languages_percentages JSONB`), UPDATE zipped com `unnest($3::jsonb[])`; percentuais gravados para TODO dev resolvido (dominante, tiebreak, mista) | DONE |
| 6. Testes cobrem os 4 caminhos | `src/classify/galaxy.test.ts`: 33 testes — 4 caminhos + fronteiras exatas + soma 1.0 + SQL shape + fluxo (keyset, dev-enche-pagina, retomada, honestidade, missing, sweep, corrupcao, CLI) | DONE |
| 7. Relatorio de distribuicao registrado como evidencia | `outputs/distribution-2026-08-13.txt` (CLI real) + `formatGalaxyReport` testado | DONE |

## Medicao real (CLI sobre Postgres local, 2026-08-13)

`mv_dev_language_monthly` vazio (nenhuma hora ingerida ainda — estado atual do pipeline local), `devs` com 607 linhas (orgs do sync-universe):

| Run | Resultado medido |
|---|---|
| 1o run | 0 paginas / 0 varridos; varredura final: **607 devs -> `unknown`** (291ms); `pipeline_runs` done rows=0 |
| 2o run (idempotencia) | **0 varridos-unknown** — guard `galaxy_id IS NULL` protege; nada reescrito (574ms) |

Post-condicao conferida no banco: `SELECT galaxy_id, count(*) FROM devs GROUP BY galaxy_id` => `unknown | 607`; `pipeline_runs` stage `classify-galaxies` status `done`.

Memoria por pagina: 50.000 linhas da MV com 3 campos (actor/repo/commits) => ~2-3MB de JSON por pagina; acumulador por dev bounded pelo numero de repos do dev no universo (dev com 100k repos: 100k x 16B = 1.6MB — pior caso nominal); lookups batch por flush: 2 arrays de ids + UPDATE zipped — bounded pelo lote. Nenhum caminho carrega o universo inteiro (regra P0: streaming com backpressure por pagina).

## Achados

- **Bug real pego pelo CLI:** varredura final executava DEPOIS do `finally` que derrubava a temp table `galaxy_processed` -> `relation "galaxy_processed" does not exist`. A varredura foi movida para dentro do try (e um run com erro nao varre nada). Os fakes nao pegavam (aceitam qualquer query); o CLI real pegou.
- **`NaN > 0` e false:** o filtro do fake (fiel ao keyset) descarta linha com actor NaN — ela nunca chega ao parser no fluxo real (UInt32 nao carrega NaN). Fronteiras do parser testadas diretamente (`toU32`/`toSafeNonNegativeInteger` exportados, mesmo contrato do `normalizeClassifyRow` do GU-401).
- **Teste pre-existente atualizado:** `coverage.test.ts:558` assertava a lista exata de migrations aplicadas — ganhou `009_languages_percentages.sql` (mesma atualizacao ja feita em `migrate.test.ts`).

## Divergencias do backlog

- **Keyset composto (actor, repo) em vez de `actor_id > cursor`** — desvio do brief, justificado na decisao 5 (loop infinito provado em teste). Sem ele a task nao termina com devs multi-pagina.
- Nenhuma outra.

## Arquivos tocados

- `packages/pipeline/src/classify/galaxy.ts` (novo — motor + funcao pura + SQLs + report)
- `packages/pipeline/src/classify/galaxy.test.ts` (novo — 33 testes)
- `infra/postgres/migrations/009_languages_percentages.sql` (novo — migration JSONB)
- `packages/pipeline/src/cli.ts` (CLI `classify-galaxies` + lista no header + subcomando desconhecido)
- `packages/pipeline/src/index.ts` (export do modulo classify)
- `packages/pipeline/src/db/migrate.test.ts` e `src/enrich/coverage.test.ts` (lista de migrations)
- `docs/progress/github-universe/GU-402/` (commands.txt, outputs/distribution-2026-08-13.txt)