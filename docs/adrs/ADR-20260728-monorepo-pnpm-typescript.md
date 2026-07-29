# ADR-20260728: Monorepo pnpm com TypeScript Ponta a Ponta

**Status**: ACCEPTED
**Date**: 2026-07-28
**Deciders**: Danilo (owner)
**Resolve**: SDD Secao 18.1 (linguagem do pipeline ETL)

## Contexto

O SDD deixou em aberto (Secao 18.1) se o pipeline ETL seria Node.js ou Python, e nao definiu estrutura de repositorio. Com 4 squads trabalhando em paralelo (SDD Secao 10) sobre um contrato binario (ADR-tiles-binarios-octree), a forma de compartilhar esse contrato e a decisao estrutural mais importante do projeto.

## Decisao

**Monorepo unico, pnpm workspaces, TypeScript em todos os pacotes.**

```
githubgalaxy/
├── apps/
│   ├── web/           Next.js 16 (App Router) — canvas 3D + HUD
│   └── api/           Fastify — serving de detalhe, busca, webhooks
├── packages/
│   ├── schema/        CONTRATO: tipos, Zod, codec binario de tile
│   ├── pipeline/      ETL: ingest, aggregate, classify, spatialize, tile
│   ├── universe/      Motor 3D: R3F, shaders, octree, LOD, camera
│   └── config/        tsconfig/eslint compartilhados
└── infra/
    ├── clickhouse/    DDL + materialized views
    ├── postgres/      Migrations
    └── docker/        compose local
```

### `packages/schema` e o contrato, e ele e executavel

O SDD (Secao 10) define contratos entre squads como documento. Documento nao falha o build. Aqui o contrato e **codigo compartilhado**:

- Tipos TS de todas as entidades (`Star`, `Galaxy`, `Planet`, `TileHeader`)
- Schemas Zod para validacao runtime de fronteira (manifest, resposta de API)
- **`encodeTile` / `decodeTile`** — o codec binario, usado pelo `pipeline` (escreve) e pelo `universe` (le)

Um unico codec elimina a classe de bug mais perigosa do ADR-tiles: writer e reader divergirem em offset. Com dois codecs em duas linguagens, essa divergencia e questao de tempo. Com um, e impossivel por construcao.

### Por que TypeScript no ETL

O ETL nao e data science. As operacoes pesadas — agregacao sobre 9B linhas — rodam **dentro do ClickHouse**, em SQL. O que o Node faz e orquestrar: baixar arquivos, chamar queries, escrever buffers binarios, subir para S3. Isso e I/O, onde Node e forte, e nao numerico, onde Python seria.

A unica etapa genuinamente numerica e o spatializer (SDD Secao 5: forcas + Perlin). Ela roda em `Float32Array` com laco simples, paralelizada por `worker_threads` — sem necessidade de numpy. Se um dia virar gargalo medido, a saida e WASM/Rust nesse modulo isolado, nao reescrever o pipeline.

**Custo evitado:** com Python, o codec binario e os tipos existiriam duas vezes (Pydantic + Zod), exigindo teste de contrato cruzado e sincronizacao manual a cada mudanca de layout.

## Alternativas Consideradas

### A. Python (ETL) + Node (API/web) (rejeitada)
- numpy/scipy ajudariam o spatializer
- Duplica o contrato: codec binario em duas linguagens, tipos em dois sistemas
- Dois toolchains, dois CIs, dois runtimes em producao

### B. Repos separados por squad (rejeitada)
- `packages/schema` viraria pacote npm publicado: toda mudanca de layout exige publish + bump em 3 repos
- Quebra de contrato aparece em runtime, nao no CI
- Para 1 pessoa (ou time pequeno), overhead sem beneficio

### C. Monorepo pnpm + TS (aceita)
- Contrato compartilhado por referencia de workspace, resolvido em tempo de build
- Um `tsc --noEmit` na raiz detecta quebra de contrato entre squads
- pnpm por eficiencia de disco e `workspace:*` estrito

## Consequencias

### Positivas
- Quebra de contrato entre squads e **erro de compilacao**, nao bug de producao
- Um comando (`pnpm -r build`) valida o projeto inteiro
- Squads trabalham em paralelo em diretorios disjuntos, com PRs no mesmo repo

### Negativas
- CI precisa de filtro por pacote afetado, senao roda tudo a cada commit (mitigado com `pnpm --filter ...[origin/main]`)
- Deploys diferentes do mesmo repo (Vercel para `web`, container para `api`, cron para `pipeline`) exigem configuracao de build root por app
- Spatializer em JS puro tera desempenho inferior a numpy — aceito ate haver medicao que justifique WASM

### Neutras
- Next.js **16.2.x (Active LTS)** — versao estavel corrente em 2026-07. O SDD citava Next.js 14, defasado.
- pnpm sobre npm/yarn por `workspace:*` estrito e store compartilhado
