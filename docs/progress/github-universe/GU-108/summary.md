# GU-108 — Medicao de custo e volume real antes de liberar o backfill completo

- **Agent**: `release-devops` (declarado em `task.agent`)
- **Executado em**: 2026-08-02
- **Camada**: L1 — Ingestao
- **DependsOn**: GU-104 (DONE)

## O que foi feito

Ingestao real de **30 dias do GH Archive** (2026-07-03T14:00Z -> 2026-08-02T14:00Z,
721 arquivos horarios) na maquina local (ClickHouse 24.8 em `D:\Docker`, Postgres local),
medicao pos-merge de disco, tempo, taxas; projecao linear para a janela completa
(2011-02-12 -> hoje = 5.650,6 dias / 135.614 horas / 15,47 anos) em
`docs/progress/github-universe/GU-108/cost-projection.md`.

**Entregavel de codigo:** subcomando `pnpm pipeline stats --report`
(`packages/pipeline/src/ingest/stats.ts` + `stats.test.ts`, ateClador no `cli.ts`) que mede
das fontes reais o que o gate precisa (archive local, disco ClickHouse pos-merge por
`system.parts`, parede de tempo e taxa derivada do Postgres `pipeline_runs`). Nenhum numero
do relatorio e estimado — a extrapolacao para a janela completa fica no
`cost-projection.md`.

## Numeros medidos (30d)

| Metrica | Valor |
|---|---|
| Arquivos .json.gz baixados | 721 (14,20 GiB) |
| Eventos ingeridos | 116.931.380 (~3,90M/dia) |
| Disco CH `events_raw` pos-merge | 1,28 GiB (~10,96 B/linha) |
| Disco CH total (partes ativas) | 1,37 GiB / 121.101.529 linhas |
| Disco Postgres | 7,887 kB (pipeline_runs 721 linhas/184 kB) |
| Taxa parse+insert | ~49,2k eventos/s |
| Ingest total (download+parse+merges) | 67,6 min |

## GATE (criterio 4/5) — resultado

**NAO ha teto de orcamento documentado** (varredura em SDD, ADRs, plano, backlog). O teto
material relevante e o **disco `D:` local: 521,8 GiB livres** (ClickHouse vive em
`D:\Docker`; o `C:` nao tem espaco).

- Full 2011->hoje (linear): ~2,9 TiB total — **NAO cabe** (5,6x acima)
- Full 2011->hoje (ADR ~9B eventos / ~1,2 TiB raw): ~1,3-1,5 TiB — **NAO cabe**
- **Janela 24 meses (taxa 2026): ~470 GiB — CABE (91%)**
- Janela 12 meses: ~235 GiB — cabe (45%)

**Backfill completo NAO foi disparado.** Alternativa registrada (janela de 24 meses) e
escalada ao owner em `cost-projection.md` secao 5 (decisao pendente: 24 meses / expandir
disco / sem retencao de raw).

Criterio 6: confirmado no backlog que nenhuma task de L2+ depende do backfill completo —
todas rodam sobre a janela disponivel; GU-1203 (passada historica) e o unico consumidor
do gate.

## Descoberta colateral (causa-raiz das MVs zeradas)

Durante o probe da MV de linguagem zerada, encontrada **mudanca de formato no GH Archive
a partir de 2025-11-01**: o PushEvent perdeu `payload.size`, `payload.distinct_size` e
`payload.commits[]`. O parser le `payload.distinct_size` -> `0`, zerando commits e
linguagem na janela ingerida. **Nao e bug do pipeline** — provado por isolamento (dbs
probe/probe2 com insert manual disparando as MVs) e por amostras reais 2015-2026.
Detalhes em `evidence/mudanca-formato-gharchive-2025.md`. Consequencia registrada:
backlog GU-109 + ADR re-sourcing (ver arquivos).

## Correcao incidental (bug real pego durante a medicao)

O `downloader.ts` zero-paddava as horas 0-9 no nome do arquivo
(`2026-07-30-00.json.gz`). Medido no GH Archive real: **horas 0-9 sao unpadded**
(`2026-07-30-0.json.gz` existe; `-00` responde 404). Com o padding, 10 das 24 horas
virariam download falho silencioso no backfill (~42% do volume desapareceria sem erro).
Corrigido + 2 testes. (Ver `commands.txt` secao 3.)

## Criterio -> evidencia

