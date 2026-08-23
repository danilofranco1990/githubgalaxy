# GitHub Universe

## Project Overview

Visualizacao 3D navegavel de **todo o GitHub publico**. Desenvolvedores sao estrelas (cor =
commits historicos, brilho = atividade nos ultimos 12 meses), repositorios sao planetas,
linguagens sao galaxias, organizacoes sao constelacoes.

Escala alvo: ~30M devs ativos, ~9B eventos, ~50M repos.

## Estado atual

**Nenhum codigo de aplicacao existe ainda.** O repositorio contem apenas SDD, ADRs, plano e
backlog. A proxima task e `GU-001` (scaffold do monorepo pnpm).

Nao presuma que arquivos de codigo existem. Verifique antes de referenciar.

---

## ⚠️ Leia os ADRs antes do SDD

O `github_universe_sdd.md` **foi substituido em varias secoes**. Implementar pelo SDD sem
checar `docs/adrs/INDEX.md` produz codigo que contradiz decisao ja tomada.

| Secao do SDD | Situacao |
|---|---|
| 1 — MVP de 10k devs | **Substituida**: escala total desde o inicio |
| 6 (passo 2) — % de linguagem via API | **Reescrita**: cobertura ponderada por eventos |
| 9 — Fuse.js no cliente sobre o snapshot | **Reescrita**: indice estatico particionado |
| 11 — pipeline sobre GitHub API | **Substituida**: GH Archive |
| 12 — snapshot JSON unico | **Obsoleta**: octree de tiles binarios |
| 15 — real-time por webhook | **Deferida**: exige servidor, que nao existe |
| 17 — roadmap M1–M12 | **Substituida** pelas camadas L0–L12 do plano |

Continua valido: Secoes 2–5, 7, 8, 13, 14 (modelagem visual, classificacao, forcas,
navegacao, LOD, shaders).

---

## Tech Stack

- **Linguagem**: TypeScript ponta a ponta, strict mode, ESM
- **Monorepo**: pnpm workspaces (`workspace:*`, nunca semver interno)
- **Build de dados**: ClickHouse + PostgreSQL — **apenas locais**, nunca em producao
- **Entrega**: Cloudflare R2 (tiles e artefatos) + Pages (site)
- **3D**: Three.js + React Three Fiber + GLSL, WebGL2
- **Frontend**: Next.js 16.2 (App Router) + Zustand
- **Validacao**: Zod nas fronteiras
- **Testes**: Vitest (unit/integration), Playwright (perf headless)

## Architecture

Pipeline como **build**, nao como servico:

```
GH Archive (.json.gz horario)
   -> ClickHouse (local)      agregacao sobre ~9B eventos
   -> Postgres (local)        fatia curada
   -> Spatializer             forcas + angulo dourado + Barnes-Hut
   -> Octree                  tiles binarios, 36 bytes/estrela
   -> R2 / CDN                cliente faz streaming por viewport
```

**Nao existe servidor de aplicacao.** Nem API, nem Redis em runtime. Detalhe de dev e indice
de busca sao arquivos estaticos no R2. Custo recorrente: R$0.

---

## Regras invioláveis

Violar qualquer uma delas e FAIL no `/verify-task`, mesmo com testes verdes.

1. **Nao criar `apps/api`.** Nao ha servidor (`ADR-20260728-hospedagem`).
2. **Limiares de classificacao moram em `packages/schema/src/classification.ts`** e em lugar
   nenhum mais. Nunca reimplementar em SQL ou no shader — duas fontes de verdade divergem.
3. **`packages/schema` e contrato de tres pacotes.** Alterar layout binario exige bump de
   `TILE_SCHEMA_VERSION` e rebuild de todos os tiles.
4. **`encodeTile` e `decodeTile` sao um unico codec compartilhado.** Writer e reader nunca
   podem ter implementacoes separadas — divergencia produz lixo silencioso, nao excecao.
5. **Tiles saem do R2, nunca do Pages.** Servir tile pelo Pages estoura a cota e transforma
   custo zero em conta paga.
6. **Corte silencioso e proibido.** Top-N, amostragem, ausencia de retry: tudo vai para o log
   e para o manifest. Truncar em silencio se parece com cobertura completa.
7. **Metrica honesta.** "Commits totais" significa "commits publicos desde 2011-02-12". A UI
   diz isso onde o numero aparece. Dev sem linguagem resolvida vai para a galaxia `unknown`,
   nunca para uma galaxia adivinhada.
