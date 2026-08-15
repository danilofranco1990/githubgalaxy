# GU-503 — Simulacao de forcas com angulo dourado e ruido Perlin

**Data:** 2026-08-15 · **Agent:** data-engineer · **Status:** DONE

## O que foi feito

`packages/pipeline/src/spatialize/forces.ts` (L5-03) — o simulador de forcas das
estrelas sobre o layout de galaxias do GU-501 e a repulsao do GU-502:
`simulateGalaxyForces(config, input)` (pura, deterministica bit a bit) + o fluxo
`spatializeStars({ pool, config, pageSize, log })` que le devs por keyset do
Postgres, resolve linguagem secundaria e memberships, simula galaxia a galaxia e
grava `devs.pos_x/pos_y/pos_z` via UPDATE chunked (unnest). `config.ts` (a UNICA
fonte dos limiares — regra inviolavel #2) + `cli.ts` (subcomando
`spatialize-stars`, precedencia CLI > env `GU_FORCE_*` > defaults). `forces.test.ts`
com 57 testes: unit (config/PRNG/Perlin/cada forca/limites/determinismo/
estabilidade/z), SQL estrutural (nenhum limiar no SQL), fluxo com fakes
(backpressure, contagens honestas, idempotencia), CLI com deps injetaveis e
integracao real no Postgres local (`universe_test_stars`, 14 devs, 2 galaxias,
1 constelacao real).

## Decisoes centrais (numeradas D1..D12 no header de forces.ts)

1. **Uma galaxia por vez** (memoria: a maior tem ~7M devs) — a simulacao opera por
   chamada, sem carregar o universo inteiro.
2. **Angulo dourado: angulo = goldenIndex * 137.5°**, onde goldenIndex e o RANK de
   `dev_id` ASC (nao a posicao no array!) + ruido angular
   (`angularNoiseFrac * 2*pi` via Perlin).
3. **Raio inicial por rank de commits** (ASC): `R * (1 - initialRadiusCommitFrac *
   rank/(n-1))` — mais commits, mais perto do nucleo (SDD Secao 5).
   *Correcao nesta execucao:* o rank original vinha DESC (mais commits na borda)
   — invertia o aceite #1 e foi corrigido com teste dedicado.
4. **Massa = 1 + sqrt(commits)** (nao-zero: dev com 0 commits nao e inerte).
5. **Puxao constelacional** = `k3 * (total_commits / member_count)` da org,
   ordenado deterministicamente por org_id ASC.
6. **Deriva poliglota** = `k4 * fracao` rumo a galaxia secundaria, clampada a
   `driftMaxFrac` (15%) da distancia ate ela — SDD literal.
7. **Perlin espacial** k5 (campos x/y decorrelacionados por offset) — nao por dev.
8. **Passo sigmoide bounded** (`step * |F|/(|F|+forceRef)`) com cooling linear
   1 -> minCooling e teto de iteracoes REPORTADO (`converged=false` + contagem no
   relatorio e no log; regra 6).
9. **z sutil**: z0 em `zInitFrac*R` em volta do plano + desvio =
   `zForceFrac * |deslocamento planar| * Perlin` + restauracao suave ao z0.
10. **Gravacao chunked** via UPDATE unnest (mesmo contrato do GU-401), 50k linhas
    por statement.
11. **Denominadores honestos**: devs sem galaxy_id / em galaxia desconhecida /
    membership cortada sao CONTADOS no relatorio, nunca fabricados.
