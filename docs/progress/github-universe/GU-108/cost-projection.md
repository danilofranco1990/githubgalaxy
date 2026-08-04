# GU-108 — Projecao de custo e volume do backfill completo (2011-02-12 -> hoje)

**Ambiente medido:** maquina local Windows, ClickHouse 24.8 em `D:\Docker` (data root em **D:**), Postgres local.
**Janela ingerida:** 2026-07-03T14:00Z -> 2026-08-02T14:00Z (**30 dias**, 721 arquivos horarios do GH Archive).
**Janela alvo:** 2011-02-12 -> 2026-08-02 = **5.650,6 dias** / **135.614 horas** / **15,47 anos**.

---

## 1. Medicoes reais (30 dias de GH Archive)

| Metrica | Medido |
|---|---|
| Arquivos `.json.gz` baixados | 721 (30d) |
| Bytes de arquivo baixados | **14,20 GiB** (0,47 GiB/dia) |
| Eventos ingeridos (`events_raw`) | **116.931.380** (~3,90M/dia) |
| Bytes por evento (arquivo) | ~127 B (14,20 GiB / 116,9M) |
| Disco ClickHouse apos merges — `events_raw` | **1,28 GiB** (~10,96 B/linha) |
| Disco das MVs L1 | `commits` 91,24 MiB / `stars` 260,55 KiB / `language` 531 B |
| Disco ClickHouse total (`default`, partes ativas) | **1,37 GiB** / 121.101.529 linhas |
| Disco Postgres (banco inteiro) | **7,887 kB** (`pipeline_runs` 721 linhas / 184 kB; entradas 116.931.380) |
| Taxa parser+insert | 2.376,5 s / 116,93M = **~49,2k eventos/s** |
| Ingest total (download + parse + merges) | 4.053.243 ms = **67,6 min** para 30 dias |

### Fator linear de extrapolacao

```
janela_alvo / janela_medida = 5.650,6 / 30 = 188,35x
```

> O GH Archive passou a TRUNCAR o payload do PushEvent em 2025-11 (sem `size`/
> `distinct_size`/`commits[]`; ver `evidence/mudanca-formato-gharchive-2025.md`), por isso o
> evento hoje comprime em ~127 B quando a media historica (2011-2025) era de ~400-1.500 B/evento.
> Projecao LINEAR e portanto TETO SUPERIOR de disco; a soma real de eventos historicos
> (ADR-escala: ~9B) e menor que a projecao da taxa 2026, porque o volume horario cresceu
> com os anos. As duas arestas estao documentadas abaixo.

---

## 2. Extrapolacao linear para a janela completa

| Recurso | Taxa/dia | x188,35 (linear) | OBS |
|---|---|---|---|
| Arquivo bruto a baixar | 0,473 GiB/d | **2,61 TiB** | Teto: 2026 comprime mais/evento; 2011-2018 tinha muito menos volume |
| Linhas `events_raw` | 3,90M/d | **22,0 bilhoes** | Teto: ADR-escala estima ~9B eventos historicos reais |
| Disco CH `events_raw` | 43,6 Mi/d | **~241 GiB** | Linear; por ~9B eventos reais cai para ~100 GiB |
| Disco CH total (com MVs) | 46,8 Mi/d | **~260 GiB** | Mesma ressalva de escala |
| Linhas MV commits | 4,29M/30d | ~810M | se taxa linear; com volume historico menor, bem menos |
| Parse+insert | 2.376,5 s | **~124 h (~5,2 dias)** | continua a ~49k ev/s |
| Ingest completa | 67,6 min | **~212 h (~8,8 dias)** | inclui download+merges; stream de downloads |

**Leitura honesta para o gate:** o backfill completo baixa **~1,0-2,7 TiB** de arquivo e ocupa
**~100-260 GiB** no ClickHouse. O dominante do ciclo e o DOWNLOAD, nao o parse (parse cabe em
~2-5 dias). O raw `.json.gz` retido no disco **e o maior custo de espaco**.

---

## 3. Custo mensal recorrente (producao em D: local, sem servidor)

| Item | Estimativa mensal | Nota |
|---|---|---|
| ClickHouse (novo mes de ingestao continua) | ~+1,3 GiB/mes | feature raw; com full fica dentro da folga |
| Postgres (721 runs / mes) | ~+0,2 MB/mes | `pipeline_runs` 255 B/linha; dados de L3 ficam em disco de modelos, nao raw |
| Arquivo `.json.gz` novo | ~+14,2 GiB/mes se retido | se NAO retido, 0 (reprocessavel so por re-download) |
| CDN/R2 (tiles + shards por egress) | ~2-5 GiB/mes | primeira render completa ~1-2 GiB (36 B/estrela x 30M + overhead); navegacao por viewport ~delta pequeno; egress cacheado |

