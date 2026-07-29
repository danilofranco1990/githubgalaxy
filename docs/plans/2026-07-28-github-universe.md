# GitHub Universe — Plano de Implementacao

> **Para agentes executores:** este plano e executado task a task via `work/tasks.yaml`. Use `/execute-task <TASK-ID>` (uma task por vez, dependencias DONE antes) ou a skill `superpowers:subagent-driven-development`. Nenhuma task comeca sem que suas `dependsOn` estejam `DONE`.

**Goal:** Renderizar todo o GitHub publico como um universo 3D navegavel, onde cada dev e uma estrela cuja cor codifica historico de commits e cujo brilho codifica atividade recente.

**Architecture:** GH Archive (eventos publicos desde 2011) e ingerido em ClickHouse **na maquina local**; materialized views produzem metricas por dev; um spatializer converte metricas em posicoes 3D via forcas + angulo dourado; um tiler grava octree de tiles binarios no Cloudflare R2; o browser faz streaming dos tiles do viewport e renderiza com GPU instancing. Detalhe do dev e indice de busca sao **arquivos estaticos** no R2. **Nao existe servidor de aplicacao** — o pipeline e um build, nao um servico.

**Tech Stack:** TypeScript ponta a ponta · pnpm workspaces · ClickHouse (build local) · PostgreSQL (build local) · Cloudflare R2 + Pages · Next.js 16.2 (App Router) · React Three Fiber + Three.js + GLSL · Zustand · Vitest · Playwright

**Custo recorrente:** R$0 — ver `ADR-20260728-hospedagem`. · GitHub Actions

**Escala alvo:** ~30M devs ativos, ~9B eventos, ~50M repos.

---

## Leia antes de comecar

| Documento | Papel |
|-----------|-------|
| `github_universe_sdd.md` | Especificacao visual e conceitual. **Ainda valida** para Secoes 2-5, 7, 8, 13-15. |
| `docs/adrs/INDEX.md` | Decisoes arquiteturais. **Sobrescrevem** o SDD nas Secoes 1, 6, 11, 12, 17. |
| `work/tasks.yaml` | As tasks atomicas. Fonte de verdade de progresso. |

**Onde o SDD foi substituido** (ler o ADR antes da Secao correspondente):

| SDD | Situacao |
|-----|----------|
| Secao 1 — MVP de 10k devs | Substituida: escala total (ADR-escala-github-completo) |
| Secao 6 passo 2 — % de linguagem via API | Reescrita: cobertura ponderada (ADR-atribuicao-de-linguagem) |
| Secao 11 — pipeline sobre GitHub API | Substituida: GH Archive (ADR-gharchive-clickhouse) |
| Secao 12 — snapshot JSON unico | **Obsoleta**: octree binario (ADR-tiles-binarios-octree) |
| Secao 17 — roadmap M1-M12 | Substituida pelas camadas L0-L12 deste plano |

---

## Estrutura de arquivos

Definida em ADR-monorepo-pnpm-typescript. Cada arquivo tem uma responsabilidade; arquivos que mudam juntos moram juntos.

