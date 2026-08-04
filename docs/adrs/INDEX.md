# Architecture Decision Records — GitHub Universe

Registro cronologico das decisoes arquiteturais. Cada ADR e imutavel depois de ACCEPTED; mudancas viram um novo ADR que substitui o anterior.

| ADR | Titulo | Status | Resolve / Substitui |
|-----|--------|--------|---------------------|
| [ADR-20260728-escala-github-completo](ADR-20260728-escala-github-completo.md) | Escala alvo: GitHub completo, sem fase MVP de 10k devs | ACCEPTED | Substitui SDD Secoes 1 (escopo) e 17 (roadmap) |
| [ADR-20260728-gharchive-clickhouse](ADR-20260728-gharchive-clickhouse.md) | GH Archive + ClickHouse proprio como fonte de dados | ACCEPTED | Substitui SDD Secao 11 (fonte do pipeline) |
| [ADR-20260728-divisao-de-armazenamento](ADR-20260728-divisao-de-armazenamento.md) | Papel de ClickHouse, Postgres, Redis e S3 | ACCEPTED | Resolve SDD Secao 18.3 |
| [ADR-20260728-tiles-binarios-octree](ADR-20260728-tiles-binarios-octree.md) | Octree de tiles binarios substitui o snapshot JSON unico | ACCEPTED | Substitui SDD Secao 12 |
| [ADR-20260728-atribuicao-de-linguagem](ADR-20260728-atribuicao-de-linguagem.md) | Atribuicao de galaxia por cobertura ponderada de eventos | ACCEPTED | Reescreve SDD Secao 6 passo 2 |
| [ADR-20260728-monorepo-pnpm-typescript](ADR-20260728-monorepo-pnpm-typescript.md) | Monorepo pnpm com TypeScript ponta a ponta | ACCEPTED | Resolve SDD Secao 18.1 |
| [ADR-20260728-hospedagem](ADR-20260728-hospedagem.md) | Build local, entrega estatica — sem servidor | ACCEPTED | Resolve SDD Secao 18.2; emenda ADR-divisao-de-armazenamento |
| [ADR-20260729-errata-tamanho-do-tile](ADR-20260729-errata-tamanho-do-tile.md) | Errata aritmetica do tamanho do tile: 40 + 36N, nao 32 + 34N | ACCEPTED | Emenda ADR-tiles-binarios-octree (so os totais; layout inalterado) |
| [ADR-20260802-re-sourcing-commits](ADR-20260802-re-sourcing-commits.md) | Re-sourcing da contagem de commits para o formato novo do GH Archive (PullEvent sem size/distinct_size desde 2025-11) | ACCEPTED | Emenda ADR-escala-github-completo (metrica de commits) — metrica declarada indisponivel na janela do formato novo, cobertura parcial no manifest (GU-109) |

## Decisoes da Secao 18 do SDD

| # | Decisao pendente | Status |
|---|------------------|--------|
| 1 | Linguagem do pipeline ETL | **RESOLVIDA** — TypeScript (ADR-monorepo) |
| 2 | Hospedagem do backend (Railway vs Fly.io) | **RESOLVIDA** — nao ha backend. Build na maquina local, entrega estatica em Cloudflare R2 + Pages (ADR-hospedagem) |
| 3 | Banco relacional no MVP | **RESOLVIDA** — Postgres + ClickHouse + Redis + S3 (ADR-divisao-de-armazenamento) |
| 4 | Autenticacao de usuarios | **ABERTA** — nao bloqueia L0-L11. Universo e 100% anonimo para leitura; login so seria necessario para features de personalizacao |
| 5 | Frequencia do snapshot | **RESOLVIDA POR CONSEQUENCIA** — ingestao horaria continua (GH Archive publica de hora em hora); rebuild de tiles diario. Ver L1-04 e L6-05 |
| 6 | Selecao dos 10k devs iniciais | **OBSOLETA** — nao ha selecao; o universo e completo (ADR-escala-github-completo) |
| 7 | Multiplas plataformas (desktop/mobile) | **ABERTA** — fora de escopo de L0-L12. WebGL2 e o alvo unico |
| 8 | Monetizacao | **ABERTA** — deixou de ser bloqueio tecnico: com custo recorrente zero (ADR-hospedagem), o risco R-01 foi neutralizado |
