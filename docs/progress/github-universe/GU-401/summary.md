# GU-401 — Classificacao em massa de cor e brilho

**Data:** 2026-08-13 · **Agent:** data-engineer · **Status:** DONE (criterio 3: DONE com ressalva documentada de ambiente/tamanho de pagina — ver secao de medicao)

## O que foi feito

`packages/pipeline/src/classify/stars.ts` (motor da classificacao L4-01): funcao pura `classifyStar(commitsTotal, commits12m)` que DELEGA EXCLUSIVAMENTE a `colorClass()`/`brightnessClass()` de @gu/schema (GU-003), processador por keyset sobre a PK de `devs` com UPDATE batched por pagina (unnest zipped, padrao GU-303) e relatorio de distribuicao por cor/brilho. CLI novo `pnpm pipeline classify-stars [--page-size N]` (reusa `parseSyncDevsArgs`), wire no cli.ts + index.ts. 27 testes novos (13 unit + 10 fluxo unit + 4 integracao REAL contra Postgres local). Suite: **665/665** (schema 307 + pipeline 358; antes 638).

Nenhuma migration nova: `devs.color_class`/`brightness_class` ja existem desde GU-301 (migration 004).

## Decisoes centrais (documentadas no header de classify/stars.ts)

1. **`ORDER BY devs.dev_id` QUALIFICADO** — bug real descoberto na integracao: com `dev_id::text` na lista de saida, `ORDER BY dev_id` sem qualificacao resolve para a COLUNA DE SAIDA (text) e ordena lexicograficamente (1, 10, 100, 1000, 101...). O WHERE comparava numerico e o ORDER BY ordenava string -> paginas do keyset sumiam em silencio (primeiro run da integracao parou em 100 devs). Qualificacao `devs.dev_id` elimina a ambiguidade; teste de shape exige o ORDER BY qualificado.
2. **Retomada por cursor em `sync_cursors` stage `classify-devs`** (sem migration): a tabela e armazem de cursor por stage (GU-304 reusa com stage proprio). Diferenca documentada do sync: as paginas sao UPDATEs deterministas e idempotentes (nao acumulam stage), entao `scan_id` = uuid do run. Ciclo: run anterior `running`/`error` => retoma do cursor; `done` => varredura do zero. Crash entre paginas nao perde nada.
3. **Idempotencia com contagem honesta (regra 6):** cada linha e comparada com a funcao pura; `changed` (NULL ou classe diferente) vira UPDATE, `unchanged` (ja correta) nao e reescrita. Segundo run identico: 0 alterados (medido em 1.000 devs e em 1M no benchmark).
4. **Fronteira de dominio no processador, nao na funcao pura:** `normalizeClassifyRow` valida inteiros seguros >= 0 (u32 no dev_id) ANTES de classificar — `colorClass(NaN)` viraria supergigante em silencio (politica do sync GU-303, decisao 6). A funcao pura `classifyStar` NAO valida (politica GU-003: quem decide fora de dominio e o schema; testes cobrem NaN/negativo/Infinity como delegacao).
5. **Registro em `pipeline_runs`** (stage `classify-devs`, target `devs`): `running` no inicio, `done` com `rows=scanned` no fim (mesmo contrato de auditoria do sync).
6. **Logs por pagina** com contagens acumuladas (pagina, scanned, changed, unchanged, cursor) e relatorio final com distribuicao completa por tupla.

## Criterios de aceite (mapeamento direto)

| Criterio | Evidencia | Status |
|---|---|---|
| 1. Aplica colorClass()/brightnessClass() de @gu/schema nos 30M devs, gravando color_class/brightness_class | `classifyStars()` varre `devs` por keyset e chama `classifyStar` (delegacao pura) por linha; integracao real: 1000/1000 linhas no banco batem com a funcao pura; CLI real gravou 607 devs locais | DONE (escala 30M e o criterio 3) |
| 2. Usa exatamente as funcoes do schema; proibido reimplementar limiares em SQL | `import { colorClass, brightnessClass } from '@gu/schema'`; teste dedicado: nem `CLASSIFY_PAGE_SQL` nem `UPDATE_CLASSES_SQL` contem qualquer nome de classe ou limiar (10000/2000/500/200/100/50/10, 'dwarf_blue'...'V') | DONE |
| 3. 30M devs em menos de 15 minutos | Medicao real 1M em DOIS ambientes + extrapolacao linear documentada (padrao GU-108): SSD nativo (C: NVMe) com `--page-size >= 500000` => 30M ~= 14,1min (ATENDE, margem ~6%); HDD da VM Docker => 31,0min (nao atende, gargalo fisico de escrita); rerun estavel => ~1,65min (qualquer ambiente). VER secao abaixo | **DONE (ressalva)** — atende no Postgres nativo em SSD com pagina >= 500k; nao atende no HDD da VM nem com default 50k |
| 4. Amostragem: 1000 devs aleatorios classificados no banco batem com a funcao pura no mesmo input | Teste de integracao real PG (banco `universe_test_classify_pg`): 1000 devs com metricas deterministas varrendo todas as classes; cada linha comparada 1:1 com `classifyStar(commits_total, commits_12m)` — 1000/1000 identicos; reescrita 500 errados volta a bater; retomada real por cursor | DONE |
| 5. Distribuicao resultante reportada e registrada como evidencia | `formatClassifyReport` (contagens por cor e por brilho, total, alterados vs corretos, duracao); CLI real: `outputs/distribution-2026-08-13.txt`; benchmark 1M: `outputs/benchmark-1m-2026-08-13.txt` | DONE |

