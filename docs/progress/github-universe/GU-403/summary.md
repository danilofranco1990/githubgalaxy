# GU-403 — Deteccao de buracos negros (contas inativas)

**Data:** 2026-08-13 · **Agent:** data-engineer · **Status:** DONE

## O que foi feito

`packages/pipeline/src/classify/black-holes.ts` (motor L4-03): modelo de TRES estados temporais
classificado a partir do **ultimo evento de QUALQUER tipo** de cada dev em `events_raw`
(ClickHouse): `star` (evento ha < 12m — inclui a ana negra classe V, que continua estrela),
`black-hole` (evento ha 12..24m — SDD Secao 2, permanece no universo com `is_black_hole`),
`out` (sem evento ha >= 24m ou sem evento registrado — ADR-escala: "nao viram nem buraco
negro", `in_universe = false`). Persiste `devs.is_black_hole` + `devs.last_event_at` (para a
animacao de apagamento em 30 dias, SDD Secao 15) + `devs.in_universe` (migration 010; nunca
DELETE — FK `repos.owner_dev_id -> devs` e NO ACTION). Stream por keyset em `actor_id` com
pruning de particao (janela 24m), varredura final por temp table (padrao GU-402) e CLI novo
`pnpm pipeline classify-black-holes [--page-size N]`. 27 testes novos. Suite completa:
**725/725** (schema 307 + pipeline 418; antes 698).

## Decisoes centrais (documentadas no header de classify/black-holes.ts, decisoes D1..D6)

1. **Fonte (D1):** `events_raw` e a unica tabela com TODOS os tipos de evento —
   `mv_dev_commits_monthly` so tem PushEvent e nao cobre "atividade de NENHUM tipo".
   Stream `SELECT actor_id, max(created_at) AS last_event_at FROM events_raw WHERE
   created_at >= {windowStart} GROUP BY actor_id` — keyset na chave do GROUP BY.
2. **Ancora (D2):** `max(created_at)` de events_raw (mesmo ancoramento de mv_dev_totals,
   que ancora em max(month)). **Checagem de vazio por `count()` e NAO por null** — em
   ClickHouse `max()` de tabela vazia retorna o default (1970-01-01), nao null; depender
   de null fabricaria "ancora epoca". events_raw vazio => nada classificado e NADA
   varrido (marcar 30M devs como fora sem dados seria fabricar metrica, regra 6).
3. **Sem cursor persistido (D3):** o stream e uma varredura INTEGRA a cada run (janela
   bounded de 24m com pruning; re-classificar e idempotente — changed/unchanged reporta).
   pipeline_runs stage `classify-black-holes` target `devs` registra running/done com
   rows = varridos.
4. **Varredura final (D4):** devs fora do stream com `in_universe = true` viram `out`
   (`is_black_hole = false, in_universe = false`) — cobre devs NUNCA vistos
   (`last_event_at IS NULL`: membros de org via API) e devs cujo ultimo evento envelheceu
   alem da janela (`last_event_at <= windowStart`). Guard `NOT EXISTS` na TEMP table
   `black_hole_processed` (mesma licao de memoria do GU-402) + `in_universe = TRUE`
   (nao re-marca ja excluidos). Roda DENTRO do try (a licao do bug do GU-402).
5. **Honestidade (regra 6):** changed/unchanged por leitura batch do estado corrente;
   missingInDevs (stream sem linha em devs — opt-out/deletado) contado e logado;
   distribuicao por estado = estado-ALVO dos varridos (soma == scanned) + sweptOut em
   linha propria.
6. **Limiares no TS, nunca no SQL (regra 2):** `BLACK_HOLE_MONTHS = 12` e
   `OUT_OF_UNIVERSE_MONTHS = 24` como constantes nomeadas (precedente GU-402-D6); as SQLs
   recebem INSTANTES calculados pelo TS (`{windowStart:DateTime}`, `$1::timestamptz`) —
   teste de shape varre as 9 SQLs e prova a ausencia de 12/24/INTERVAL/MONTH.

## Fronteiras temporais (aceite #5, testadas dia-a-dia)

| last_event_at | Estado | Racional |
|---|---|---|
| `>= anchor - 12m` | `star` | fronteira EXATA nao conta: "mais de 12 meses" e estrito |
| `(anchor - 24m, anchor - 12m)` | `black-hole` | SDD Secao 2: "Conta inativa (>1 ano sem commit)" |
| `<= anchor - 24m` | `out` | ADR: sem evento "nos ultimos 24 meses" |
| `null` (sem evento registrado) | `out` | ADR: "nao viram nem buraco negro" |

**Resolucao do aparente conflito aceite #1 x #4:** o aceite #1 ("dev sem nenhum commit ha
mais de 12 meses e marcado is_black_hole") e o resumo do SDD; o #4 e o REFINAMENTO —
buraco negro exige ausencia de atividade de NENHUM tipo, nao apenas de commits. Um dev que
estrelou um repo ontem mas nao commita ha 2 anos NAO e buraco negro (e ana negra classe V:
estrela, brilho V do GU-401). O commit de 12m ja tem forca visual via `brightnessClass`.

## Criterios de aceite (mapeamento direto)

