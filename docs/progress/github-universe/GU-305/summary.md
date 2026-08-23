# GU-305 — Teste de reconciliacao ClickHouse vs Postgres

**Data:** 2026-08-12 · **Agent:** test-engineer · **Status:** DONE

## O que foi feito

`packages/pipeline/src/aggregate/reconcile.ts` (motor da reconciliacao L3-05 exigida pelo
ADR-20260728-divisao-de-armazenamento, risco R-08), migration `008_reconcile_runs.sql`
(auditoria dos runs + devs divergentes), CLI `pipeline reconcile [--gate]` e wire automatico
ao fim de `sync-devs` e `sync-universe`. 37 testes novos (32 unit + 5 integracao real
CH+PG). Suite: **638/638** (schema 307 + pipeline 331; antes 601).

## Decisoes centrais (documentadas no header de reconcile.ts)

1. **Amostra no ClickHouse (dono dos dados)** — `ORDER BY cityHash64(actor_id) LIMIT n`:
   pseudo-aleatoria e **determinista para a mesma fatia** (mesmo dado -> mesmo sample ->
   diagnostico reproduzivel). cityHash64 sobre ids numericos e uniforme (nunca `id % k`,
   que so amostraria multiplos). Tamanho real SEMPRE no log (regra 6).
2. **Contrato do sample** — o sync GU-303 so copia devs COM login (criador sem push fica
   em devs_sync_unresolved). A classificacao de login vem do proprio CH (argMaxMerge, a
   MESMA fonte do sync): sem login = excluido mas CONTADO+logado (nunca divergencia falsa);
   com login ausente do PG = divergencia 100% registrada como `missing_in_postgres`
   (o caso exato do sync parado no meio).