8. **Opt-out e aplicado antes da espacializacao**, e vale para Postgres, tiles, shards de
   detalhe e indice de busca.

---

## Armadilhas conhecidas

- **`vitest` nao checa tipos.** Transpila com esbuild e ignora o type-checker. Suite 100%
  verde convive com `tsc --noEmit` quebrado. `pnpm -r typecheck` e passo separado obrigatorio.
- **`pnpm --filter` esconde quebra de contrato.** Roda so um pacote e passa verde enquanto
  quem depende dele quebrou. Verificacao sempre com `pnpm -r`.
- **Round-trip de codec e simetricamente cego.** Inverter `littleEndian` passa no teste de
  round-trip (encode e decode erram junto). So assercao de bytes literais pega.
- **`actor_login` nao e chave estavel** — usuarios renomeiam. Sempre chavear por `actor_id`.
- **`PushEvent.commits[]` trunca em 20.** Usar `payload.distinct_size` para contar commits.

---

## Comandos

```bash
pnpm -r typecheck        # tsc --noEmit — NAO e coberto pelos testes
pnpm -r test             # vitest
pnpm -r test --no-cache  # obrigatorio ao rodar mutacao
pnpm lint
pnpm -r build

pnpm pipeline ingest --window 24h    # dev: 24h | staging: 30d | prod: full
pnpm pipeline coverage               # cobertura de linguagem (gate >= 85%)
pnpm pipeline build-universe         # classify -> spatialize -> octree -> tiles -> publish
pnpm pipeline inspect-tile <path>    # inspecionar tile binario
```

Docker roda com data root em **`D:\Docker`** — o `C:` nao tem espaco para o ClickHouse.

---

## Workflow

**Spec Driven Development.** Nenhum codigo antes de spec, ADR e task existirem.

1. `/execute-task <GU-XXX>` — executa **uma** task de `work/tasks.yaml`, escreve evidencia
2. `/verify-task <GU-XXX>` — verificacao adversarial com mutacao, **em sessao separada**

Uma task so esta `DONE` com evidencia em `docs/progress/github-universe/<TASK-ID>/`.
Sem evidencia, nao esta pronta — independente do codigo existir.

Tasks `DEFERRED` (`GU-1101`, `GU-1102`) nao se executam sem reabrir o ADR que as deferiu.

### Gates que bloqueiam o projeto

| Gate | Task | Bloqueia |
|---|---|---|
| Tempo e disco do backfill medidos | `GU-108` | Passada historica completa |
| Cobertura de linguagem >= 85% | `GU-205` | Build de universo publicado |
| Revisao de privacidade e ToS | `GU-1205` | Lancamento publico |

---

## File Structure

```
/github_universe_sdd.md   SDD — ler junto com docs/adrs/INDEX.md
/docs/adrs                ADRs + INDEX (o que substitui o SDD)
/docs/plans               Plano de implementacao, camadas L0-L12, riscos
/docs/progress            Evidencia por task
/work                     tasks.yaml (76 tasks) + progress.md
/apps/web                 Next.js — canvas 3D + HUD   [nao existe ainda]
/packages/schema          CONTRATO: tipos, Zod, codec binario
/packages/pipeline        ETL, spatializer, tiling, publicacao
/packages/universe        Motor 3D: octree, LOD, shaders, camera
/infra                    ClickHouse DDL, migrations, docker compose
```

## Agents

Definidos em `.claude/agents/`. Cada task de `work/tasks.yaml` declara o seu em `task.agent`.

| agent | dominio | tasks |
|---|---|---|
| `data-engineer` | pipeline, ClickHouse, Postgres, ETL, publicacao | 39 |
| `graphics-engineer` | Three.js, R3F, GLSL, octree, LOD, camera | 16 |
| `release-devops` | build local, Docker, CI, Cloudflare | 9 |
| `frontend-engineer` | Next.js, React, Zustand, HUD | 7 |
| `test-engineer` | testes e evidencia | 3 |
| `security-reviewer` | privacidade, opt-out, ToS (read-only) | 2 |

Os outros agents em `.claude/agents/` (`arch-lead`, `spring-backend`, `java-mentor`…) sao de
outro projeto e **nao se aplicam aqui**.

## Licenca dos dados

Dados do GH Archive sob **CC-BY-4.0** — atribuicao obrigatoria e visivel na UI. Somente
dados publicos. O universo descreve ~30M pessoas reais: rotulos sobre contas inativas usam
linguagem neutra.
