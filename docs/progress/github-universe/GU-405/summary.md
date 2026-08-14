# GU-405 — Derivacao de nebulosas a partir de topicos de repositorio

**Data:** 2026-08-14 · **Agent:** data-engineer · **Evidencia:** `docs/progress/github-universe/GU-405/`

## O que

`packages/pipeline/src/classify/nebulas.ts` (L4-05): deriva as nebulosas (SDD Secao 2 —
trending topic / framework dimensionado por volume de repos com a tag) a partir de
`repo_languages.topics` (coletada em GU-204 na mesma resposta da API, sem request
adicional), conta repos e commits por (galaxia, topic), aplica blocklist + massa minima
+ top N por galaxia, calcula centroide/raio/densidade e persiste em `nebulas`
(migration 012) — a fonte do writer do manifest (GU-604), cujo contrato
`ManifestNebulaSchema` + `total_nebulas`/`nebulas_included` ja existe em
`packages/schema/src/manifest.ts` (GU-005).

CLI `pnpm pipeline classify-nebulas [--page-size N] [--top-n N] [--min-repos N] [--blocklist a,b]`.

## Por que / decisoes

1. **Galaxia do repo = `repo_languages.language`** (D1): a resolucao de linguagem
   (GU-204) e a fonte da linguagem PRIMARIA do repo, nao `devs.galaxy_id` (galaxia do
   DEV, GU-402). Repo com topics e linguagem NULL (404/451/403) NAO entra em galaxia
   nenhuma — contado em `reposWithoutLanguage`, nunca silencioso (regra 6).
2. **Pares (galaxy, topic) sao a unidade**: `react` em TypeScript != `react` em
   JavaScript — "top N por galaxia" so faz sentido assim, e o id (`neb_<galaxia>_<topic>`)
   e construido no par. Colisao de slug recebe sufixo deterministico (-2, -3...).
3. **Commits por topic** (D2): soma de `mv_repo_commits_monthly` sem filtro de mes =
   commits publicos desde 2011-02-12 (regra inviolavel 7). Repo sem linha na MV vale 0.
4. **Centroide** (D3): media das posicoes (`devs.pos_*`) dos DONOS dos repos com a tag,
   cada repo pesa 1 (centroide pesado por repos — igual ao volume da nebulosa). NULL
   quando nenhum owner posicionado — NUNCA fabricar posicao (regra 7); a espacializacao
   (L5) roda depois da L4, num build fresco o centroide fica NULL e o writer do manifest
   (GU-604) decide o que fazer.
5. **Raio e densidade** (D4): raio = `NEBULA_RADIUS_SCALE * cbrt(repoCount)` (cresce
   sublinear, cabe na galaxia cujo raio vai com sqrt(dev_count), GU-501); densidade =
   repos da tag / repos totais da galaxia em [0,1] (fracao da galaxia que carrega a tag).
   Total 0/ausente => densidade 0, nunca divide por zero.
6. **Blocklist** (aceite #5): default no modulo (hacktoberfest, awesome, beginner-friendly,
   ...), SUBSTITUIVEL via `--blocklist` no CLI. Comparacao case-insensitive.
7. **Top N + massa minima** (aceites #3 e #6): por galaxia, ordena por (repoCount DESC,
   commitCount DESC, name ASC — tiebreak deterministico), corta nos top 20 (200 galaxias
   x 20 = ~4000 nebulosas, volume que cabe no manifest); topic com < 500 repos nao vira
   nebulosa. Tudo contado (topicsSeen/Blocked/BelowMin) no log e no relatorio — corte
   nunca silencioso (regra 6).
8. **Sem cursor** (D5): varredura INTEGRA de repo_languages a cada run (keyset por
   repo_id, paginas de 50k), resultado pequeno (~4000 linhas) substituido em transacao
   (DELETE + INSERT atomico, chunk de 1000). Idempotente por construcao.
9. **Regra inviolavel #2**: nenhum limiar (topN, minRepos, scale, blocklist) vaza para
   as SQLs — elas so leem/gravam colunas; parametros chegam das opcoes do TS.