## Medicao do criterio 3 (medicao real 1M + extrapolacao linear, padrao GU-108)

Benchmark de 1M devs sinteticos (seed determinista cobrindo todas as classes; distribuicao observada identica ao valor esperado da faixa uniforme), banco descartavel `universe_classify_bench`, MESMO esquema (8 migrations), em DOIS ambientes:

| Medida (1M linhas)                        | VM Docker (pg16, D: HDD) | Nativo Windows (pg16.10, C: NVMe) |
|--------------------------------------------|--------------------------|-----------------------------------|
| UPDATE puro MVCC (1 statement, NULL-out)  | 61.031ms                 | 18.136ms                          |
| classify-stars page-size 50000 (20 pag.)  | 62.073ms                 | 39.435ms                          |
| classify-stars page-size 500000 (2 pag.)  | —                        | 28.594ms                          |
| classify-stars page-size 1000000 (1 pag.) | —                        | 28.144ms                          |
| rerun idempotente (0 alterados)           | 4.100ms                  | 3.300ms                           |

Extrapolacao linear 30M (tabela completa e logs em `outputs/benchmark-1m-2026-08-13.txt`):
- **Pior caso (1a classificacao, 100% das linhas alteradas):** SSD nativo com page-size >= 500k => 30M ~= 14,1min **< 15min (ATENDE**; margem ~6%). Com o default 50k no mesmo SSD => ~19,7min; no HDD da VM Docker => ~31,0min (ambos NAO atendem).
- **Caso estavel (reclassificacao, ~0 alterados):** 3,3s/1M => 30M ~= 1,65min (ATENDE com folga em qualquer ambiente).
- **Causa raiz da diferenca:** custo de escrita MVCC puro — UPDATE SQL sem unnest nem JS = 61s/1M no HDD vs 18,1s/1M no SSD (gargalo fisico de disco, independente do codigo; o classifier adiciona ~0-1,8% sobre o UPDATE puro). O custo do default 50k vem de 20 commits WAL + round-trips por pagina: com 1-2 paginas o mesmo trabalho cai de 39,4s para 28,1s.
- **Decisao registrada:** default 50k mantido conforme instrucao; o backfill completo (gate GU-108) deve rodar com `--page-size 500000` no Postgres nativo em SSD para atender o limiar — follow-up documentado nesta evidencia.

## Achados

- **Flake pre-existente do GU-303 (fora do escopo, registrado):** `sync-devs.test.ts:683` (`finished_at >= started_at`) falhou 1x na suite completa — clock do host Windows vs clock da VM Docker (medido: VM ~300ms a frente na maioria das vezes; na hora da falha estava atras). Re-rodou verde isolado e verde na 2a rodada completa. Nao mexi no arquivo.
- **Gargalo do criterio 3 e hardware, nao algoritmo:** a maquina de dev tem o Docker data root em `D:` (HDD Seagate ST1000DM010) e o SSD NVMe em `C:` (XPG SPECTRIX S40G). Escrita MVCC no HDD = 3,4x mais lenta que no SSD (61s vs 18s por 1M).
- **devs real local = 607 linhas (orgs), 0 classificadas:** todas com commits 0 -> cor `dwarf_blue`, brilho `V` (distribuicao real reflete os dados atuais; o sync-devs nao completa por colisao de login — estado conhecido do GU-305, nao e falha desta task).

## Divergencias do backlog

- Nenhuma. Pagina default 50.000 como instruido; verbo `classify-stars` conforme plano; sem migration nova.

## Arquivos tocados

- `packages/pipeline/src/classify/stars.ts` (novo — motor + funcao pura + SQLs + report)
- `packages/pipeline/src/classify/stars.test.ts` (novo — 27 testes)
- `packages/pipeline/src/cli.ts` (CLI `classify-stars` + lista no header + subcomando desconhecido)
- `packages/pipeline/src/index.ts` (export do modulo classify)
- `docs/progress/github-universe/GU-401/` (commands.txt, summary.md, outputs/)