12. **NENHUM limiar no SQL** — SQL so ordena e projeta; toda constante vive em
    `config.ts` (regra inviolavel #2, teste estrutural).

## Bugs reais encontrados e corrigidos nesta execucao

- **Forca de rank invertida em `initialStarPositions`** (ver D3) — sem isso o
  universo ficava com os devs mais ativos na borda.
- **`ForceConfigPatch` nao podia ser montada**: `Partial<ForceConfig>` preserva
  `readonly` — patch virava o tipo readonly e o CLI/env nao compilavam. Fix:
  mapeamento explicito `{ -readonly [K in keyof ForceConfig]?: ForceConfig[K] }`.
- **`envKeyFor` gerava `GU_FORCE_MAXITERATIONS`** (sem underscore) — env
  `GU_FORCE_MAX_ITERATIONS` era ignorado em silencio. Fix: camelCase ->
  SCREAMING_SNAKE_CASE.
- **Instabilidade entre builds (aceite #6) MEDIDA em 19.6% do raio** (limite 2%):
  a causa raiz era `forceRef = 10` — a forca resultante tipica num galaxia e
  ~300-400 (picos de ~14000 em close encounters), entao `|F|/(|F|+10) ~= 1` para
  quase toda estrela: o passo saturava em `stepFrac*R` SEMPRE e a simulacao virava
  um random walk deterministico que congelava num ponto arbitrario de uma orbita
  caotica — cada build parava numa fase diferente e as posicoes divergiam ~10x o
  aceite. Com `forceRef = 300` (escala da forca tipica) o passo fica proporcional
  a forca, a convergencia chega perto do minimo do potencial (funcao suave dos
  dados) e a estabilidade medida cai para **0.3% do raio** (verificacao abaixo).
  Calibracao documentada no header do config.ts. (Debug empirico: convergencia
  mais funda com forceRef=10 PIORAVA 19.6 -> 52.6; o limite era o cenario errado.)
- **Loop de keyset fazia probe de terminacao desnecessario**: parava so com pagina
  vazia; pagina parcial = fim sem probe extra (galaxia com contagem exata multipla
  de pageSize ainda faz 1 probe — contagem honesta, nada cortado em silencio).
- **Integracao PG**: o "puro" de referencia precisava das MESMAS constelacoes que
  o fluxo (strength = total_commits/member_count, membros por indice no array de
  devIds ASC) — divergencia era do teste, nao do codigo.

## Calibracao medida (evidencia empirica da secao acima)

| Parametro | Valor | Por que |
|---|---|---|
| k1 / k2 | 1.0 / 0.04 | equilibrio local d ~ sqrt(k2*m/k1); R_eq ~ 1.0-1.5x nominal (GU-501) |
| k3 / k4 / k5 | 0.02 / 3.0 / 0.1 | sutil vs atracao tipica (~9% / ~1%) — SDD "sutil" |
| forceRef | **300** (era 10) | escala da forca tipica — sem saturar o passo, convergencia real |
| stepFrac / minCooling / convergenceFrac | 0.06 / 0.05 / 0.01 | passo bounded, cooling, teto |
| driftMaxFrac | 0.15 | SDD Secao 5 literal |
| seed | 0x47554e49 ("GUNI") | mesmo do gerador sintetico, universo reproduzivel |

## Mapeamento criterio -> evidencia

| Criterio | Onde | Prova |
|---|---|---|
| 1. 5 forcas do SDD Secao 5 | forces.ts (k1..k5) | testes isolam cada forca com config quieta (uma forca ligada, 1 iteracao) |
| 2. Angulo dourado 137.5° + ruido | `initialStarPositions` | teste: angulos = goldenIndex*137.5° exatos com angularNoiseFrac=0; GOLDEN_ANGLE_DEG literal |
| 3. Constantes k1..k5 ajustaveis sem recompilar | config.ts + cli.ts | testes: defaults estaveis, patch parcial, env GU_FORCE_* (incl. nome correto), CLI > env > defaults |
| 4. Determinismo bit a bit | simulateGalaxyForces | teste: mesma seed -> mesmos buffers; seeds diferentes -> diferem; buffers de saida novos |
| 5. Convergencia por deslocamento medio + teto | simulateGalaxyForces | teste: converged=true com threshold 0.02*R em 100 it; teto estourado -> converged=false REPORTADO (regra 6) |
| 6. Estabilidade entre builds < 2% do raio | aceite #6 | teste 400 vs 404 devs (1% novos): **mean displacement 0.34 (0.34% do raio)** com forceRef=300 |
| 7. z sutil (disco fino) | simulateGalaxyForces | teste: max \|z - galaxy.z\| < 0.15*R; zRestoreK=1 com zForceFrac=0 devolve cada estrela ao z0 |

## Verificacao (2026-08-15, stack local)

- `pnpm --filter @gu/pipeline test src/spatialize/forces.test.ts` (criterio de
  verify da task): **57/57**.
  - Unidade de forca: 1 it = 0/400; estabilidade: 0.34 < 2% do raio.
  - Integracao real PG (probe ok): posicoes gravadas batem com o simulador puro
    (float4 no PG, folga 0.01); re-run idempotente (snapshot identico, 1 linha em
    pipeline_runs).
- `pnpm --filter @gu/pipeline test` — **604 passed | 1 skipped** (30 arquivos).
- `pnpm -r test` — schema 307 + pipeline 604 verdes (2 runs, 0 erros).
  (1a rodada registrou `57P01` intermitente em testes de PG paralelos — ocorre
  TAMBEM sem o forces.test.ts, confirmado com `--exclude`; verde isolado e em
  reruns. Flake pre-existente, nao relacionado a esta task.)
- `pnpm -r typecheck` — 5/5 pacotes OK.

## Limites conhecidos

- Memoria por galaxia: buffers tipados (devIds/commits/secondary por keyset em
  chunk) + quadtree temporario do GU-502 — a maior galaxia (~7M devs) cabe folgada
  (estrela = 4 u32/f32 + 1 i32 + 1 f32 ~ 28 bytes ~ 200MB). NUNCA carrega o
  universo inteiro.
- `--page-size` default 50k; chunks de gravacao 50k (4 arrays por statement).
- Determinismo vale por config+input — mudar seed/numeros de processos nao e
  suportado como "estavel entre builds" (o aceite #6 mede 1% de devs novos, nao
  mudanca de calibracao).