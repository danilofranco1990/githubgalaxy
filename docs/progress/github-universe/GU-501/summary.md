# GU-501 — Posicionamento fixo das galaxias em espiral logaritmica

**Data:** 2026-08-14 · **Agent:** data-engineer · **Status:** DONE

## O que foi feito

`packages/pipeline/src/spatialize/galaxies.ts` (motor L5-01, posiciona apenas as
galaxias — devs ficam para GU-502/503) + `infra/postgres/migrations/014_galaxies.sql`
+ CLI `pnpm pipeline spatialize-galaxies` + follow-up do schema com prazo GU-501
(`Galaxy.name` deixa de ser `GalaxyLanguage` e passa a `string`, fiel ao ADR).

`spatializeGalaxies({ pool, log })` le `devs` agrupado por `galaxy_id` (`count`,
`sum(commits_total)`; devs com `galaxy_id NULL` entram em `devsWithoutGalaxy` — D8,
nunca fabricar unknown), deleta a fatia anterior e insere a nova em chunks de 1000
linhas (9000 params), registrando `pipeline_runs` stage `spatialize-galaxies`
target `galaxies` (running/done, mesmas constantes INSERT_RUN_* do stars.ts).
Report no formato do GU-405: total de galaxias, raio medio/max, devs alocados e sem
galaxia, contagens em relatorio **sempre ao lado** das inclusas (regra 6).

## Decisoes centrais (header de spatialize/galaxies.ts, D1..D9)

1. **D1 — id da galaxia:** o `devs.galaxy_id` cru (nome de linguagem, `unknown`,
   `mixed`); sem normalizar, sem tabela de config — uma so fonte de verdade.
2. **D2 — hash (aceite #2):** FNV-1a 64 bits REAPROVEITADA de `sync-repos.ts` (a
   mesma funcao da orbita dos planetas, GU-304) + finalizer murmur-style em
   `galaxyHash64`. **Descoberta durante os testes:** o FNV-1a cru tem avalanche
   fraca para strings curtas com prefixos comuns — chi2 medido 8736 para
   `'Lang N'` sequenciais e 167/231 (angle/radius) para ~470 nomes de linguagem
   reais vs critico 123 (99 gl); com o finalizer: 116.9/111.0 e ZERO colisoes no
   grid 1000x1000. `angle` vem de `galaxyHash64(id)`, `radius` de
   `galaxyHash64('r:'+id)` — duas avaliacoes independentes, fracoes
   decorrelacionadas por construcao (a metade alta/baixa de UM hash de 64 bits
   correlaciona — medido: celula joint (7,0) com 25 pontos vs ~4.7 esperados).
3. **D3 — espiral logaritmica (SDD Secao 5):** `theta = angle * 2*pi * 2.5`
   (GALAXY_SPIRAL_TURNS), `r = 2000 * 6^radius` (GALAXY_SPIRAL_RATIO), `z =
   (radius - 0.5) * 120` (GALAXY_Z_SPREAD) — ordem no eixo Z cresce com o raio.