```
githubgalaxy/
├── apps/
│   └── web/                          [Squad Interface] — unico app; NAO existe apps/api
│       ├── app/page.tsx              shell: canvas + HUD
│       ├── components/hud/           busca, filtros, lentes, painel de detalhe
│       ├── lib/search.ts             busca: shard estatico + fuzzy local
│       └── lib/store.ts              Zustand: camera, selecao, lente, filtros
├── packages/
│   ├── schema/                       [CONTRATO — muda com RFC entre squads]
│   │   ├── src/entities.ts           Star, Galaxy, Planet, Moon, Org
│   │   ├── src/manifest.ts           UniverseManifest + Zod
│   │   ├── src/tile-codec.ts         encodeTile / decodeTile  <-- ponto unico de verdade binaria
│   │   ├── src/classification.ts     colorClass(), brightnessClass() — puras
│   │   └── src/constants.ts          paleta, limiares, magic number
│   ├── pipeline/                     [Squad Dados]
│   │   ├── src/ingest/               download + parse GH Archive -> ClickHouse
│   │   ├── src/enrich/               worker de linguagem (GitHub API)
│   │   ├── src/aggregate/            queries ClickHouse -> Postgres
│   │   ├── src/classify/             aplica schema/classification em massa
│   │   ├── src/spatialize/           forcas, angulo dourado, Perlin, worker_threads
│   │   ├── src/tile/                 octree builder + writer R2
│   │   ├── src/publish/              shards de detalhe, indice de busca, feed de eventos
│   │   └── src/cli.ts                comandos: ingest, enrich, build-universe, update
│   ├── universe/                     [Squad Universo]
│   │   ├── src/Canvas.tsx            root R3F
│   │   ├── src/octree/               TileLoader, LRU cache, frustum culling
│   │   ├── src/render/Stars.tsx      InstancedMesh + atributos do tile
│   │   ├── src/render/System.tsx     estrela + planetas + luas (< 500 UA)
│   │   ├── src/shaders/              star.vert/frag, atmosphere, nebula
│   │   ├── src/camera/               controls, fly-to, deteccao de nivel
│   │   └── src/lens/                 aplicacao das 6 lentes de ranking
│   └── config/                       tsconfig/eslint base
├── infra/
│   ├── clickhouse/schema.sql         events_raw + materialized views
│   ├── postgres/migrations/          numeradas, forward-only
│   └── docker/compose.yml            ch + pg + redis + minio para dev
├── docs/{adrs,plans,progress}/
└── work/{tasks.yaml,progress.md}
```

---

## Contratos centrais

Estes tres artefatos sao o que impede os squads de divergirem. Qualquer mudanca neles e um RFC, nao um commit isolado.

### 1. Classificacao (`packages/schema/src/classification.ts`)

Funcoes puras, sem I/O, com os limiares exatos do SDD Secoes 3 e 4. Usadas pelo pipeline (em massa) e pela UI (para legenda). Um unico lugar define o que e uma supergigante.

```ts
export const COLOR_CLASS = ['dwarf_blue','dwarf_white','giant_yellow','giant_orange','supergiant_red'] as const
export type ColorClass = typeof COLOR_CLASS[number]

/** SDD Secao 3 — cor = massa historica. Nunca muda de classe para baixo. */
export function colorClass(commitsTotal: number): ColorClass {
  if (commitsTotal >= 10_000) return 'supergiant_red'
  if (commitsTotal >= 2_000)  return 'giant_orange'
  if (commitsTotal >= 500)    return 'giant_yellow'
  if (commitsTotal >= 100)    return 'dwarf_white'
  return 'dwarf_blue'
}

export const BRIGHTNESS_CLASS = ['Ia','Ib','II','III','IV','V'] as const
export type BrightnessClass = typeof BRIGHTNESS_CLASS[number]

/** SDD Secao 4 — brilho = atividade nos ultimos 12 meses. Independente da cor. */
export function brightnessClass(commits12m: number): BrightnessClass {
  if (commits12m >= 500) return 'Ia'
  if (commits12m >= 200) return 'Ib'
  if (commits12m >= 50)  return 'II'
  if (commits12m >= 10)  return 'III'
  if (commits12m >= 1)   return 'IV'
  return 'V'
}

/** SDD Secao 3 — tamanho proporcional a raiz quadrada dos commits. */
export function starRadius(commitsTotal: number): number {
  return Math.sqrt(commitsTotal)
}
```

### 2. Codec de tile (`packages/schema/src/tile-codec.ts`)

Layout binario definido em ADR-tiles-binarios-octree. `encodeTile` e chamado pelo pipeline, `decodeTile` pelo motor 3D. **O teste de round-trip (L6-02) e obrigatorio** — um offset errado aqui produz lixo silencioso, nao excecao.