3. **Contagens literais (aceite #2)** — `count(devs)` vs `count()` em mv_dev_totals
   (1 linha por actor por construcao do refresh). `PG > CH` TAMBEM diverge: orgs/marcados
   legitimos aparecem, mas fatia crescendo alem da fonte tambem e sinal; as duas contagens
   vao para o log para o operador ver a composicao do delta.
4. **Limiar 0,1% estrito** — `RECONCILE_THRESHOLD` env / `--threshold`, default 0,001;
   divergencia `==` limiar passa, `>` falha (testado na borda). Divergencia por dev E por
   agregado: um dev maluco entre 10k falha isolado (o agregado nao mascara).
5. **Alerta sem crash** — divergencia grava `reconcile_runs.status='divergent'` +
   `reconcile_divergences` (dev_id, metrica, esperado, atual, divergencia) e loga o alerta.
   O run do pipeline TERMINA (exit 0). Quem aborta e o `pipeline reconcile --gate` (exit 1)
   — o caminho que o GU-1201 (build-universe) usa.
6. **Onde roda** — fim de `runSyncDevs` E fim de `runSyncUniverse` (auto, default, nunca
   opt-in): os pontos onde devs acabou de ser sincronizada. NAO no orquestrador de ingest:
   la o mv_dev_totals esta stale (refresh roda no sync) — reconciliar stores defasadas
   produziria alerta falso permanente.
7. **Amostra pequena** — fatia menor que o sample pedido amostra a fatia inteira (LIMIT
   nao inventa linhas); sempre logado.

## Mapeamento criterio → evidencia

| Criterio | Onde | Prova |
|---|---|---|
| 1. Amostra 10.000 devs compara commits_total e commits_12m | `sampleFromClickHouse` + `classifySample` | unit (saudavel/defasado/fronteira) + integracao: 2/2 devs comparados, injecao em cada metrica detectada com esperado/atual |
| 2. count(devs) vs count distinct actor_id no CH | `compareCounts` + `CH_COUNT_SQL`/`PG_COUNT_SQL` | unit (999/1000 passa, 998/1000 falha, PG>CH falha); integracao 3/3; real: 0 vs 4.013.364 -> 100% detectado |
| 3. Falha se divergencia relativa > 0,1% | `exceedsThreshold` (borda ESTRITA) | unit: 0,001 == limiar passa, +1 ulp falha |
| 4. Roda automaticamente ao fim de cada pipeline run | `reconcileAfterSyncs` no fim de runSyncDevs e runSyncUniverse | **real**: fim de `pnpm pipeline sync-universe` rodou reconcile sozinho (run 2, "ALERTA: reconciliacao DIVERGENTE detectada (run 2)") |
| 5. Alerta com dev_ids divergentes registrados | migration 008 + `recordReconcileRun` | integracao: reconcile_divergences com (101, commits_total, 12, 5012); real: 30.000 linhas em reconcile_divergences (10k por run, 3 runs) |
| 6. Teste do proprio teste | injecoes 1-4 na integracao | UPDATE commits_total (+5000) detectado; UPDATE commits_12m (+500) detectado; dev so no PG detectado (contagem); DELETE de dev com login detectado (missing) |

## Verificacao

- `pnpm --filter @gu/pipeline test src/aggregate/reconcile.test.ts` — **37/37** (verify oficial)
- `pnpm -r typecheck` — 5/5 pacotes, 0 erros
- `pnpm lint` — 0 problemas
- `pnpm -r test --maxWorkers=1` — **638/638** (schema 307 + pipeline 331; antigo 601)
- CLI real (stack local, PGPORT=5434):
  - `pnpm pipeline reconcile` — detectou pg=0 vs ch=4.013.364 (100%), run 1 'divergent' registrado
  - `pnpm pipeline reconcile --gate` — exit 1 ("gate REPROVADO", run 3) — o caminho de aborto
    do GU-1201 provado em dados reais
  - `pnpm pipeline sync-universe --page-size 5000` — orgs 607 + repos + metrics 4.265.906 linhas
    (133s), **reconcile automatico ao fim**: 99,98% de divergencia, run 2 'divergent',
    10k devs em reconcile_divergences, exit 0 (alerta sem crash).

## ACHADOS (para follow-up — nao desta task)

1. **GU-303/GU-304: `Field value too long` no ClickHouse com pageSize 50.000 em dados
   reais.** `LOGINS_SQL` (sync-devs) e `REPO_NAMES_SQL` (sync-repos) passam
   `{ids:Array(UInt32)}` com uma pagina inteira de ids (50k) via query_params HTTP; o
   ClickHouse 24.8 rejeita o campo de formulario (~>450KB). Testes de integracao usavam
   paginas minusculas e nunca exercitaram. Workaround usado no real: `--page-size 5000`.
   **Fix sugerido**: chunk do IN em blocos (ex. 5k) ou trocar o formato de transporte.
2. **GU-303: sync-devs NAO COMPLETA em dados reais — colisao de login em `devs_login_uidx`
   (loop permanente).** O scan leu todos os 4.013.364 devs (803 paginas) e o commit final
   abortou com `duplicate key value violates unique constraint "devs_login_uidx"`: um login
   renomeado no GitHub fica como argMax vencedor no MV para o dev antigo SEM pushes apos a
   renomeacao, enquanto outro dev adotou o login; a fatia PG valida UNIQUE. GU-303 documenta
   a colisao como "relanca" (decisao 9), mas com cursor no fim + stage cheio o run seguinte
   retoma o MESMO scan e falha de novo — retry infinito. **Fix sugerido**: dev cujo login
   colide vira unresolved do scan (regra honesta, sem login inventado) — e o mark/purge
   precisa tratar o caso.
3. **Dados do dev stack sem contagem de commits** (commits_total = 0 para todos): o ingest
   local rodou com o formato novo do GH Archive sem contagem (ADR-20260802). NAO e bug da
   reconciliacao — ela reporta o CH fielmente (esperado 0).

## Desvios e notas ambientais

- Migrations 007/008 aplicadas no stack local (estava em 006) via `pnpm migrate:up` (runner
  forward-only do GU-203). DDL de mv_dev_totals aplicado no ClickHouse local (nunca tinha
  sido — refresh falhava com UNKNOWN_TABLE).
- `pnpm -r test` roda com `PGPORT=5434` (porta remapeada do GU-304).
- Verficacao real ficou no estado "sync-devs incompleto" (colisao GU-303) — reconciliacao
  registrou esse estado honestamente (runs 1 e 2 'divergent') em vez de maquiar.