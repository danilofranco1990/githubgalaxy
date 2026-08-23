# GU-502 — Quadtree Barnes-Hut para repulsao mutua em O(n log n)

**Data:** 2026-08-15 · **Agent:** data-engineer · **Status:** DONE

## O que foi feito

`packages/pipeline/src/spatialize/barnes-hut.ts` (motor L5-02, risco R-07) +
`barnes-hut.test.ts` (355 linhas, 24 testes) + `barnes-hut.bench.ts` (vitest bench).
`computeRepulsion(positions, masses, options)` calcula a repulsao mutua do SDD Secao 5
(`k2 / distancia²`) em O(n log n) via quadtree com aproximacao de Barnes-Hut:
theta configuravel (default 0.5), k configuravel (default 1), piso de distancia
relativo (`1e-6 * rootSide`), buckets (default 64), profundidade maxima 40, massa zero
inerte, determinismo bit-a-bit e validacao na fronteira (NaN/Infinity/lengths
inconsistentes LANÇAM). Opera sobre Float32Array SoA sem objeto por estrela: ordem em
Int32Array reordenada por particao in-place em 4 quadrantes, centroides em Float64Array
(soma de n massas em float32 perderia precisao silenciosamente em 30M). Stack LIFO
explicita, sem recursao de JS, sem estado global — pronto para o GU-504 (worker_threads).

## Decisoes centrais (header de barnes-hut.ts, D1..D8 + correcao desta execucao)

1. **NUNCA par a par** (aceite #2, risco R-07): o unico par-a-par do projeto vive nos
   testes de corretude (referencia), nunca no modulo. A aproximacao e o algoritmo.
2. **theta=0 => EXATO** (aceite #4): `cellSide / d < 0` e sempre falso — o teste de
   corretude compara theta=0 contra o calculo par a par em 1000 estrelas, 1e-4.
3. **Modelo de forca:** `F = k * m_i * m_j / d²` no sentido de afastamento; o GU-503
   calibra as constantes do sistema, este modulo nao fabrica escala.
4. **Regularizacao:** piso de distancia RELATIVO `1e-6 * rootSide` (robusto a qualquer
   escala de coordenadas); estrelas coincidentes (dx=dy=0) dao forca ZERO finita.
5. **Buckets (leaf capacity, default 64):** corretude independente do bucket (testado
   bucketSize 1 vs 64 com theta=0, mesmo resultado bit a bit).
6. **Limite de profundidade 40** com folha superlotada no nivel maximo (nunca
   silencioso — coberto por teste com estrelas identicas).
7. **Determinismo:** particao na ordem de entrada, filhos em ordem fixa, stack LIFO.
8. **Fronteira de dominio:** entrada invalida LANÇA (mesma postura dos classificadores).

## Correcao de performance feita nesta execucao (o commit d9efea9 NAO cumpria o aceite #3)

O bench do commit original media **~107s por iteracao** (1M estrelas, theta=0.5) —
acima dos 60s do aceite #3. Instrumentacao (contadores de no/folha/par) mostrou a causa:
**a folha nunca passava pelo teste MAC** — a travessia descia na vizinhanca de ~47 folhas
(~3000 pares por estrela com bucket 64) em vez das ~13 folhas classicas dentro de 2s.

Fix (decisao 9): **o MAC vale tambem para a folha** — folha a distancia d com
`cellSide / d < theta` vira massa pontual no centroide (interpretacao padrao de
Barnes-Hut; theta=0 continua exato por construcao). Resultado medido:

| Metrica | Antes | Depois |
|---|---|---|
| Pares por estrela (100k) | ~1165 | ~299 (3.9x menos) |
| 1M estrelas, perfil direto | ~136s | ~55s |
| **Bench oficial (vitest, 10 amostras)** | **~107s (mean 107.2s)** | **~46.8s (min 45.2 / max 48.9)** |

Aceite #3 ATENDE na maquina desta evidencia (AMD Ryzen 7 3700X, win32). Sem mudanca de
theta default (0.5) nem de bucketSize (64) — a corretude nao mudou (24/24 testes, os
mesmos do commit original, incluindo o teste de tolerancia da aproximacao e o de
bucketSize 1 vs 64).

Lint tambem estava quebrado no commit original (7 erros `prefer-const` em
barnes-hut.ts, incluindo `let o0` pre-existente na particao) — corrigidos.

## Mapeamento criterio -> evidencia

| Criterio | Onde | Prova |
|---|---|---|
| 1. Quadtree com theta configuravel (default 0.5) | `BarnesHutOptions.theta` | teste: theta/k/minDist/bucketSize configuraveis; theta=0.9 mais grosseiro que 0.3 no mesmo universo |
| 2. Repulsao via Barnes-Hut, nunca par a par | travessia com MAC | teste estrutural assere stack LIFO e ausencia de objeto por estrela; par-a-par existe so em teste |
| 3. 1M estrelas < 60s/iteracao | `barnes-hut.bench.ts` | bench oficial: mean **46.8s** (min 45.2 / max 48.9), 10 amostras |
| 4. theta=0 == par-a-par em 1000 estrelas | teste de corretude | 1e-4 de tolerancia; 3 clusters densos; bucketSize 1 vs 64 identicos |
| 5. Float32Array sem objeto por estrela | SoA + Int32Array de ordem | teste estrutural; forca igual com buffer reverso (ordem nao importa) |

## Verificacao (2026-08-15, stack local)

- `pnpm --filter @gu/pipeline test src/spatialize/barnes-hut.test.ts` (criterio de
  verify da task): **24/24** (corretude, fisica, aproximacao, estrutural, bench).
- `pnpm --filter @gu/pipeline bench src/spatialize/barnes-hut.bench.ts` (criterio de
  verify da task): **mean 46.8s** — aceite #3 ATENDE.
- `pnpm -r typecheck` — 5/5 pacotes OK.
- `pnpm lint` — limpo (0 problemas, apos corrigir os 7 prefer-const herdados).
- `pnpm --filter @gu/pipeline test` — **513 passed | 35 skipped** (29 arquivos).
- `pnpm -r test` — unica falha: `loader.test.ts` timeout do ClickHouse sob carga
  paralela (**flake pre-existente** registrado desde GU-107/109/204/303/406; passa
  isolado em 2 runs consecutivos: 9/9). Nao-regressao: arquivos tocados isolados,
  suite do pipeline 513 verdes.