Custo monetario recorrente: **R$0** (infra em disco local; R2/Pages gratuito; sem servidor —
ADR-hospedagem). O custo relevante e DISCO + TEMPO, nao conta.

---

## 4. Comparacao com o teto do owner

**NAO HA TETO DOCUMENTADO.** Varredura por "orcamento", "budget", "teto" em SDD, ADRs,
`docs/plans` e backlog: nenhum. O unico teto material relevante e o **disco local disponivel
para o data root do Docker** (ClickHouse vive em `D:\Docker`, o `C:` nao tem espaco).

**Disco `D:` livre medido: 521,8 GiB.**

| Cenario | Arquivo retido + CH | Total | Cabe em 521,8 GiB? |
|---|---|---|---|
| Full 2011->hoje (linear) | 2,61 TiB + ~260 GiB | **~2,9 TiB** | **NAO** (5,6x acima) |
| Full 2011->hoje (ADR ~9B, raw ~1,2 TiB) | 1,2 TiB + ~100-260 GiB | ~1,3-1,5 TiB | **NAO** |
| Janela 24 meses (taxa 2026) | 345 GiB + ~120 GiB | **~470 GiB** | **SIM** (91% do disco) |
| Janela 12 meses | 172 GiB + ~60 GiB | **~235 GiB** | **SIM** (45%) |

---

## 5. GATE EXPLICITO (criterio de aceite)

**A projecao EXCEDE o espaco disponivel.** O backfill completo (2011 -> hoje) nao cabe no
disco `D:` local tanto na estimativa linear quanto na conservadora/ADR. **NAO foi disparado.**

**Alternativa registrada (escalar ao owner):**

- **Opcao A (recomendada para primeiro universe real):** janela de **24 meses** (2024-08 ->
  hoje). Cobertura de devs ativos recentes ~= universo completo da leitura de brilho
  "12 meses"; disco ~470 GiB < 521,8 GiB (folga ~10%); backfill rodado uma vez e a ingestao
  continua incremental depois. Historico 2011-2023 fica FORA (navegacao "Ascensao/Supernova"
  com dados parciais, declarado honestamente: corte silencioso proibido, tudo no manifest).
- **Janela B — expandir disco**: adicionar ~2-3 TiB em `D:` (ou 2o drive) para rodar 2011->hoje.
  Desbloqueia lentes historicas completas.
- **Janela C — sem retencao de raw**: baixar arquivo, ingerir, APAGAR `.json.gz`
  (zero de espaco extra; raw so e util para re-parse sem re-download, desnecessario ate
  existir mudanca de formato). CH ~100-260 GiB cabe; custo e o proprio download. E o
  cenario de MENOR espaco, mas perde o "reprocessamento sem re-download" do
  ADR-divisao-de-armazenamento.

> **Pendente de decisao do owner:** (1) aceitar janela de 24 meses; (2) comprar disco p/ 2011->hoje;
> (3) descartar retencao de raw. Escalado nesta evidencia (criterio 4/5).

---

## 6. Nenhuma task de L2+ depende do backfill completo

Confirmado no backlog: `dependsOn` de GU-108 e a cadeia de ingestao; GU-1203 (passada
historica completa) e a UNICA que consome o backfill total, e ela e o proprio consumidor do
gate (progress.md: tabela de gates). Tarefas L2-L12 rodam sobre a janela disponivel. Nao ha
bloqueio de pipeline vindo deste gate.

---

## 7. Notas honestas (sem corte silencioso)

- **Metrica de commits/linguagem da janela pode estar zerada** (ver
  `evidence/mudanca-formato-gharchive-2025.md` e ADR de re-sourcing). O gate de custo NAO
  depende dessa metrica — volume de arquivo e disco independem do payload — entao a projecao
  acima vale mesmo com a MV `mv_dev_language_monthly` zerada. Colateral: como o payload novo
  e menor, parte da projecao linear mistura os dois formatos e segue como teto.
- **Taxa de 2026 maior que a media historica:** linear = teto; para custo-real usar
  ~9B eventos (ADR) e ~1,2 TiB raw.
- **Download e o dominante:** 135k horas de arquivos; conectividade e o gargalo — a
  ~30 Mbps (3,75 MB/s), baixar 1,2-2,7 TiB leva de ~5 a ~23 dias de download continuo;
  para a janela de 24 meses (172-345 GiB), ~2-9 dias. Com banda 24/7 e viavel.