```ts
export const TILE_MAGIC = 0x47554e49        // "GUNI"
export const TILE_SCHEMA_VERSION = 2
export const TILE_HEADER_BYTES = 32

export interface TileData {
  depth: number
  bboxMin: [number, number, number]
  bboxMax: [number, number, number]
  position: Float32Array   // length = starCount * 3
  devId: Uint32Array
  galaxyId: Uint16Array
  colorClass: Uint8Array
  brightnessClass: Uint8Array
  radius: Float32Array
  metricMass: Uint32Array     // commits_total
  metricRecent: Uint32Array   // commits_12m
  metricImpact: Uint32Array   // stars_received
}

export function encodeTile(tile: TileData): ArrayBuffer
export function decodeTile(buffer: ArrayBuffer): TileData
```

### 3. Manifest (`packages/schema/src/manifest.ts`)

Schema Zod validado no boot do cliente. Estrutura completa em ADR-tiles-binarios-octree.

---

## Camadas e ordem de execucao

76 tasks em 13 camadas (74 `TODO` + 2 `DEFERRED`). Dentro de uma camada as tasks correm em paralelo; entre camadas ha dependencia real de dados, nao de conveniencia.

| Camada | Escopo | Squad | Bloqueia |
|--------|--------|-------|----------|
| **L0** | Monorepo, `packages/schema`, CI, docker compose | Todos | Tudo |
| **L1** | Ingestao GH Archive -> ClickHouse | Dados | L3 |
| **L2** | Worker de resolucao de linguagem | Dados | L4 |
| **L3** | Agregacao ClickHouse -> Postgres | Dados | L4 |
| **L4** | Classificacao: cor, brilho, galaxia, nebulosas, constelacoes | Dados | L5 |
| **L5** | Spatializer (forcas, angulo dourado, Perlin) | Dados | L6 |
| **L6** | Octree + tiles binarios + publicacao S3 | Dados | L8 |
| **L7** | Artefatos estaticos de consulta (shards de detalhe, indice de busca) | Dados | L10 |
| **L8** | Motor 3D: streaming de tiles, LOD, shaders | Universo | L9 |
| **L9** | Camera, niveis de zoom, fly-to | Universo | L10 |
| **L10** | HUD: busca, filtros, 6 lentes, painel de detalhe | Interface | — |
| **L11** | Eventos recentes: feed estatico, cometas, flashes | Universo | — |
| **L12** | Build local, publicacao, observabilidade | Infra | — |

> **L11 mudou de natureza.** O real-time por webhook do SDD Secao 15 exige um servidor recebendo POSTs e mantendo WebSockets abertos. Sem servidor, `GU-1101` e `GU-1102` estao `DEFERRED` e `GU-1105` entrega o efeito visivel via feed estatico periodico. Isso **nao e tempo real** e a UI nao pode chamar assim.

### Paralelismo entre squads

L0 e barreira dura: `packages/schema` precisa existir antes de qualquer squad comecar, porque e ele que define os tipos que os quatro consomem.

Depois de L0, tres frentes correm em paralelo:

```
L0 (todos) ─┬─> L1 -> L2 -> L3 -> L4 -> L5 -> L6 ──┐   [Dados]
            │                                       ├─> L10 -> L11 -> L12
            ├─> L7 ────────────────────────────────┤   [Infra]
            │                                       │
            └─> L8 -> L9 ──────────────────────────┘   [Universo]
```

**O Squad Universo nao espera o Squad Dados.** L8 e desenvolvido contra tiles sinteticos gerados por `packages/schema` (task L0-06) — mesmo codec, mesmo layout, dados fabricados. Quando L6 entrega tiles reais, e so trocar a URL base. Se o motor 3D so pudesse comecar depois do pipeline completo, o caminho critico dobraria.

---

## Registro de riscos

Riscos herdados do SDD Secao 16 permanecem. Estes sao os **novos**, criados pela decisao de escala total — todos com uma task de mitigacao correspondente.

