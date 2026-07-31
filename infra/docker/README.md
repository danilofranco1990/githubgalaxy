# Infra de build local (Docker Compose)

Stack de **build local** do GitHub Universe: ClickHouse + Postgres 16 + MinIO.
`ADR-20260728-hospedagem`: estas ferramentas existem apenas na maquina do owner,
**nunca sao publicadas**. A entrega e Cloudflare R2 (artefatos) + Pages (site).

Nao ha Redis aqui — o ADR-hospedagem eliminou o Redis da arquitetura ("nao ha
API para limitar"). O acceptance original de GU-007 pedia redis 7; divergencia
registrada na evidencia da task.

## Subir

```powershell
# da raiz do repo
Copy-Item .env.example infra/docker/.env   # opcional — defaults ja funcionam
docker compose -f infra/docker/compose.yml up -d
docker compose -f infra/docker/compose.yml ps
```

O compose le `.env` do **project directory** — o diretorio do compose file
(`infra/docker/`), nao o current working directory. **Medido no compose
v2.39**: um `.env` na raiz do repo nao e visto pelo compose. Por isso o
contrato de variaveis (`infra/docker/.env.example` na raiz? nao — leia
abaixo) vive na raiz e a instancia local vive em `infra/docker/.env`:

| Arquivo | Papel |
|---|---|
| `.env.example` (raiz do repo) | **Contrato** — todas as variaveis, com defaults de dev |
| `infra/docker/.env` | Instancia local, gitignored; criada copiando o contrato |

Sem `.env`, os defaults embutidos no proprio compose (`${VAR:-default}`) sao
os mesmos do `.env.example` — subir sem `.env` funciona e usa as mesmas
credenciais de dev.

Os 3 servicos ficam `(healthy)` em poucos segundos (imagens ja baixadas). O
servico `minio-init` roda **uma vez**, cria o bucket `universe` e sai 0.

## Portas no host

| Servico | Porta host | Container | Uso |
|---|---|---|---|
| ClickHouse HTTP | 8123 | 8123 | drivers/interface HTTP |
| ClickHouse native | **9100** | 9000 | clientes nativos vindos do host |
| Postgres | 5432 | 5432 | psql / drivers |
| MinIO API | **9000** | 9000 | API S3 (padrao — GU-827 integra sem mudanca de codigo) |
| MinIO console | 9001 | 9001 | http://localhost:9001 (UI web) |

### Por que o native do ClickHouse e 9100 e nao 9000?

ClickHouse native (9000) e MinIO API (9000) conflitam no host. Decisao:
**MinIO fica em 9000** — e o padrao S3 que GU-827 testa sem mudanca de codigo,
e `minioadmin` em 9000 e o que qualquer ferramenta espera. O native do
ClickHouse vai para **9100 no host**, mas **continua em 9000 dentro da rede
compose** — que e como os outros servicos e o `docker compose exec -T
clickhouse clickhouse-client ...` do GU-101 o acessam. Zero surpresa para o
codigo do pipeline; so quem conecta de fora (DBeaver, `clickhouse-client`
nativo do host) usa a porta 9100.

## Credenciais de dev (somente locais)

| Servico | Usuario | Senha | Observacao |
|---|---|---|---|
| ClickHouse | `clickhouse` | `clickhouse` | **o entrypoint REMOVE o usuario `default` da imagem** (medido) — so existe o `clickhouse` |
| Postgres | `postgres` | `postgres` | banco `universe` criado no boot |
| MinIO | `minioadmin` | `minioadmin` | credenciais raiz do proprio MinIO |

Detalhe que economiza horas: `clickhouse-client` **sem credenciais** dentro do
container funciona — ele usa as env vars `CLICKHOUSE_USER`/`CLICKHOUSE_PASSWORD`
que o compose injeta (medido: `env | grep CLICKHOUSE`). O comando do GU-101
(`docker compose exec -T clickhouse clickhouse-client --queries-file
infra/clickhouse/schema.sql`) funciona sem flags. Fora do container (DBeaver,
driver), use usuario `clickhouse` / senha `clickhouse` na porta 9100.

Tudo configuravel em `.env.example` (contrato) → `.env` (instancia local,
gitignored). **Nenhuma credencial commitada.** Se rodar `docker compose
config`, as credenciais aparecem expandidas — e esperado, e dev local.

## Healthchecks reais

| Servico | Teste | Falha se |
|---|---|---|
| clickhouse | `clickhouse-client --query 'SELECT 1'` | o servidor nao responde query |
| postgres | `pg_isready -U postgres -d universe` | o banco nao aceita conexao |
| minio | `curl -f http://localhost:9000/minio/health/live` | a API S3 nao responde live check |

Todos com `interval: 3s`, `retries: 20`, `start_period: 5s`. O `minio-init`
depende de `minio` healthy (`depends_on: condition: service_healthy`), entao o
bucket so e criado com a API de pe.

## Bucket do MinIO

Criado no boot pelo servico `minio-init`:

```powershell
# ver o log do init (prova da criacao do bucket)
docker compose -f infra/docker/compose.yml logs minio-init

# listar o bucket de um container mc (nao persiste alias entre containers)
docker compose -f infra/docker/compose.yml run --rm minio-init sh -c "mc alias set local http://minio:9000 minioadmin minioadmin && mc ls local/universe"
```

`mc mb --ignore-existing` e idempotente: se o bucket ja existe, nao falha.
O bucket e recriado automaticamente no boot sempre que o volume `minio-data`
estiver vazio.

## Reset de volumes (perde dados de ingestao local)

```powershell
docker compose -f infra/docker/compose.yml down -v
docker compose -f infra/docker/compose.yml up -d
```

`down -v` apaga os **volumes nomeados** (`universe_clickhouse-data`,
`universe_postgres-data`, `universe_minio-data`):

- **ClickHouse**: perde toda a ingestao local (tabela `events_raw` e o que
  mais existir). O dado bruto e rederivavel do GH Archive — nada que importa
  vive fora do repo/Archive (ADR-hospedagem).
- **Postgres**: perde a fatia curada local.
- **MinIO**: perde o conteudo do bucket `universe` (tiles/artefatos de build
  local). O **bucket em si nao precisa ser recriado a mao** — o `minio-init`
  roda de novo no proximo `up` e cria com `mc mb --ignore-existing`. Objetos
  dentro do bucket, nao: esses se foram com o volume.

Se quiser resetar **um** servico (ex.: so o ClickHouse):

```powershell
docker compose -f infra/docker/compose.yml rm -sf clickhouse
docker volume rm universe_clickhouse-data
docker compose -f infra/docker/compose.yml up -d
```

Nao use `down -v` com pressa: ele e aposentadoria, nao pausa. Para pausar e
retomar sem perder nada, `docker compose stop` / `start` preserva os volumes.

## Limite de memoria do ClickHouse (~8 GB)

A maquina de build tem 15,9 GB de RAM. `infra/docker/clickhouse/config.d/memory.xml`
(merge config montado em `config.d/`) fixa `max_server_memory_usage` em
**8589934592 bytes (8 GiB)**, deixando ~7,9 GB para o resto do sistema. Sem
isso o ClickHouse usaria a RAM total do host e derrubaria a maquina na
primeira hora de ingestao.

**GU-1201 revisita este mesmo limite** (criterio identico: "~8 GB dos 15,9
GB"). O arquivo e a unica fonte do numero; nao duplique em outro lugar e
atualize a evidencia da GU-1201 se mudar.

**Medido no boot (GU-007):** a VM do Docker Desktop expoe **7.904 MB** de RAM
ao container (o host tem 15,9 GB — a VM e menor). O ClickHouse corta
("cut down") qualquer `max_server_memory_usage` acima de `0.9 x RAM visivel`,
entao o valor efetivo e **7.459.330.867 bytes (~6,9 GiB)** — mais conservador
que os 8 GiB declarados, nunca mais agressivo. Confira com:

```powershell
docker compose -f infra/docker/compose.yml exec -T clickhouse clickhouse-client --query "SELECT name, value FROM system.server_settings WHERE name='max_server_memory_usage'"
```

O data root do Docker (VHDX) vive em `D:\Docker` (configuracao do Docker
Desktop, escopo de GU-1201). O `C:` nao tem espaco para o ClickHouse.

## Verificacao rapida de cada servico

```powershell
# ClickHouse — query de verdade
docker compose -f infra/docker/compose.yml exec -T clickhouse clickhouse-client --query "SELECT version(), 1"

# Postgres — conexao de verdade
docker compose -f infra/docker/compose.yml exec -T postgres psql -U postgres -d universe -c "SELECT 1"

# MinIO — health live + bucket
docker compose -f infra/docker/compose.yml exec minio curl -sf http://localhost:9000/minio/health/live
docker compose -f infra/docker/compose.yml logs minio-init   # "universe/" na listagem final
```

## Saude geral

```powershell
docker compose -f infra/docker/compose.yml ps        # 3 servicos (healthy) + minio-init (exited 0)
docker compose -f infra/docker/compose.yml config    # valida sintaxe e interpola as variaveis
```

Tudo roda no Docker Desktop (Windows); os caminhos de volume relativos
(`./clickhouse/...`) sao resolvidos em relacao ao arquivo compose.