10. **pipeline_runs**: stage `classify-nebulas`, target `nebulas`, rows = nebulosas
    emitidas — mesmo contrato dos demais classificadores (stars/galaxy/black-holes/
    opt-out/constellations).

## Nao-objetivos

- Nao alimenta a lente de nebulosas (GU-806) diretamente — o writer do manifest
  (GU-604) le a tabela `nebulas`.
- Nao deduplica repos por dev no centroide (exigiria memoria O(pares x devs) — fora de
  escopo, documentado no header; um dev com N repos da tag pesa N).
- Nao decide o que fazer com centroide NULL — decisao do GU-604 (documentado na
  migration 012).
- Nao reduz a galaxias 12 vs 200 (FOLLOWUP GU-501) — nada disso toca esta task.

## Mapeamento criterio -> evidencia

| Aceite | Evidencia |
|---|---|
| #1 nebulosa = trending topic / framework por volume de repos com a tag | `deriveNebulas` + D4 (raio por cbrt(repoCount), densidade por fracao da galaxia); header D1-D6 |
| #2 agrupa por topic de repo_languages, conta repos E commits por topic dentro da galaxia | `NEBULA_PAGE_SQL` (repo_languages.topics) + `NEBULA_COMMITS_SQL` (mv_repo_commits_monthly, sum sem filtro de mes); teste de fluxo com fakes (react TS: 2 repos, 5 commits) |
| #3 top N por galaxia, default 20 | `NEBULA_TOP_N_DEFAULT = 20` + `candidates.slice(0, topN)`; teste de ordenacao deterministica (repoCount, commitCount, nome) |
| #4 id, nome, tags, galaxy_id, posicao (centroide), raio, densidade | `DerivedNebula` (7 campos + repoCount/commitCount); teste aceite #7 (centroide [10/3, 20/3, 30/3] na galaxia certa) |
| #5 blocklist configuravel | `NEBULA_BLOCKLIST_DEFAULT` + `--blocklist` no CLI; teste case-insensitive (Hacktoberfest/AWESOME barrados mesmo com mais massa) |
| #6 massa minima default 500 | `NEBULA_MIN_REPOS_DEFAULT = 500`; teste de fronteira exata (500 entra, 499 sai) |
| #7 teste dataset sintetico com centroide na galaxia certa | 23 testes em `nebulas.test.ts`: puras + shapes de SQL + fluxo com fakes PG/CH + CLI com deps injetaveis |

## Suite

- `pnpm --filter @gu/pipeline test src/classify/nebulas.test.ts` — **23/23**.
- `pnpm -r typecheck` — 4/4 pacotes. `pnpm lint` — 4/4. `pnpm -r test` — schema 307/307,
  pipeline 490 passed | 1 skipped.
- **Mutacoes de saneamento** (2, revertidas): neutralizar a blocklist derruba a suite
  inteira (exit 1); `topN+1` derruba 1 teste (o de ordenacao/top-N). Os testes nao sao
  espelho da implementacao.
- CLI real (stack local, dados de GU-203/204): run completo, relatorio com todas as
  contagens, re-run idempotente, `pipeline_runs` done com rows = nebulosas emitidas.

## Precedente de HEAD registrado

A implementacao ja existia em HEAD (commit `31cd0a5` "feat(pipeline): derivacao de
nebulosas por topics de repos, GU-405") com a task ainda `TODO` e sem evidencia — mesmo
padrao documentado em GU-205 ("implementacao ja existia em HEAD com a task ainda TODO e
sem evidencia"). Esta execucao verificou o commit, rodou as suites, confirmou as
mutacoes de saneamento e registrou a evidencia. Sem alteracao de codigo.

## Blocker ambiental herdado

Pressao de memoria no Docker host (Windows, 3,9 GB livres) ja registrada em GU-107/109/
204/303/406 — suite cheia pode abortar no postmaster do compose em arquivos nao tocados
por esta task; a prova de nao-regressao e arquivo-a-arquivo via `pnpm -r` e o filtro da
task (nebulas 23/23).
