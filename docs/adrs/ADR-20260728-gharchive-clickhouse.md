# ADR-20260728: GH Archive + ClickHouse Proprio como Fonte de Dados

**Status**: ACCEPTED
**Date**: 2026-07-28
**Deciders**: Danilo (owner)
**Depende de**: ADR-20260728-escala-github-completo

## Contexto

Decidida a escala total (todos os devs do GitHub), a coleta via GitHub API foi descartada. Precisamos de uma fonte que entregue atividade publica de ~30M contas sem custo por conta.

**GH Archive** (gharchive.org) grava todos os eventos publicos do GitHub desde 2011-02-12, publicados como arquivos horarios `.json.gz` em `https://data.gharchive.org/YYYY-MM-DD-H.json.gz`. Licenca CC-BY-4.0.

Existem tres formas de consumir:

1. **BigQuery public dataset** (`githubarchive.day.*`) — SQL direto, sem infra propria
2. **Download dos `.json.gz`** + warehouse proprio
3. **Playground publico da ClickHouse** (`play.clickhouse.com`, dataset `github_events`) — ~9B linhas, so leitura

### Risco descoberto no BigQuery

O site do GH Archive afirma que o dataset BigQuery e "automatically updated every hour". Porem a discussao [igrigorik/gharchive.org#307](https://github.com/igrigorik/gharchive.org/discussions/307), aberta em 2024-11-01, relata que o dataset esta **sem atualizacao ha ~2 anos** — e permanece sem resposta do mantenedor.

Nao ha confirmacao oficial de qual informacao esta correta. Construir o caminho critico sobre um dataset cuja atualidade e contestada e inaceitavel para um produto que se propoe a mostrar o GitHub "respirando" (SDD Secao 15).

## Decisao

**Ingerir os arquivos horarios de `data.gharchive.org` em uma instancia ClickHouse propria.**

- Fonte de verdade: os `.json.gz` horarios. Esses sao gerados pelo mesmo processo que alimenta o site e nao dependem do pipeline BigQuery.
- Warehouse: **ClickHouse self-hosted**. Referencia de schema e viabilidade: [ClickHouse GitHub events dataset](https://clickhouse.com/docs/getting-started/example-datasets/github-events) — ~9B linhas, ~400 GB comprimido / ~3 TB descomprimido, com agregacoes complexas em segundos.
- BigQuery: **rejeitado como dependencia**, permitido apenas como acelerador opcional de backfill historico se validarmos a atualidade dele (task L1-05, opcional).
- Playground ClickHouse: usado para **prototipar e validar queries** antes de ter warehouse proprio, nunca em runtime.

### Eventos relevantes

De ~20 tipos de evento do GH Archive, o universo consome 6:

| Evento | Alimenta |
|--------|----------|
| `PushEvent` | Commits (via `payload.size`), estrela, brilho, cometas |
| `CreateEvent` (ref_type=repository) | Nascimento de planeta |
| `WatchEvent` | Stars recebidas -> lente "Impacto", tamanho do planeta |
| `ForkEvent` | Forks do repo |
| `IssuesEvent` / `PullRequestEvent` | Luas |
| `MemberEvent` | Constelacoes (organizacoes) |

### Contagem de commits

`PushEvent.payload.commits[]` e **truncado em 20 itens**. `PushEvent.payload.size` traz a contagem real do push, e `distinct_size` desconta commits ja vistos em outros refs.

**Regra: usar `distinct_size` para somar commits.** Usar `size` inflaria merges e pushes de branches duplicadas; usar `length(commits)` truncaria em 20 e subestimaria pushes grandes.

## Alternativas Consideradas

### A. BigQuery `githubarchive.day.*` (rejeitada como dependencia)
- Zero infra, SQL imediato, custo por bytes escaneados
- **Atualidade contestada** (discussao #307) — mata o caso de uso de universo vivo
- Vendor lock-in em GCP para o caminho critico
- Custo recorrente por query cresce com a frequencia de snapshot

### B. Playground publico da ClickHouse (rejeitada como dependencia)
- Read-only, sem SLA, sem garantia de continuidade
- Nao permite criar as materialized views que o pipeline exige
- **Aceito para prototipagem** (task L1-01)

### C. Postgres puro como warehouse (rejeitada)
- 9B linhas com agregacao por dev nao e carga OLTP
- Sem compressao colunar: ~3 TB em heap + indices
- `GROUP BY actor_login` sobre 9B linhas levaria horas

### D. DuckDB + Parquet no S3 (considerada, rejeitada para runtime)
- Excelente custo/beneficio, sem servidor
- Ingestao incremental horaria e desajeitada (reescrita de particoes)
- Sem materialized views incrementais — cada refresh reprocessa a janela
- **Mantida como opcao de fallback** se o custo do ClickHouse inviabilizar

### E. GH Archive `.json.gz` -> ClickHouse proprio (aceita)
- Fonte primaria sem intermediario contestado
- ClickHouse comprovadamente aguenta esse dataset especifico
- Materialized views incrementais: agregados por dev atualizam a cada hora ingerida, sem full scan
- Controle total sobre schema, particionamento e ordering key

## Consequencias

### Positivas
- Independencia de qualquer dataset publico intermediario
- Ingestao incremental horaria alinha com a promessa de universo vivo
- Materialized views tornam o "snapshot" um `SELECT` barato, nao um job de horas

### Negativas
- **Infra paga desde o dia 1**: ClickHouse com ~500 GB + backfill de 1,2 TB. Nao existe free tier viavel.
- **Backfill inicial e longo**: ~130.000 arquivos horarios (2011-02-12 -> hoje). Download + parse e medido em dias, nao horas. Precisa ser retomavel (checkpoint por arquivo).
- Operacao de ClickHouse vira responsabilidade do Squad Infra (backup, merges, disco)
- GH Archive tem **lacunas conhecidas** em alguns periodos historicos; o pipeline nao pode assumir continuidade perfeita de horas

### Neutras
- A GitHub API continua no projeto, com escopo redefinido: enriquecimento de perfil (avatar, bio, org), resolucao de linguagem de repo, e webhooks de real-time