| # | Criterio de aceite | Evidencia | Resultado |
|---|---|---|---|
| 1 | Ingerir 30d reais e medir bytes/disco/tempo/taxa | tabela acima; commands.txt | PASS |
| 2 | Extrapolar linear para janela completa em cost-projection.md | secao 2 (fator 188,35x; teto linear vs ADR) | PASS |
| 3 | Projetar custo mensal (CH, Postgres, egress CDN) | secao 3 (R$0 recorrente; +1,3 GiB CH/mes; egress ~2-5 GiB/mes) | PASS |
| 4 | Comparar com teto do owner | secao 4: NAO ha teto documentado; teto material = disco D: 521,8 GiB medido | PASS (escalado) |
| 5 | GATE: se exceder, nao disparar; registrar alternativa 24 meses; escalar | secao 5 + este summary | PASS |
| 6 | Nenhuma task L2+ depende do backfill | secao 6 (dependencias via work/tasks.yaml) | PASS |

## Decisoes nao obvias

- **Projecao linear = teto superior, nao o custo real.** O volume horario do GH Archive
  cresceu com os anos (2011-2018 era muito menor) e o payload 2026 comprime menos
  (~127 B/evento por causa do truncamento do formato novo). A projecao linear (~22B
  linhas, ~2,6 TiB raw) e usada como TETO; a estimativa realista e a do ADR-escala
  (~9B eventos, ~1,2 TiB raw).
- **Custo monetario recorrente e R$0** (ADR-hospedagem: sem servidor, R2/Pages gratu). O
  gate e de DISCO + TEMPO, nao de conta.
- **O raw `.json.gz` retido e o maior custo de espaco** (1,2-2,7 TiB), nao o ClickHouse
  (100-260 GiB). A alternativa "sem retencao de raw" reduziria o disco a ~1/10 mas perde
  re-parse sem re-download — pesou na escalada ao owner.
- **Download e o gargalo de tempo** (banda ~30 Mbps: 2-9 dias p/ 24 meses), nao o parse
  (~5 dias p/ full linear).

## Notas honestas (sem corte silencioso)

- **Metricas de commits/linguagem da janela estao zeradas por causa do formato novo do GH
  Archive** (finding em evidence/). O gate de custo NAO depende delas (volume de arquivo e
  disco independem do payload) e a projecao permanece valida. A correcao da metrica e
  rastreada em GU-109 + ADR.
- **`mv_dev_commits_monthly` soma = 3 em 4,29M linhas** e `mv_dev_language_monthly` = 0
  linhas — reflexo da fonte, nao de regressao do pipeline (prova em evidence/).
- **Teto do owner nao existe**: a comparacao do criterio 4 foi feita contra o recurso
  fisico disponivel (disco D:) e registrada como escalada ao owner.
- **Checkpoint 2026-07-10-14**: removido durante o probe e re-inserido pelo `loadHourFile`
  de investigacao; o reparo `ALTER DELETE` nao executou (timeout no scan de 117M linhas,
  irrelevante — o zero vem da fonte).

## Arquivos

```
docs/progress/github-universe/GU-108/cost-projection.md           (criterio 2-6)
docs/progress/github-universe/GU-108/evidence/mudanca-formato-gharchive-2025.md
docs/progress/github-universe/GU-108/summary.md
docs/progress/github-universe/GU-108/commands.txt
docs/adrs/ADR-20260802-re-sourcing-commits.md                     (decisao de fonte)
docs/adrs/INDEX.md                                                (linha nova)
work/tasks.yaml                                                   (GU-108 DONE; GU-109 TODO)
work/progress.md                                                  (entrada GU-108; GU-109)
packages/pipeline/src/cli.ts                                      (GU-108 — subcomando stats)
packages/pipeline/src/ingest/stats.ts                             (GU-108 — relatorio de metricas)
packages/pipeline/src/ingest/stats.test.ts                        (GU-108 — 5 unit)
packages/pipeline/src/ingest/downloader.ts                        (GU-108 — fix zero-pad hora 0-9)
packages/pipeline/src/ingest/downloader.test.ts                   (GU-108 — 2 testes do gap)
```

## Desbloqueia

- **Gate "Tempo e disco do backfill"** (progress.md) — medido; o backfill completo fica
  condicionado a decisao do owner (24 meses vs expandir disco vs sem retencao de raw).
- GU-109 (re-sourcing de commits) destrava a metrica de linguagem p/ o gate GU-205.
