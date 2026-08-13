# GitHub Universe

> Visualizacao 3D navegavel de **todo o GitHub publico**. Desenvolvedores sao estrelas, repositorios sao planetas, linguagens sao galaxias, organizacoes sao constelacoes.

**Status:** planejamento concluido, implementacao nao iniciada. 75 tasks atomicas em `work/tasks.yaml`.

---

## A ideia

Cada desenvolvedor vive como uma estrela cujo comportamento visual codifica dois eixos independentes:

- **A cor e o historico.** Determinada pelo total de commits, seguindo a sequencia principal estelar real — de ana azul a supergigante vermelha. Uma estrela nunca muda de cor.
- **O brilho e o presente.** Determinado pela atividade nos ultimos 12 meses, de classe Ia (supernova) a classe V (ana negra).

Da para ser uma supergigante vermelha apagada: dez mil commits historicos e nenhum no ultimo ano. Ou uma ana azul em supernova: um iniciante em ritmo frenetico. E a separacao desses dois eixos que torna o mapa legivel.

Ao redor de cada estrela orbitam planetas (repositorios, dimensionados por stars) com luas (issues e PRs abertos). Linguagens formam galaxias com cores proprias; organizacoes desenham constelacoes ligando seus membros.

## Escala

| | |
|---|---|
| Desenvolvedores | ~30M ativos |
| Eventos processados | ~9B (GH Archive, desde 2011-02-12) |
| Repositorios | ~50M |
| Custo por estrela no tile binario | 36 bytes (+ header de 40 bytes por tile) |

Nao existe fase de MVP reduzido — a escala alvo e o GitHub inteiro desde a primeira linha de codigo. O que varia entre desenvolvimento e producao e apenas a janela temporal de ingestao: 24h em dev, 30 dias em staging, historico completo em producao. Mesmo codigo, mesmo schema, mesmas queries.

## Arquitetura

```
GH Archive (.json.gz horario)
        |
        v
  ClickHouse  ~9B eventos, materialized views incrementais
        |
        v
  Postgres    fatia curada para leitura por chave (perfil, repos, orgs)
        |
        v
  Spatializer forcas + angulo dourado + Barnes-Hut O(n log n)
        |
        v
  Octree      tiles binarios de 36 bytes/estrela
        |
        v
  S3 / CDN -> browser: streaming por viewport, GPU instancing
```

**Por que nao a GitHub API.** Coletar 30M devs a 15.000 req/hora levaria ~83 dias por snapshot — 83x acima do teto de um GitHub App. O limite e da contraparte, nao da infra. O GH Archive desacopla o custo de coleta do numero de contas: passa a ser funcao do volume de eventos. A GitHub API continua no projeto, com escopo reduzido a enriquecimento de perfil e webhooks de tempo real.

**Por que nao um snapshot JSON.** O formato original do SDD produziria ~24 GB (~7,2 GB comprimido) e estouraria o heap da aba antes do download terminar. Os tiles binarios vao da rede direto para `Float32Array` e para o buffer da GPU, sem parse e sem alocar um objeto por estrela.

Cada decisao esta registrada em [`docs/adrs/`](docs/adrs/INDEX.md), com as alternativas que foram consideradas e rejeitadas.

## Stack

TypeScript ponta a ponta · pnpm workspaces · ClickHouse · PostgreSQL · Redis · S3/R2 · Next.js 16 (App Router) · React Three Fiber + Three.js + GLSL · Zustand · Fastify · Vitest · Playwright

## Estrutura

```
apps/web         canvas 3D + HUD (Next.js)
apps/api         serving de detalhe, busca, webhooks (Fastify)
packages/schema  CONTRATO: tipos, Zod, codec binario de tile
packages/pipeline  ETL: ingest, enrich, aggregate, classify, spatialize, tile
packages/universe  motor 3D: octree, LOD, shaders, camera
infra/           ClickHouse DDL, migrations Postgres, docker compose
docs/adrs/       decisoes arquiteturais
docs/plans/      plano de implementacao
work/tasks.yaml  75 tasks atomicas com criterios de aceite
```

`packages/schema` e o unico ponto de verdade do contrato binario: `encodeTile` e `decodeTile` moram juntos, sao usados pelos dois lados e tem teste de round-trip. Writer e reader nao podem divergir por construcao.

## Documentacao

| Documento | Conteudo |
|-----------|----------|
| [`github_universe_sdd.md`](github_universe_sdd.md) | Especificacao visual e conceitual completa |
| [`docs/plans/`](docs/plans/) | Plano de implementacao, camadas L0-L12, registro de riscos |
| [`docs/adrs/INDEX.md`](docs/adrs/INDEX.md) | Decisoes arquiteturais e o que elas substituem no SDD |
| [`work/tasks.yaml`](work/tasks.yaml) | Tasks atomicas com criterios de aceite e comandos de verificacao |

O SDD segue valido na modelagem visual (classificacao estelar, brilho, posicionamento, navegacao, LOD). Os ADRs o substituem na fonte de dados, no formato de saida e no escopo — cada substituicao esta marcada no indice.

## Honestidade sobre os dados

O projeto exibe informacao sobre milhoes de pessoas reais, entao vale ser explicito sobre o que os numeros significam:

- **"Commits totais" quer dizer "commits em pushes publicos desde 2011-02-12".** Commits anteriores a essa data, em repositorios privados, ou em repositorios que se tornaram privados depois simplesmente nao existem no universo. A UI diz isso onde a metrica aparece.
- **A galaxia de um dev depende da linguagem do repositorio ter sido resolvida.** Como resolver 200M+ repositorios levaria mais de um ano, a resolucao e feita em ordem decrescente de peso de commits. Quem ainda nao foi resolvido fica em uma galaxia `unknown` cinza — nunca em uma galaxia adivinhada por heuristica. Uma estrela na galaxia errada e pior que uma estrela numa galaxia "nao sei".
- **A cobertura e medida, nao presumida.** `language_coverage_pct` fica visivel na interface e trava o build de producao abaixo de 85%.
- **Opt-out e honrado no pipeline**, antes da espacializacao. Ver [`docs/PRIVACY.md`](docs/PRIVACY.md) — como pedir remocao e o que sai e nao sai.

Somente dados publicos sao usados. Dados do GH Archive sob licenca CC-BY-4.0.

## Branches

| Branch | Papel |
|--------|-------|
| `main` | Producao. Recebe merge apenas de `release`. |
| `release` | Estabilizacao. Recebe merge de `develop`, so aceita correcoes. |
| `develop` | Integracao. Base das branches de feature. |

Feature branches saem de `develop` e voltam por PR: `feat/GU-XXX-descricao`.

## Executando uma task

Cada task e atomica, tem criterios de aceite verificaveis e exige evidencia gravada em `docs/progress/github-universe/<TASK-ID>/`. Uma task so esta pronta com evidencia — nao basta o codigo existir.

```bash
/execute-task GU-001
```

`GU-001` (scaffold do monorepo) e o ponto de entrada; nenhuma outra task roda antes dela.

Tres gates bloqueiam o projeto e nao podem ser pulados:

| Gate | Task | Bloqueia |
|------|------|----------|
| Custo do backfill medido e aprovado | `GU-108` | Provisionamento de producao |
| Cobertura de linguagem >= 85% | `GU-205` | Build de universo em producao |
| Revisao de privacidade e ToS | `GU-1205` | Lancamento publico |

## Licenca

A definir.
