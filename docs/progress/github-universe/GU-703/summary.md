# GU-703 — Cliente de busca com carga de shard sob demanda e fuzzy local

**Status:** DONE · **Data:** 2026-08-18 · **Agent:** frontend-engineer

## O que

`apps/web/src/lib/search.ts`: cliente de busca do universo — manifest no boot, shard
sob demanda ao digitar o 2o caractere, cache da sessao, dedup de requests em voo,
ranking em memoria (exato -> prefixo -> fuzzy) e matcher fuzzy proprio. `apps/web` era
um stub (index.ts placeholder) — esta task entrega a primeira logica real do app.

## Mapeamento criterio -> evidencia

| # | Criterio | Onde |
|---|----------|------|
| 1 | 2o caractere busca o shard + cache na sessao | `loadShard` + `cache: Map<key, DecodedSearchShard>`; teste "1 fetch na sessao inteira" |
| 2 | Filtragem/ordenacao em memoria: exato, prefixo, fuzzy | `filterAndRankShard` (pura, exportada), tiers com (login lower, devId) ASC |
| 3 | Fuzzy < 50ms sobre ~23.000 entradas | teste aceite #7: **media 6.67ms / p99 11.00ms** sobre 23.005 entradas |
| 4 | Zero request por tecla depois do shard | cache + `peek()` sincrono; testes contam fetches por URL (2 no total da sessao) |
| 5 | Estado explicito "digite ao menos 2 caracteres" | `SearchStatus = 'need-more-chars' \| 'loading' \| 'ready' \| 'empty' \| 'no-shard' \| 'error'` — estado de dominio que a UI futura (GU-1001+) renderiza |
| 6 | Shard inexistente no manifest: sem request nem erro | manifest reduzido a Set de chaves; `no-shard` antes de qualquer fetch; teste com mock que LANCA em fetch inesperado |
| 7 | Teste com shard sintetico medindo latencia | `encodeSearchShard` (PRNG seedado) + servidor HTTP local; p99 reportado no console |

## Decisoes nao obvias

1. **Matcher proprio no lugar do Fuse.js — DECISAO MEDIDA.** Fuse.js foi implementado
   primeiro e medido: bitap sobre o complemento do shard `ab` com query `abc` custava
   media 52ms / p99 78ms (pior caso estrutural: o pattern casa 2/3 em TODAS as 23k
   entradas; Fuse computa score e ordena 23k por tecla) — ACIMA do teto de 50ms do
   aceite #3, que permite explicitamente "Fuse.js **ou equivalente**". O matcher proprio
   (Levenshtein DP de 2 linhas na janela de prefixo `q.length + maxErrors`, limite de
   30% da query, minimo 1 erro) mede ~2ms — folga de 25x. Fuse.js foi removido do
   package.json (sem dependencia morta). Medicao documentada no header do modulo.
2. **`src/lib/` em vez de `lib/`**: o verify da task (`pnpm --filter web test
   src/lib/search.test.ts`) conflita com o filesHint (`apps/web/lib/search.ts`); o
   verify e executavel, venceu. tsconfig com `rootDir: src` permanece intacto.
3. **Dedup em voo**: `Map<key, Promise>` compartilhado — 2 `search()` concorrentes da
   mesma key = 1 fetch (1 Class B op no R2); falha limpa o in-flight, a proxima tecla
   tenta de novo (retry natural).
4. **Cap honesto (regra 6)**: 5 exato + 15 prefixo + 20 fuzzy; `truncated: true` so
   quando houve corte real.
5. **Zod na fronteira**: manifest revalidado com schema espelho do pipeline (web nao
   depende do pipeline — camadas); `manifest.version != options.version` => `error`
   (CDN velho nao parece universo novo).
6. **`peek()` sincrono**: a UI renderiza por tecla sem rede; `'loading'` cobre todo
   shard nao materializado; `search()` resolve o estado final.

## Medicoes (evidencia)

```
latencia de busca em cache sobre 23005 entradas (30 amostras): media 6.67ms, p99 11.00ms; carga inicial 66.7ms
```

## Verificacao

- `pnpm --filter web test src/lib/search.test.ts` — **36/36 passed**
- `pnpm --filter web typecheck` — OK
- `pnpm --filter web lint` — OK
- `pnpm -r typecheck` (5 pacotes) — OK
- `pnpm -r test` — schema 351, pipeline 793 (+29 skipped), web 36 — nada quebrou

## Nao-objetivos

- UI do campo de busca (GU-1001/HUD) — esta task entrega o cliente + estados de dominio.
- `clearCache()`/troca de versao em runtime — versao e fixa por cliente.
- Mover o schema do manifest para @gu/schema — divergencia consciente, coberta por
  teste de integracao; mexer em GU-702 (DONE) violaria "escopo e a task".

## Arquivos

- `apps/web/src/lib/search.ts` (novo)
- `apps/web/src/lib/search.test.ts` (novo, 36 testes)
- `apps/web/vitest.config.ts` (novo)
- `apps/web/package.json` (script test, zod, vitest, @types/node)
- `pnpm-lock.yaml`