4. **D4 — raio (aceite #3):** `100 + 0.25 * sqrt(dev_count)` — sublinear, planetas
   grandes nao engolem vizinhos; teste: 10M devs -> raio 8279 (vs 100M -> 26000,
   1M -> 790: razão 1.888 > 1.8 do sqrt(10)).
5. **D5 — unknown na periferia (aceite #4):** `galaxyRingPosition` coloca `unknown`
   no anel `R_MAX_EFETIVO * 1.15` (GALAXY_UNKNOWN_OFFSET_FRAC) — visivel, fora da
   espiral, sem invadir raios vizinhos.
6. **D6 — zona mista (aceite #5):** `mixed` no ORIGEM `[0,0,0]` com raio = maior
   raio normal (FACTOR 1.0); o `R_MIN` dinamico vira `max(2000, (r_max + r_mixed)
   * 1.2)` (GALAXY_SPIRAL_CLEARANCE) — sem colidir com a espiral, teste com 3M devs
   (mixed) + 2M e 500k no anel: `firstOverlap` nulo.
7. **D7 — resolucao de sobreposicao (aceite #6):** `resolveGalaxyOverlaps`
   deterministico: pares sobrepostos (raio_i + raio_j + 120 de margem) empurrados
   RADIALMENTE (so o raio muda; angulo e z preservados), ordem por id com o de
   MAIOR id empurrado, teto de 64 iteracoes com erro em nao-convergencia (nunca
   silencioso). Funcao do CONJUNTO, nao da ordem de entrada (comentado no header).
8. **D8 — devs sem galaxia:** contados em `devsWithoutGalaxy` no report; nunca
   virao `unknown` fabricado (metrica honesta, regra 7).
9. **D9 — limiares so no TS:** nenhuma constante de geometria no SQL; migration
   sem CHECK/index espacial (documentado — indice espacial e decisao do GU-503).

## Mapeamento criterio -> evidencia

| Criterio | Onde | Prova |
|---|---|---|
| 1. Posicao fixa em espiral logaritmica (SDD 5) | `galaxySpiralPosition` | teste unit: theta 0..2.5 voltas, r = 2000*6^frac, z = (frac-0.5)*120 |
| 2. Determinismo pelo id entre builds | `galaxyHash64` + `buildGalaxyLayout` | teste: mesma entrada -> deepEqual; entrada REORDENADA (reverse e shuffle) -> MESMAS posicoes e empurroes |
| 3. Raio ~ sqrt(dev_count) | `galaxyRadius` | teste: razao 1.888 entre 10M e 1M devs (~1.8 esperado) |
| 4. unknown na periferia | `galaxyRingPosition` | teste: `r == R_MAX_EFETIVO * 1.15` exato; z 0; entra no layout |
| 5. Zona mista sem colidir | origem + R_MIN dinamico | teste: mixed 3M devs + vizinhos -> `firstOverlap` null |
| 6. Nenhuma sobreposicao; estavel entre execucoes | `resolveGalaxyOverlaps` | teste com 3 galaxias no MESMO ponto: empurrao separa, angulo/z intactos, `overlapsResolved > 0` e `iterations > 1` contados; integracao PG real: 5 galaxias, 90 devs, 10 sem galaxia |

## Verificacao (2026-08-14, stack local)

- `pnpm -r typecheck` — 5/5 pacotes OK (inclui `apps/web`).
- `pnpm lint` — limpo (0 problemas).
- `pnpm -r test` — **schema 307 passed** (6 arquivos) + **pipeline 523 passed | 1
  skipped** (28 arquivos) = 830 passed. Postgres local DE PE nesta sessao: a suite
  de integracao do modulo (Parte 5) rodou contra PG real (banco
  `universe_test_galaxies`, 100 devs via `generate_series` com CASE i%10 -> 10
  unknown, 10 mixed, 10 NULL, 10 Go, 10 Rust, 50 TypeScript), nao foi skipped.
- `pnpm --filter @gu/pipeline test src/spatialize/galaxies.test.ts` (criterio de
  verify da task): **33/33** — 5 partes: hash+geometria pura (13), forma das SQLs
  e report (5), layout com fakes (8), CLI (4), integracao PG real (3).

## Achados (todos dentro do escopo da task, corrigidos com teste)

1. **FNV-1a cru nao uniforme para strings curtas estruturadas** — ver D2 acima.
   O teste "bem distribuida" pegou: 33 colisoes em 471 pontos no grid de 0,1% vs
   ~0.1 esperado. Corrigido com finalizer murmur-style local (`galaxyHash64`),
   preservando a fonte unica (`fnv1a64` de sync-repos). O teste de distribuicao
   agora e a regressao do finalizer.
2. **Colisoes de celula dependem da qualidade do hash, nao so do raio** — o teste
   original de resolucao usava 3 ids que o hash cru agrupava; com o hash
   corrigido deixaram de colidir. O teste passou a forcar o caso extremo
   explicitamente (3 galaxias no MESMO ponto via `resolveGalaxyOverlaps`),
   cobrindo o mecanismo sempre.
3. **`coverage.test.ts` hardcoda a lista de migrations** — a 014 quebrou o teste
   `#4 migration 003 aplicada...` (esperado 13, recebido 14). Lista atualizada:
   consequencia direta da nova migration, nenhuma mudanca de comportamento.
4. **Collation do Postgres:** `ORDER BY id` numa fatia com 'A'..'Z' e caixa
   mista segue a collation do cluster (nao C); os SELECTs de conferencia da
   integracao usam `ORDER BY id COLLATE "C"` para comparacao deterministica.
5. **Precisao REAL (float4):** posicoes gravadas sao REAL no PG; comparacoes com
   `toBeCloseTo` exigem precisao 2 (diferenca ~0.00034 em raio 8279).
6. **Vitest nao escapa aspas de string em SQL identado:** `Cap'n Proto` precisou
   de `Cap\'n Proto` no INSERT_SQL de teste.

## Desvios

- Nenhum de design. Segue o precedente L4/L5: modules puros + SQLs estritas +
  runner forward-only (GU-203) + stage/target em `pipeline_runs`.
- Sem `apps/api`, sem servidor, sem limiar fora do TS (D9), sem corte silencioso
  (D7/D8/regra 6).
- Follow-up do schema resolvido: `Galaxy.name: string` — comentarios da
  "Divergencia conhecida" removidos de `manifest.ts`/`manifest.test.ts`/
  `entities.test.ts` e o teste que tipava `GalaxyLanguage` ajustado.

## Arquivos tocados

- `packages/pipeline/src/spatialize/galaxies.ts` (novo — motor + D1..D9 + SQLs + report + run)
- `packages/pipeline/src/spatialize/galaxies.test.ts` (novo — 33 testes: geometria/hash puros, SQLs, layout com fakes, CLI, integracao PG real condicionada)
- `infra/postgres/migrations/014_galaxies.sql` (novo — tabela `galaxies`)
- `packages/pipeline/src/cli.ts` (subcomando `spatialize-galaxies` + lista no header + erro de subcomando)
- `packages/pipeline/src/index.ts` (export do modulo)
- `packages/pipeline/src/enrich/coverage.test.ts` (lista de migrations 13 -> 14)
- `packages/schema/src/entities.ts` (`Galaxy.name: string`, import de `GalaxyLanguage` removido)
- `packages/schema/src/manifest.ts` / `manifest.test.ts` / `entities.test.ts` (comentarios da divergencia removidos)

## Pendencia

- Posicionar os DEVES dentro das galaxias (GU-502/503, L5-02/03) — esta task
  entrega apenas o esqueleto espacial das galaxias; `firstOverlap` nulo vale para
  as galaxias, a densidade por galaxia e o mapa real de devs ficam para la.
- Indice espacial (GIST) sobre `galaxies.pos_*` e decisao do GU-503 (documentado
  na migration 014).
