# GU-504 — Paralelizacao do spatializer por galaxia com worker_threads

**Data:** 2026-08-16 · **Agent:** data-engineer · **Status:** DONE

## O que foi feito

`packages/pipeline/src/spatialize/parallel.ts` (L5-04) — a espacializacao por
galaxia do GU-503 rodando em **workers** (aceite #1), com **SharedArrayBuffer**
para posicoes (aceite #2), pool **cpus-1** (aceite #3), galaxias grandes
subdivididas (aceite #4) e resultado **bit a bit identico ao serial** (aceite
#6). Arquitetura "conductor": o main thread carrega a galaxia (a MESMA
`loadGalaxyStars` do serial), aloca os buffers compartilhados, faz colocacao
inicial/massas e a cada iteracao constroi a quadtree (unico escritor) e
despacha as fases para os k workers do time. Sem Atomics.wait, sem locks — o
sincronismo e por mensagem.

Refatoracoes de suporte (fonte unica, bit a bit):

1. **`barnes-hut.ts`**: `buildBarnesHutTree(positions, masses, options,
   buffers?)` — com buffers (capacidade FIXA via `maxSharedNodes(n,
   bucketSize)`) o build NAO cresce: estourar LANCA com contagens (regra 6,
   nunca silencioso). `computeRepulsionFromTree(tree, range, out)` — travesia
   por shard contiguo (somente leitura), bit a bit identica ao serial para
   qualquer particao.
2. **`forces.ts`**: o passo de iteracao foi dividido em **duas fases**:
   `stepGalaxyTraverse` (computa as forcas do range; somente leitura de xy) e
   `stepGalaxyMove` (movimento; le so o proprio slot). `stepGalaxyIteration` =
   traverse+move (serial, bytes inalterados — 57 testes do GU-503 seguem
   verdes). Essa separacao e o que torna a travesia concorrente deterministica
   (ver Secao "Bugs encontrados pelos testes").
3. **`parallel-core.ts`**: `createWorkerCore(config)` — a logica do worker
   como FONTE UNICA: o entrypoint de thread (`parallel-worker.ts`,
   `register-worker.mjs` registra o tsx via `--import`) e o pool FAKE dos
   testes consomem a MESMA funcao (o teste com fakes exercita exatamente o
   codigo das threads, nao uma reimplementacao).
4. **`parallel.ts`**: `planGalaxyShards(n, workers, target?)` (shards
   contiguos; alvo de subdivisao 400k), `planGalaxyTeams(counts, workers)`
   (water-filling por custo de travesia n*log2(n): o proximo worker vai para
   a galaxia de maior carga atual; com mais galaxias que workers, a maior fica
   com w-n+1), `allocateSharedGalaxy` (todos os arrays sobre SAB; **z === z0**,
   o aliasing do serial preservado — um unico array compartilhado),
   `ParallelWorkerPool` (threads reais), `simulateGalaxyParallel` (conductor de
   UMA galaxia) e `spatializeStarsParallel` (fluxo completo: mesmos SQLs,
   contagens honestas, mesmo INSERT em pipeline_runs e chunks de gravacao do
   serial). Galaxias rodam CONCORRENTES, cada uma no seu time; falha de
   QUALQUER worker aborta o run inteiro.
5. **`cli.ts`**: `spatialize-stars` ganha `--workers N` e `--serial` (default
   paralelo com pool cpus-1); relatorio com times por galaxia e contagens
   identicas ao serial.

## Bugs encontrados pelos testes (nao pela inspecao)

1. **Race de leitura/escrita no SAB**: a versao inicial fazia o passo completo
   por worker (`iterate` = forcas + movimento). Os testes de identidade
   k=3/k=5 (fake pool in-process) pegaram a divergencia: o worker do shard 0
   movia estrelas ANTES do worker do shard 1 travesar — a travesia lia
   posicoes ja movidas, divergindo do serial (62 iteracoes vs 84). Em threads
   reais seria uma race **nao deterministica**. Corrigido com as duas fases:
   ronda 1 = TODAS as travesias (leem as posicoes do inicio da iteracao),
   ronda 2 = TODOS os movimentos (escrevem so o proprio slot). `waitShardsDone`
   e usado nas duas rondas.
2. **Time > shards**: `simulateGalaxyParallel` despachava com o k do
   agendador, mas `planGalaxyShards` pode retornar MENOS shards (galaxia
   pequena, alvo de subdivisao). `shards[1]` era `undefined` -> erro dentro do
   worker. O time real agora e o numero de shards (o excedente nao e adquirido
   nem despachado). Os testes usam `subdivisionTarget` pequeno de proposito
   para exercitar o despacho multi-shard em escala pequena.
3. **`fail()` pendurava o run**: com um erro dentro do worker, o pool marcava a
   falha mas nao resolvia os `waitShardDone` pendentes — o `Promise.all`
   esperava para sempre (o teste de erro virava timeout). `ThreadWorkerHandle`
   (e o fake) agora tem `fail()` que resolve as esperas pendentes e o
   `assertHealthy` logo apos PROPAGA o erro.

## Criterios de aceite

| # | Criterio | Evidencia |
|---|---|---|
| 1 | Cada galaxia espacializada em um worker (forcas intra-galacticas) | `simulateGalaxyParallel` + times por galaxia; teste com k=1/3/5 bit a bit vs serial |
| 2 | SharedArrayBuffer para posicoes | `allocateSharedGalaxy` — todos os arrays em SAB; teste `toBeInstanceOf(SharedArrayBuffer)`; z === z0 (aliasing) |
| 3 | Pool cpus-1 | `defaultWorkerCount() = max(1, cpus-1)` + teste |
| 4 | Galaxias grandes subdivididas | `planGalaxyShards` (7M -> 15 workers; 5M -> 13; <=400k -> 1) + `planGalaxyTeams` water-filling; teste |
| 5 | 30M em < 2h | `parallel.bench.ts` — ver Secao Medicoes |
| 6 | Resultado identico ao serial (seed fixa) | testes k=1/3/5 e threads reais: `xy`, `z`, iteracoes, convergencia e deslocamento medio FINAL bit a bit iguais; fluxo com fakes: posicoes gravadas identicas (como conjunto) |

## Medicoes (parallel.bench.ts, AMD Ryzen 7 3700X x16, 2026-08-16)

- Galaxia sintetica de **100k estrelas**, 3 iteracoes: serial **6.416ms**,
  paralelo k=3 (threads reais) **2.942ms** -> **2.18x** mais rapido por
  iteracao (o build da arvore no main thread nao paraleliza: ~19% do serial,
  ~41% da parede em k=3).
- Extrapolacao para a distribuicao real (~30M, 10 galaxias, times
  [3,3,2,1,1,1,1,1,1,1]) escalada por n*log2(n): parede por iteracao
  **~132.6s realista** (soma dos builds no main thread e o teto) / ~94.0s ideal.
- Veredito: **< 2h e atingivel se a convergencia real ficar em ~54 iteracoes
  ou menos** (60 iters ~132.6min realista). Se a convergencia real passar
  disso: (a) mover o build da arvore para um worker do time (tira o build do
  main), (b) bucketSize maior. A convergencia real sera medida na integracao
  com o Postgres local (mesma suite, `skipIf` sem PG) e no GU-505.

## Integracao real (Postgres local)

Suite de integracao em `parallel.test.ts` (skipIf sem `GU_PG_DATABASE`):
14 devs, 2 galaxias + 1 vazia, 1 constelacao real em `universe_test_stars_504`
— o paralelo grava EXATAMENTE o que o serial grava (posicoes `float4` iguais
bit a bit no banco, mesmo numero de iteracoes por galaxia, 1 run em
pipeline_runs). Nesta maquina o PG de teste nao estava disponivel na execucao
(1 skip); a suite completa: **588 passed | 36 skipped**, typecheck e lint
limpos em todo o monorepo.

## Arquivos

- `packages/pipeline/src/spatialize/parallel.ts` — pool/conductor/agendamento/fluxo
- `packages/pipeline/src/spatialize/parallel-core.ts` — createWorkerCore + protocolo
- `packages/pipeline/src/spatialize/parallel-worker.ts` — entrypoint de thread
- `packages/pipeline/src/spatialize/register-worker.mjs` — registro tsx para workers
- `packages/pipeline/src/spatialize/barnes-hut.ts` — build compartilhado + travesia por range
- `packages/pipeline/src/spatialize/forces.ts` — fases traverse/move do passo
- `packages/pipeline/src/spatialize/parallel.test.ts` — 18 testes + 1 integracao
- `packages/pipeline/src/spatialize/parallel.bench.ts` — benchmark honesto
- `packages/pipeline/src/cli.ts` — `--workers`/`--serial`