# GU-605 — Comando build-universe orquestrando L3 a L6

**Data:** 2026-08-17 · **Agent:** data-engineer · **Status:** DONE

## O que foi feito

`packages/pipeline/src/build-universe.ts` — orquestrador do build inteiro do universo em um
único comando: `pnpm pipeline build-universe [--dry-run] [--threshold N]`, executando as 13
etapas na ordem L3→L6:

```
coverage-gate -> reconcile -> classify-stars -> classify-galaxies ->
classify-black-holes -> apply-opt-out -> classify-nebulas ->
classify-constellations -> spatialize-galaxies -> spatialize-stars ->
octree -> tiles -> publish
```

- Wire no CLI (`src/cli.ts`): subcomando `build-universe` com `--dry-run`/`--threshold`
  (default 85), re-export de `runBuildUniverse`/`parseBuildUniverseArgs`; `src/index.ts`
  re-exporta o módulo.
- **Gate de cobertura (GU-205)** roda ANTES de tudo (`assertLanguageCoverageGate`): aborta
  com exit 1 e mensagem clara se a métrica estiver `unavailable` ou abaixo do limiar — o
  gate **nunca** passa com "85% maquiado"; o histórico honesto é persistido mesmo em 0%
  (regra 6).
- **Reconcile (GU-305)** roda em seguida: divergência > 0,1% aborta antes de classificar.
- **Checkpoint por etapa**: cada etapa grava `pipeline_runs` (running → done/error) com a
  contagem honesta de linhas processadas (aceite de auditoria; regra 6). Falha em qualquer
  etapa: `UPDATE ... status='error'` com a mensagem, relatório PARCIAL impresso, exit 1 —
  e o `publish` (última etapa) nunca roda, então **nenhuma versão parcial é publicada**.
- **Lock anti-concorrência**: advisory lock do Postgres (`pg_try_advisory_lock(0x47554e42)`
  = "GUNB") em conexão dedicada; lock em uso → nada executado, exit 0 (build já em
  andamento é sucesso). **DESVIO do aceite nº 5** (Redis): não existe Redis no runtime
  (CLAUDE.md — "Nem API, nem Redis em runtime"); o lock transacional do próprio PG é o
  mecanismo disponível e foi a decisão tomada nesta implementação. `--dry-run` não adquire
  lock.
- **Validação da fatia antes do octree** (anti-corte silencioso): galáxia inexistente →
  aborta citando o dev_id; `galaxy_id NULL` → aborta citando a contagem; `EXCLUDED_COUNTS`
  sem linha (tabela devs sumiu) → aborta. Nada é descartado em silêncio.
- `--dry-run` executa tudo (gate, reconcile, classificação, spatialize, octree, tiles,
  relatório final com tamanhos crus/brotli) **menos** upload ao R2/S3 e troca do ponteiro
  `latest`.

## Decisões centrais (documentadas no header de build-universe.ts)

1. **Ordem das etapas**: `coverage-gate` e `reconcile` são gates (abortam); `apply-opt-out`
   antes da classificação de galáxias (opt-out vale para tudo — regra 8); `publish` é
   sempre a última (nada publicado parcial).
2. **Contagem por etapa**: rows = métrica principal de cada módulo (commits_total,
   sample.compared, scanned, deletedDevs, nebulas, constellations, galaxyCount, positioned,
   totalStars, nós do tile, tiles upados) — nunca "1" genérico; auditoria confere o número
   ao lado da etapa.
3. **Dry-run com gate real**: o gate de cobertura RODA no dry-run (um dry-run que não
   valida o gate esconderia o estado real do dado).
4. **Lock**: `pg_try_advisory_lock` (não bloqueia — um segundo build falha rápido com
   "outro build-universe em andamento"); `pg_advisory_unlock` no `finally` sempre executa
   (mesmo com falha no corpo), liberando a conexão dedicada; lock em uso → exit 0 (a
   semântica é "não fiz nada porque outro já estava fazendo", não erro).

## Mapeamento critério → evidência

