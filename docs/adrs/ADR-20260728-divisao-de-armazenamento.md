# ADR-20260728: Divisao de Responsabilidade entre ClickHouse, Postgres, Redis e S3

**Status**: ACCEPTED
**Date**: 2026-07-28
**Deciders**: Danilo (owner)
**Depende de**: ADR-20260728-gharchive-clickhouse

## Contexto

O SDD (Secao 9) previa Redis + S3, e listava banco relacional como decisao pendente (Secao 18.3). O owner decidiu **incluir Postgres**.

Com ClickHouse entrando como warehouse (ADR irmao), o risco e ter quatro stores com papeis sobrepostos e nenhuma regra clara de onde um dado mora — o que produz duplicacao, divergencia e queries no lugar errado.

Este ADR fixa a fronteira.

## Decisao

Cada store tem um papel unico e uma regra de exclusao explicita.

### ClickHouse — analitico, append-only

**Dono de:** todo evento bruto e todo agregado derivado de evento.

| Tabela | Conteudo |
|--------|----------|
| `events_raw` | Eventos do GH Archive, particionado por mes, ordering key `(event_type, repo_name, created_at)` |
| `mv_dev_commits_monthly` | Materialized view: commits por dev por mes |
| `mv_dev_language_monthly` | Materialized view: commits por dev por linguagem por mes |
| `mv_repo_stars` | Materialized view: WatchEvents acumulados por repo |
| `mv_dev_totals` | Materialized view: totais correntes por dev (commits_total, commits_12m, repos, stars_received) |

**Nunca:** point lookup por chave em request de usuario. ClickHouse e otimo em `GROUP BY` sobre bilhoes de linhas e ruim em "me da a linha do dev X agora".

### Postgres — serving, mutavel, relacional

**Dono de:** a fatia curada que a aplicacao le por chave, e tudo que tem relacionamento.

| Tabela | Conteudo | Ordem de grandeza |
|--------|----------|-------------------|
| `devs` | Perfil curado: login, nome, avatar_url, galaxy_id, star_class, brightness_class, posicao (x,y,z), metricas correntes | ~30M linhas |
| `dev_metrics_monthly` | Historico mensal por dev (12 meses rolantes) — alimenta lentes Ascensao e Supernova | ~360M linhas, particionada por mes |
| `repos` | Repo curado: nome, owner_dev_id, language, stars, forks, orbit params | ~50M linhas |
| `orgs` / `org_members` | Constelacoes | ~5M / ~50M |
| `repo_languages` | Cache permanente de linguagem por repo (ver ADR-atribuicao-de-linguagem) | ~50M |
| `tile_manifest` | Indice do octree: tile_id, bbox, nivel, contagem, etag, path no S3 | ~200k |
| `pipeline_runs` | Auditoria de execucao do pipeline (inicio, fim, contagens, status) | ~10k |

**Nunca:** agregacao sobre eventos brutos. Se a query precisa varrer historico de eventos, ela pertence ao ClickHouse.

**Sobre `dev_metrics_monthly` (~360M linhas):** o dado tambem existe em `mv_dev_commits_monthly` no ClickHouse. A duplicacao e deliberada — a lente Ascensao faz point lookup por dev no painel lateral, que e carga OLTP. Particionamento mensal com `DROP PARTITION` alem de 12 meses mantem o tamanho estavel.

### Redis — efemero, sem fonte de verdade

- Rate limiting do worker de GitHub API (token bucket compartilhado entre replicas)
- Cache de resposta da API de serving (TTL 5 min), chaveado por tile_id e dev_id
- Fila de eventos real-time entre webhook receiver e broadcaster WebSocket
- Lock distribuido do pipeline (impede dois runs concorrentes)

**Nunca:** unico lugar onde um dado existe. Flush do Redis nao pode perder nada.

### S3 (ou Cloudflare R2) — imutavel, servido por CDN

- Tiles binarios do octree (`/tiles/{version}/{z}/{x}/{y}/{z}.bin`)
- Manifest do universo (`/universe/{version}/manifest.json`)
- Backfill bruto do GH Archive (arquivos `.json.gz` ja baixados, para reprocessamento sem re-download)

**Nunca:** sobrescrito. Cada build de universo gera um novo `version`; o manifest anterior continua servivel ate o cliente trocar.

## Alternativas Consideradas

### A. So ClickHouse (rejeitada)
- Serviria as agregacoes, mas point lookup e update de perfil sao carga errada
- Sem constraints relacionais para orgs/membros
- `UPDATE` em ClickHouse e mutacao assincrona pesada, inadequada para dados curados

### B. So Postgres (rejeitada)
- Ja descartado no ADR-gharchive-clickhouse: 9B linhas de evento nao e carga OLTP

### C. ClickHouse + Postgres + Redis + S3 (aceita)
- Cada carga no store certo, com regra de exclusao escrita
- Custo: 4 sistemas para operar

## Consequencias

### Positivas
- Regra de decisao inequivoca para qualquer task futura: agregacao sobre eventos -> ClickHouse; leitura por chave -> Postgres; efemero -> Redis; binario versionado -> S3
- Fronteira clara evita que o Squad Universo consulte ClickHouse em runtime (o que derrubaria a latencia)

### Negativas
- **4 sistemas operacionais** — o maior custo de complexidade do projeto. Squad Infra precisa de backup, monitoramento e runbook para cada.
- **Duplicacao ClickHouse -> Postgres** exige um step de sync no pipeline (L3-04) e um teste de reconciliacao (L3-05). Se divergirem silenciosamente, a UI mostra numero diferente do universo.
- Custo de infra estimado: ClickHouse ~500GB + Postgres ~300GB + Redis + egress de CDN

### Neutras
- S3 vs Cloudflare R2 fica em aberto e e decidido no L12 por custo de egress; a interface (`S3Client` compativel) e a mesma
