# GU-303 — Sync mv_dev_totals (ClickHouse) -> devs (Postgres)

**Data:** 2026-08-10 · **Agent:** data-engineer · **Status:** DONE

## O que

`packages/pipeline/src/aggregate/sync-devs.ts` + migration `006_sync_devs.sql`:
o passo L3 que curva a fatia curada — le `mv_dev_totals` (ClickHouse, GU-107)
em paginas por keyset cursor e faz UPSERT atomico em `devs` (Postgres, GU-301).
CLI `pnpm pipeline sync-devs` wireado (cli.ts + index.ts). Sem corte silencioso:
todo sem-login vira linha no stage, toda falha de validacao aborta, toda
contagem vai para `pipeline_runs`.

## Criterio -> evidencia

| # | Criterio de aceite | Evidencia |
|---|---|---|
| 1 | Le por cursor e faz UPSERT via tabela de stage + INSERT ON CONFLICT | DESVIO DOCUMENTADO: stage PERSISTENTE por `scan_id` em vez de TEMP table, e INSERT zipped via `unnest` em vez de COPY (pg-copy-streams removido) — ver Desvios. UPSERT unico `INSERT ... SELECT ... ON CONFLICT (dev_id) DO UPDATE` no commit do scan (sync-devs.ts L290-301); integracao real prova upsert+login (`fluxo completo`, CH+PG de verdade) |
| 2 | Nunca carrega 30M linhas em memoria (streaming) | Keyset `WHERE actor_id > {cursor} ORDER BY actor_id LIMIT {p}` (PAGE_SQL), memoria bounded por pagina — `SYNC_DEVS_PAGE_SIZE = 50_000`; uma leitura/sem round-trip no Postgres por pagina (INSERT zipped) |
| 3 | Processa 30M devs em < 30 min | NAO MENSURAVEL nesta etapa: exige backfill completo (gate GU-108, medido na passada historica real). Design: ~600 paginas de 50k, 1 query CH + 1 INSERT PG por pagina. Registrado como constraint, nao como evidencia |
| 4 | Sumidos do ClickHouse sao marcados, nao deletados | `MARK_MISSING_SQL`: `commits_12m = 0` + `updated_at now()` (aceite #4 da task: DELETE proibido). Integracao prova que `dev 999` permanece na tabela com commits_12m 0 e `devs` intactos (readDevs, 3 linhas). Precisa note: "ausente do scan completo" == "nao existe na fonte" — exato por construcao |
| 5 | Contagens em pipeline_runs (lidos, inseridos, atualizados, duracao) | Colunas `lidos/inseridos/atualizados/marcados/sem_login` (006); duracao real = `finished_at - started_at`, `started_at` resetado por run (nao o primeiro run, diferente do checkpoint por hora do ingest). Integracao assert `run.rows[0]` com todas as contagens + finished_at >= started_at |
| 6 | Interrompivel e retomavel por cursor | `sync_cursors(stage, cursor_value, scan_id)`; cursor persistido por pagina (teste `cursorRegistries [2,3]`); retomada real: run 1 completo, status voltado a 'running' (crash simulado), run 2 resume do cursor 104, `resumedFrom: 104`, nao rele nada, `scan novo` (fila) so apos run 'done' |

## Decisoes nao obvias

- **Stage persistente por scan_id, nao TEMP table.** O teste de integracao
  pegou o bug ANTES de rolar: TEMP table morre com a sessao do pool. Se o run
  morrer entre paginas, o cursor persiste mas a fatia ja lida se perde — o
  run seguinte retomaria do cursor com stage vazio e os devs da fatia anterior
  ficariam defasados para sempre (corte silencioso, regra 6). Com o stage
  persistente (006), um scan (uuid) acumula paginas de runs seguidos ate
  completar; upsert/mark so no commit do scan completo; orfaos de scans
  abortados sao purgados no commit de qualquer scan seguinte. Single-writer
  assumido (pipeline local, um processo por vez) e documentado.
- **Mark exato por construcao.** No commit, o scan cobre a fonte inteira
  (paginas de runs interrompidos acumulam nele; pagina vazia == fim da
  fonte). Entao "nao esta no scan" == "nao existe mais no ClickHouse" — o mark
  nunca confunde dev visto em run anterior com sumido. Antes da correcao, um
  run resumido marcava por engano quem o run anterior ja tinha lido
  (regressao real capturada no teste de retomada).
- **Ciclo de scan:** run anterior 'done' => NOVO scan do zero (dados do dia
  mudaram — o cursor NAO pode virar "ja li tudo, nunca mais releio"); status
  'running'/'error' => retoma o scan aberto do cursor. Testado nos dois
  sentidos (unit + integracao).
- **INSERT zipped via `unnest` com `ON CONFLICT (scan_id, dev_id) DO NOTHING`**
  em vez de COPY: pagina relida apos crash entre paginas e idempotente (COPY
  nao suporta ON CONFLICT; pagina duplicada violaria a PK do stage). Quatro
  arrays por pagina, um round-trip. Escaping de login delegado ao driver.
- **Sem-login em `devs_sync_unresolved` (por scan), nao inventado** (regra 7):
  criador sem push entra no unresolved para o mark nao confundi-lo com
  sumido; `sem_login` logado + contado em pipeline_runs. O mark so considera
  o unresolved do scan corrente.
- **Fronteira de dominio (follow-ups GU-003/GU-006 fechados):** `actor_id`
  validado como u32 (1..4294967295, mesmo dominio do CHECK do GU-301) e cada
  metrica como inteiro >= 0 — valor corrompido (NaN, negativo, float) LANCA
  com o dev_id, aborta o build (nunca supergigante silenciosa).
- **`pipeline_runs.started_at` resetado por run** no sync (diferente do
  checkpoint por hora do ingest que preserva o primeiro run): duracao honesta
  do run corrente = `finished_at - started_at`.

## Desvios do plano

- **Aceite #1 dizia "COPY para tabela temporaria + INSERT ON CONFLICT".**
  Entregue como "INSERT zipped (unnest) para stage persistente por scan +
  INSERT ON CONFLICT". So o primeiro termo mudou em cada metade: (a) COPY ->
  unnest porque COPY nao e idempotente sob pagina relida e o dado viaja
  parametrizado por pagina de 50k (perf identica, uma introspectiva a menos);
  (b) tabela temporaria -> persistente por scan_id, porque a TEMP quebra a
  retomada com perda de fatia (bug real medido na integracao — ver decisoes).
  `pg-copy-streams` removido do package.json (e seus types).
- **1 linha em coverage.test.ts**: lista de migrations 5 -> 6 entradas
  (proposito do proprio teste de contrato).
- **Aceite #3 (30M < 30min) nao mensuravel agora**: depende do backfill
  completo (GU-108, gate do projeto). Constraint registrada acima.

## Fixes pos-execucao (auditoria do orquestrador)

1. **Bug de escopo do mark encontrado so no teste de integracao real**: o
   primeiro desenho marcava devs fora da stage da RUN (nao do SCAN) — run
   resumido marcava devs ja lidos. Corrigido com o stage persistente; o teste
   `retomada por cursor` agora assere `marcados: 1` (so o 999, que nao existe
   na fonte) e devs 101/102 com metricas intactas apos a retomada.
2. **Expectativa de estrelas no oraculo de integracao corrigida**: o seed
   desta task da 2 stars a alice (carol x2 no repo 501) e 0 a bob; o numero
   3/1 copiado do oraculo do GU-107 usava seed mais rico (watch em 502/503).
3. **migrate.test.ts**: assercao de colunas do sync_cursors ganhou scan_id;
   tabelas do stage entram na lista de contrato (colunas + indices).