| Critério | Onde | Prova |
|---|---|---|
| 1. Executa reconcile → classify → spatialize → octree → tiles → publish | `BUILD_TARGETS` (13) + `runBuildStep` | unit: ordem exata running+done das 12 etapas do dry-run; publish só no modo real |
| 2. Gate de cobertura antes de começar; aborta < 85% | `assertLanguageCoverageGate` | unit: sem medição → exit 1 "NAO VERIFICADO"; 0% → "REPROVADO ... 0.00% < 85%"; 100% → PASS e fluxo segue; real: `unavailable` abortou com mensagem clara |
| 3. Reconcile aborta > 0,1% | `runReconcile` + `RECONCILE_THRESHOLD` | unit: 100 PG vs 0 CH → exit 1 "reconcile DIVERGENTE" antes de classificar; 0 vs 0 → PASS |
| 4. Início/fim/contagens por etapa em pipeline_runs | INSERT running → INSERT done (rows) / UPDATE error | unit: 12×2 registros `['running','done']` com rows corretos (coverage-gate 1000, reconcile 0, octree 3, tiles 1); falha → running+error com mensagem |
| 5. Lock anti-concorrência | `tryAcquireBuildLock`/finally unlock | unit: try+unlock na mesma sessão (2 calls, "lock do build liberado"); em uso → exit 0, nada executado; **desvio: advisory lock PG no lugar de Redis** (ver acima) |
| 6. --dry-run sem upload nem ponteiro | `dryRun` no `runBuildUniverse` | unit: relatório "publish: dry-run — 1 tiles seriam subidos", sem `SELECT coverage_pct FROM language_coverage_history` (publish não consulta); real: "sem upload nem ponteiro", sem lock |
| 7. Falha não deixa versão parcial | publish é a última etapa; catch imprime relatório parcial + exit 1 | unit: falha no classify-stars → 11 etapas done + error + exit 1; publish sem medição → `PublishDataUnavailableError` + exit 1 |

## Verificação

- `pnpm -r typecheck` — 5/5 pacotes, 0 erros
- `pnpm lint` — 0 problemas (3 erros corrigidos: 2 imports mortos em build-universe.ts,
  no-this-alias no fake do teste)
- `pnpm --filter @gu/pipeline test src/build-universe.test.ts` — **30/30** (unit, fakes
  FakePool/FakeClickHouse com roteamento por substring; sem banco)
- `pnpm --filter @gu/pipeline test src/cli.test.ts` — **3/3** (verify oficial da task)
- `pnpm --filter @gu/pipeline test` — 36/36 arquivos, **708/710** (2 skipped pré-existentes);
  ver nota do flake abaixo
- CLI real (stack local, PGPORT=5434): `pnpm pipeline build-universe --dry-run` — conectou
  no PG e no ClickHouse reais (110.728.567 pushes), rodou o gate de verdade: métrica de
  commits `unavailable` (ADR-20260802 — ingest local sem contagem de commits) → **abortou
  com exit 1 e mensagem clara, sem publicar nada** (outputs/dry-run-real.txt). O
  orquestrador provou ponta a ponta: conexões, gate real, checkpoint, histórico persistido,
  aborto limpo.

## ACHADOS (para follow-up — não desta task)

1. **Flake pré-existente em `src/ingest/loader.test.ts`** ("erro no meio do arquivo:
   checkpoint error com rows parciais e relanca"): estoura o timeout de 5000ms quando a
   suíte completa do pipeline roda (2,3s isolado vs 5.027ms em suíte cheia — contenção de
   recursos; o teste aloca arrays de 210k linhas). Passa isolado (9/9). Já flakava antes
   desta task (falhou nas primeiras corridas da suíte). Sugestão: subir o timeout desse
   teste para 15s.
2. **Ambiente local sem métrica de commits**: o ingest local consumiu o GH Archive no
   formato novo (ADR-20260802), sem contagem de commits; `pushes 0/110.728.567 resolvidos`.
   O gate se comportou corretamente (aborta) — mas o dry-run completo (até `tiles`) só é
   exercitável em dados reais após o re-source da métrica (GU-109/GU-205).

## Desvios e notas ambientais

- **Aceite nº 5 (lock via Redis) → advisory lock do Postgres** — não há Redis no runtime
  (CLAUDE.md: "Nem API, nem Redis em runtime"). Decisão registrada no header de
  build-universe.ts e coberta por testes (try/unlock, lock em uso → exit 0, finally sempre
  libera).
- A porta do PG local é 5434 (remapeada em GU-304); `pnpm -r test` roda com PGPORT=5434
  nos testes de integração.
- `pnpm pipeline build-universe --dry-run` real abortou no gate (comportamento CORRETO —
  o ambiente não tem a métrica de commits); o teste do fluxo completo até tiles é coberto
  pelos 30 unit tests com fakes.