| Criterio | Evidencia | Status |
|---|---|---|
| 1. SDD Secao 2: dev sem commit ha >12m marcado is_black_hole | `classifyBlackHole` pura + `is_black_hole` na migration 010; stream classifica por ultimo EVENTO (refinamento do #4, ver acima) | DONE |
| 2. Guarda last_event_at para a animacao de apagamento (30 dias, SDD Secao 15) | `devs.last_event_at TIMESTAMPTZ` (migration 010), gravado no UPDATE zipped; conferencia real: 359 devs com last_event_at 2026-07-03..08-02 | DONE |
| 3. Contas sem evento em 24m nao entram no universo (ADR "ativo") | estado `out` na fronteira `<= anchor-24m`; `in_universe=false` na varredura final; CLI real: 248 devs excluidos, sem DELETE (FK NO ACTION respeitada) | DONE |
| 4. Distincao ana negra classe V (ativa, ainda estrela) vs buraco negro (sem atividade de nenhum tipo) | `star` com evento recente mesmo com commits_12m = 0 (classe V e do GU-401); `black-hole` so sem evento de nenhum tipo ha >12m; testes unit nos dois caminhos | DONE |
| 5. Teste com devs em cada fronteira temporal | 27 testes: fronteiras exatas (12m e 24m, dia a dia), null, fora, interior do intervalo, fluxo com fakes, idempotencia, events_raw vazio, corrupcao, CLI | DONE |

## Medicao real (CLI sobre a stack local, 2026-08-13)

`events_raw` com ~4.7M eventos (janela dev 24h ingerida ~2026-08-03), `devs` com 607 linhas:

| Run | Resultado medido |
|---|---|
| 1o run | 4.730.557 devs varridos (95 paginas, ~2min), 359 alterados; varredura final: **248 devs -> in_universe=false**; 4.730.198 do stream sem linha em devs (fatia local so tem org members — contados e logados, regra 6); `pipeline_runs` done rows=4.730.557 |
| 2o run (idempotencia) | **0 alterados, 359 ja corretos, varredura 0** (guard `in_universe = TRUE`); 4.730.557/4.730.557 |

Post-condicao conferida no banco: `SELECT is_black_hole, in_universe, count(*) FROM devs GROUP BY 1,2` =>
`f,f | 248` e `f,t | 359`; `last_event_at` presente nos 359 do universo; `pipeline_runs` stage
`classify-black-holes` status `done`.

`black-hole=0` e HONESTO, nao ausencia de teste: a ancora e 2026-08-03 (~10 dias de dados) e
todo evento local esta a < 12m da ancora. Em producao (backfill desde 2011-02-12) a banda de
12..24m tera devs reais.

Memoria por pagina: 50.000 linhas com 2 campos (~1-2MB JSON); lookups batch por flush
bounded pelo lote; a varredura usa temp table (30M devs > array de parametro de ~240MB).
Nenhum caminho carrega o universo inteiro (regra P0: streaming com backpressure por pagina).

## Achados

- **`max()` de tabela vazia no ClickHouse retorna epoca (1970-01-01), nao null:** o primeiro
  rascunho checava `anchor === null` e ficaria preso no branch errado com events_raw vazio.
  A checagem de vazio passou a ser `count() = 0` (ANCHOR_SQL) — testado com fake.
- **Colisao de nomes no barrel:** `PROCESSED_TEMP_TABLE`/`CREATE_PROCESSED_TEMP_SQL`/
  `INSERT_PROCESSED_TEMP_SQL` ja existiam em galaxy.ts; o barrel do index.ts exporta os dois
  modulos juntos (erro TS2308 no typecheck). Prefixo `BH_` no modulo novo (mesma licao do
  GU-402 com INSERT_RUN_*, que resolveu IMPORTANDO as constantes do stars.ts).
- **Aritmetica de meses:** `setUTCMonth` sem clamp de dia pula mes em bordas de fim-de-mes
  (31-Mar - 1m = 3-Mar); clamp no ultimo dia do mes alvo (28-Fev) — testado.
- **Fuso do DateTime do CH:** JSONEachRow serializa DateTime sem sufixo; sem tratamento, o
  `new Date()` do JS interpretaria hora local e o instante gravado no Postgres deslocaria
  horas em silencio. `toUtcDate` normaliza para UTC (testado).

## Divergencias do backlog

- **Aceite #1 x #4:** o aceite #1 le literalmente diz "sem commit ha >12m => is_black_hole";
  o #4 refina para "sem atividade de NENHUM tipo". Segui o #4 (e o SDD: ana negra classe V e
  "Conta abandonada, AINDA VISIVEL no mapa") — documentado no header e no summary.
- Nenhuma outra.

## Arquivos tocados

- `packages/pipeline/src/classify/black-holes.ts` (novo — motor + funcao pura + SQLs + report)
- `packages/pipeline/src/classify/black-holes.test.ts` (novo — 27 testes)
- `infra/postgres/migrations/010_black_holes.sql` (novo — colunas do estado temporal)
- `packages/pipeline/src/cli.ts` (CLI `classify-black-holes` + lista no header + subcomando desconhecido)
- `packages/pipeline/src/index.ts` (export do modulo classify)
- `packages/pipeline/src/db/migrate.test.ts` e `src/enrich/coverage.test.ts` (colunas/lista de migrations)
- `docs/progress/github-universe/GU-403/` (commands.txt, outputs/run1, outputs/run2-idempotencia)
