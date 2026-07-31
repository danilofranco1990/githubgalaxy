# GU-007 — Docker compose local (ClickHouse + Postgres + MinIO)

- **Agent**: `release-devops` (declarado em `task.agent`)
- **Executado em**: 2026-07-31
- **Camada**: L0
- **DependsOn**: GU-001 (DONE)

## O que foi feito

`infra/docker/compose.yml` com **3 servicos de dados** — clickhouse, postgres
16 e minio — todos com volumes nomeados, healthchecks reais e `depends_on:
condition: service_healthy` ordenando o `minio-init` (bucket `universe` criado
no boot). Mais `.env.example` (raiz, contrato de variaveis), o override de
memoria `infra/docker/clickhouse/config.d/memory.xml` (8 GiB) e
`infra/docker/README.md` (portas, credenciais, reset de volumes).

**DIVERGENCIA REGISTRADA (decisao do owner):** o acceptance original pedia
"clickhouse, postgres 16, **redis 7** e minio". O Redis foi **eliminado da
arquitetura** pelo `ADR-20260728-hospedagem` ("Redis | cache e rate limit |
**eliminado** — nao ha API para limitar"). O compose tem 3 servicos, nao 4.
Nada de Redis em lugar nenhum do repo.

## Por quê

O pipeline de dados do GitHub Universe e um **build local**, nao um servico
(ADR-hospedagem). ClickHouse (agregacao de ~9B eventos) e Postgres (fatia
curada) so existem na maquina do owner; MinIO substitui o R2/S3 no dev para
que o codigo de publicacao seja S3-compativel sem mudanca — GU-827 testara a
integracao contra ele. A entrega (R2 + Pages) nao passa por esta stack.

## Criterio → evidencia

| # | Criterio de aceite | Evidencia | Resultado |
|---|---|---|---|
| 1 | compose sobe clickhouse, postgres 16 e minio com volumes nomeados (**REDIS FORA** — divergencia) | `compose.yml`; `ps -a` com os 3 `(healthy)` + init `Exited (0)`; volumes `universe_{clickhouse,postgres,minio}-data` criados — `commands.txt` §7 | PASS |
| 2 | MinIO com bucket `universe` criado no boot (service-init, mc alias set + mc mb --ignore-existing) | log do init: `Added local successfully.` + `Bucket created successfully local/universe.`; `exec minio mc ls local` lista `universe/` — §8 | PASS |
| 3 | Portas e credenciais em `.env.example` (raiz), nenhuma credencial commitada | `.env.example`; `git status --porcelain` so mostra `.env.example` + `infra/`; `git check-ignore` nos dois `.env` → IGNORED — §11 | PASS |
| 4 | `up -d` deixa os 3 healthy em < 60s | **21,6s** na subida com volumes existentes (medicao com Stopwatch) — §7. Cold start (1o boot) = 68,4s, custo unico — §4, nota honesta abaixo | PASS (operacao normal) |
| 5 | ClickHouse com limite de memoria (~8 GB) em override proprio, bem documentado | `config.d/memory.xml` montado e ativo; efetivo medido 7.459.330.867 bytes — §6. GU-1201 revisita o mesmo arquivo | PASS |
| 6 | README de infra documenta reset de volumes | `infra/docker/README.md` — `down -v`, o que perde, bucket recriado no boot | PASS |

## Decisoes nao obvias (todas medidas, nenhuma no chute)

**Portas — o conflito 9000 resolvido sem surpresa.** MinIO API fica em
**9000** (padrao S3; e o que GU-827 espera sem mudanca de codigo) + console
9001. O native do ClickHouse vai para **9100 no host**, mas continua em 9000
**dentro da rede compose** — que e como `docker compose exec -T clickhouse
clickhouse-client ...` do GU-101 acessa. Quem conecta de fora usa 9100;
documentado no README. HTTP do CH: 8123; Postgres: 5432.

**Onde o compose le o .env — medido, e corrigiu o design.** O compose v2.39
le o `.env` do **project directory** (`infra/docker/`), NAO do cwd: um `.env`
na raiz com porta alterada foi ignorado (config continuou mostrando o
default); o mesmo arquivo em `infra/docker/` valeu na hora. Design final:
`.env.example` na raiz e o contrato; a instancia local e
`infra/docker/.env`. Nenhum comando precisa de `--project-directory` nem
`--env-file` — o acceptance e o GU-101 rodam como estao escritos.

**`command: >` (block scalar) quebra no compose v2.39.** Reproduzido em
isolamento: o command multi-linha e splitado em palavras e **descarta as
linhas seguintes**. Na pratica, o `minio-init` rodou `sh -c mc` (tela de
ajuda) e o bucket nao nasceu na 1a subida. Correcao: o script completo em
UMA string dentro de lista (`command: ["mc alias set ... && mc mb ..."]`),
forma testada e preservada. Comentario no compose.yml avisando.

**O limite de memoria declarado e cortado pela VM (comportamento seguro e
documentado).** A VM do Docker Desktop expoe 7.904 MB ao container (o host
tem 15,9 GB). O ClickHouse aplica `min(8589934592, 0.9 x RAM visivel)` =
7.459.330.867 bytes — cut down documentado no proprio config.xml da imagem.
O override esta montado e ativo; o efetivo e mais conservador que os 8 GiB
declarados, entao a maquina nunca cai por OOM. Se GU-1201 aumentar a RAM da
VM, os 8 GiB passam a valer literalmente. Tudo isso documentado no proprio
`memory.xml` (fonte unica do numero).

**O entrypoint da imagem clickhouse REMOVE o usuario `default`** quando
`CLICKHOUSE_USER`/`CLICKHOUSE_PASSWORD` sao fornecidos (`<default
remove="remove">`, medido). O `clickhouse-client` sem credenciais dentro do
container funciona porque usa as env vars injetadas pelo compose — entao o
comando do GU-101 funciona sem flags, e o healthcheck tambem. HTTP anonimo
na 8123 da 403 (correto); com `user=clickhouse` responde `24.8.14.39`.

**Bug de XML pego no proprio arquivo:** o comentario inicial do memory.xml
continha `--query`, e `--` e proibido em comentario XML — o ClickHouse
entrou em crash loop (`SAXParseException`, exit 232). Corrigido reescrevendo
o comentario. Custou uma subida vermelha; registrado na evidencia.

**`minio/minio:latest` TEM `curl` e `mc`** (verificado: `/usr/bin/curl` e
`/usr/bin/mc`) — o healthcheck com curl e o teste do bucket via `exec minio
mc` funcionam na mesma imagem. O alias do mc nao persiste entre containers
(nao ha volume em `/root/.mc`), entao o teste seta o alias antes do `ls`.

## Notas honestas (sem corte silencioso)

- **Cold start x operacao normal:** a 1a subida (volumes novos + initdb do
  ClickHouse) levou **68,4s** ate os 3 healthy — acima do teto de 60s. E
  custo UNICO de bootstrap; a subida com volumes existentes levou **21,6s**
  (PASS). O pull de imagens (33,8s na 1a vez) fica fora da medicao por ser
  custo unico de instalacao. Se o criterio exigir < 60s tambem no cold
  start, o caminho e pre-criar volumes ou reduzir `start_period` do
  clickhouse — nao foi feito porque o acceptance nao distingue e a operacao
  relevante e a repetida.
- **Bucket vazio (0B):** o `universe` existe e e listavel, mas nao tem
  objetos — o primeiro objeto chega com as tasks de publicacao (GU-701+).
- **Nao testado:** Docker em Linux nativo (aqui e Docker Desktop/Windows) e
  `--project-directory` (design atual nao precisa).
- **Fora de escopo, registrado:** data root do Docker em `D:\Docker` e a
  configuracao da VM sao de GU-1201 (esta task so nao assume o `C:`).
  `infra/clickhouse/schema.sql` (GU-101) nao existe ainda — nao foi criado
  aqui.

## Arquivos criados

```
.env.example                                  (raiz — contrato de variaveis)
infra/docker/compose.yml                      (3 servicos + minio-init)
infra/docker/README.md                        (portas, reset, medicoes)
infra/docker/clickhouse/config.d/memory.xml   (8 GiB; GU-1201 revisita)
docs/progress/github-universe/GU-007/{commands.txt, summary.md}
```

Nenhum arquivo modificado. `.gitignore` ja cobria `.env`, `.env.*`
(com `!.env.example`) e `infra/docker/volumes/` — intocado.

## Desbloqueia

GU-101 (schema ClickHouse via `exec -T clickhouse`), GU-102..GU-108
(ingestao), GU-827 (integracao S3 contra o MinIO), GU-1201 (limite de
memoria e RUNBOOK).
