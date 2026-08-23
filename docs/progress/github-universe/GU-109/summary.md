# GU-109 — Re-sourcing da contagem de commits no formato novo do GH Archive

**Data:** 2026-08-04 · **Agent:** data-engineer · **Status:** DONE
**Evidencia:** `docs/progress/github-universe/GU-109/`

## O que

O GH Archive passou a publicar o PushEvent **sem** `payload.size`, `payload.distinct_size` e
`payload.commits[]` a partir de ~2025-11 (perda de fonte provada no GU-108). O ADR
`ADR-20260802-re-sourcing-commits` (ACCEPTED) decidiu o **caminho conservador**: a metrica
de commits fica oficialmente **indisponivel** para esses eventos — nunca inventada (regras
6/7). Esta task materializa a decisao em quatro pontas:

1. **Parser** (`src/ingest/parser.ts`): resultado do parse ganhou a flag
   `pushCommitCountKnown` — `true` quando PushEvent carrega `distinct_size` finito (inclui o
   0 real), `false` quando PushEvent sem o campo (formato novo ou payload ausente), `null`
   para nao-PushEvent. **Nada muda no schema ClickHouse**: `push_distinct_size` continua 0 —
   nenhum numero inventado chega ao banco.
2. **Checkpoint / cobertura** (`src/ingest/checkpoint.ts`, migration `002_commit_coverage.sql`):
   `pipeline_runs` ganhou `pushes_total` e `pushes_without_count` (BIGINT NOT NULL DEFAULT 0).
   O loader conta, por hora ingerida, os PushEvents parseados e quantos sem contagem; grava no
   checkpoint — loga o AVISO da regra 7 quando ha sem-contagem na hora.
3. **Cobertura no manifest**: `meta.commit_coverage` **obrigatorio** no contrato
   (`packages/schema/src/manifest.ts`), com `window_start`/`window_end`,
   `pushes_with_commit_count`/`pushes_without_commit_count` e `status`
   ('complete'|'partial'|'unavailable'), validado por `refineCommitCoverage` (superRefine): o
   manifest que declara 'complete' com sem-contagem > 0 **nao passa** — regra 6 executavel.
   `aggregate/coverage.ts` consolida a cobertura da janela a partir dos checkpoints 'done'
   (Postgres por chave, nunca ClickHouse).
4. **Re-carga**: `scripts/reingest-window.ts` recarrega os arquivos locais ja retidos da
   janela impactada (>= 2025-11) **sem re-download**, com a retomabilidade/idempotencia do
   loader (GU-103); ao fim, `refreshDevTotals` (GU-107) se a MV existir.

## Por que

Nenhum campo fiel existe no payload novo (`head`/`before` nao contam commits; API por push
nao escala ao volume do backfill — avaliado no GU-108 e nas alternativas do ADR). Zerar o
campo no ClickHouse como antes fabricaria "todo dev sem commits" e maquiaria o gate GU-205 —
regra inviolavel 6 e 7. A cobertura do manifest transforma o corte em **consciencia real**,
mensuravel. GU-109 nao bloqueia L3-L12.

## Nao-objetivos

- **Nao** inventar fallback (sem chute `head`/`before`, sem API por push). ADR seccao
  "Alternativas consideradas" (A e B rejeitadas).
- **Nao** mudar o schema ClickHouse nem o layout do tile (coleira `TILE_SCHEMA_VERSION`
  intacta). A flag do parser e so do parse.
- **Nao** alterar a atribuicao de linguagem como metodo (ADR-atribuicao segue valida); falta
  apenas a metrica da janela recente — e isso que a cobertura agora declara.

## Criterio -> evidencia

| # | Criterio | Evidencia |
|---|---|---|
| 1 | Causa-raiz registrada (GH Archive removeu size/distinct_size em ~2025-11) | `docs/progress/github-universe/GU-108/evidence/mudanca-formato-gharchive-2025.md` |
| 2 | Fonte alternativa definida com exato satisfazendo metrica honesta, sem chute | `docs/adrs/ADR-20260802-re-sourcing-commits.md` (ACCEPTED) |
| 3 | Parser marca metrica indisponivel na janela nova sem inventar numero | `src/ingest/parser.ts` + `parser.test.ts` (40 testes, 6 do GU-109) + ingestao real em `commands.txt` (154.231/154.231) |
| 4 | Re-carga da janela impactada (>= 2025-11) com o parser novo | `scripts/reingest-window.ts` executado (idempotente) + 721 horas reingeridas com a contagem nova gravada (110.728.074 pushes) |
| 5 | MVs consistentes com oraculo independente no cenario re-sourcado | ClickHouse real: `sum(commits)=0` na `mv_dev_commits_monthly` e `rows=0` na `mv_dev_language_monthly` == oraculo (fonte sem contagem -> 0 a somar) |
| 6 | Manifest registra cobertura parcial da metrica (regra 6, sem corte silencioso) | `meta.commit_coverage` obrigatorio + `refineCommitCoverage` + 13 testes novos; `commitCoverageFromRuns` real: `status='unavailable'`, janela `2026-07-03..08-03`, 110.882.305 sem contagem / 0 com |

## Decisoes nao obvias

- **Flag so no parse, nunca no banco** (ADR ponto 1): `push_distinct_size` permanece 0. A
  flag viaja pelo resultado do parse, o loader conta, o checkpoint/manifest registram. O
  schema ClickHouse e o schema do tile nao mudam.
- **`pushes_with_commit_count` e derivado** (`total - sem`), como `constellations_included`
  = `included` do total — a soma ao lado do incluido, padrao ja estabelecido no GU-005.
- **'unavailable' e o estado honesto das 721 horas do GU-108**: runs pre-migration 002 tem os
  campos puxando 0 via DEFAULT -> `pushes_total=0` -> 'unavailable', nao 'complete'. Teste
  `coverage.test.ts` "checkpoints done com sum 0".
- **`--window 1h` do backbone nao existe no CLI** (GU-104 aceita `24h|30d|full`). O equivalente
  fiel e `--from D --to D` (mesma data -> 1 hora), que foi o executado. Divergencia do backlog
  registrada, nao silenciada.
- **Contagem de `pushes_total` e so PushEvents parseados**, nao linhas: WatchEvent/CreateEvent
  nao entram (teste de cobertura do loader com 4 pushes + 2 nao-push).
- **Sem commitCoverageFromRuns no ClickHouse**: cobertura e toda de `pipeline_runs`
  (Postgres), barata por construcao (agregacao de uma tabela pequena, leitura por chave).

## Verificacao

`task.verify` (aplicado e ampliado):

```
pnpm --filter @gu/pipeline test src/ingest/parser.test.ts  -> 40/40 PASS
pnpm -r typecheck                                          -> 5/5 PASS
pnpm -r test                                               -> 307 (schema) + 139 (pipeline) PASS
pnpm lint                                                  -> 5/5 PASS
pnpm pipeline ingest --from 2026-08-03 --to 2026-08-03     -> hora do formato novo, 154.231/154.231 + AVISO regra 7
npx tsx scripts/reingest-window.ts --from 2026-08-02 --to 2026-08-02 -> idempotente (15 skip, 9 gaps honestos)
```

Saida real completa em `commands.txt` e `outputs/`.