| ID | Risco | Prob. | Impacto | Mitigacao | Task |
|----|-------|-------|---------|-----------|------|
| **R-01** | ~~Custo de infra sem receita~~ — **NEUTRALIZADO** por `ADR-20260728-hospedagem`: build local + entrega estatica, custo recorrente zero. `GU-108` continua valendo, mas como gate de **tempo e disco**, nao de dinheiro. | — | — | — | GU-108 |
| **R-10** | **O build depende de uma maquina pessoal.** Sem cron em servidor, o universo so atualiza quando o owner roda o pipeline. Envelhece em silencio. | Alta | Universo desatualizado sem ninguem perceber | Idade do snapshot visivel na UI (GU-1006); relatorio de idade ao fim de cada execucao (GU-1203) | GU-1006, GU-1203 |
| **R-02** | Backfill de ~130k arquivos horarios falha no meio e reinicia do zero | Alta | Dias de trabalho perdidos | Checkpoint por arquivo em `pipeline_runs`; ingest idempotente por `(date, hour)`; retomada automatica | L1-03 |
| **R-03** | **Metrica enganosa**: "commits totais" e na verdade "commits publicos desde 2011-02-12". Usuario le como total de carreira. | Alta | Perda de credibilidade do produto | Rotulo explicito no painel de detalhe e no onboarding: "commits publicos desde fev/2011" | L10-09 |
| **R-04** | Cobertura de linguagem baixa deixa boa parte do universo em `unknown` | Media | Universo cinza, galaxias vazias | Gate de release `language_coverage_pct >= 85%`; metrica visivel no HUD | L2-05, L10-08 |
| **R-05** | Divergencia entre `encodeTile` e `decodeTile` corrompe tiles silenciosamente | Media | Universo renderiza lixo sem erro | Codec unico em `packages/schema` + teste de round-trip com fuzzing | L6-02 |
| **R-06** | 30M estrelas nao mantem 60fps mesmo com instancing | Media | Produto inutilizavel | Orcamento de performance como criterio de aceite em L8-07 (>= 50fps @1080p com 500k estrelas visiveis); LRU com teto de memoria | L8-07 |
| **R-07** | Spatializer O(n²) na repulsao mutua nao termina para 30M estrelas | Alta | Pipeline nunca completa | Barnes-Hut (quadtree, O(n log n)) desde a primeira implementacao — nao otimizar depois | L5-02 |
| **R-08** | Sync ClickHouse -> Postgres diverge silenciosamente | Media | UI mostra numero diferente do universo | Teste de reconciliacao por amostragem a cada run; alerta se divergencia > 0,1% | L3-05 |
| **R-09** | ToS do GitHub / privacidade em escala total. Universo expoe perfil de ~30M pessoas reais, incluindo contas dormentes rotuladas como "buraco negro"/"abandonada". | Media | Takedown, dano reputacional | So dados publicos; processo de opt-out documentado e honrado no pipeline (lista de exclusao aplicada em L4); revisar rotulos pejorativos na UI | L4-06, L12-07 |

**R-01 e R-09 sao os unicos riscos deste registro que nao se resolvem com engenharia.** R-01 e decisao de orcamento e precisa de resposta antes de L1-08 disparar o backfill completo. R-09 e decisao de produto sobre como rotular pessoas reais — recomendo trocar "conta abandonada" por linguagem neutra na UI, mantendo a metafora visual.

---

## Definicao de pronto

Uma task so e `DONE` quando:

1. Criterios de aceite em `work/tasks.yaml` verificados um a um
2. Comandos de `verify` executados com saida registrada
3. Testes passam (`pnpm -r test`) e tipos compilam (`pnpm -r typecheck`)
4. Evidencia gravada em `docs/progress/github-universe/<TASK-ID>/`
5. Entrada em `work/progress.md`

Sem evidencia, a task nao esta pronta — independente do codigo estar escrito.
