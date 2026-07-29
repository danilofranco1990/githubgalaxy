# ADR-20260728: Hospedagem Sem Servidor — Build Local, Entrega Estatica

**Status**: ACCEPTED
**Date**: 2026-07-28
**Deciders**: Danilo (owner)
**Resolve**: SDD Secao 18.2 (hospedagem do backend)
**Emenda**: ADR-20260728-divisao-de-armazenamento (Postgres e Redis saem do runtime)

## Contexto

O ADR-divisao-de-armazenamento definiu quatro stores (ClickHouse, Postgres, Redis, S3) partindo do pressuposto de que existiria um servidor de aplicacao. Duas restricoes do owner mudaram isso:

1. **O VPS existente e exclusivo do InsightFlow.** O GitHub Universe nao pode usa-lo.
2. **Custo recorrente alvo: zero.**

O VPS foi inspecionado e a decisao se confirma por merito tecnico, nao so por politica: 2 vCPU, 7,8 GB de RAM **sem swap**, 100 GB de disco, rodando cinco containers de producao do InsightFlow. Um ClickHouse ingerindo 9B eventos ali dispararia o OOM killer, cuja vitima provavel seria o backend Java (674 MB de RSS) — derrubando produto alheio para alimentar este.

### O insight que torna tudo gratuito

O universo publicado e **um artefato estatico**. Depois que os tiles estao no CDN, nada precisa computar em resposta a um visitante. O pipeline nao e um servico: e um build.

Isso separa as duas metades do sistema:

| | Onde vive | Custo |
|---|---|---|
| **Build** (ingestao, agregacao, espacializacao, tiling) | Maquina local do owner | zero |
| **Entrega** (tiles, site, busca) | Cloudflare R2 + Pages | zero |

## Decisao

### Build: maquina local

| | Local | VPS (comparacao) |
|---|---|---|
| CPU | **Ryzen 7 3700X — 8c/16t** | 2 vCPU |
| RAM | **15,9 GB** | 7,8 GB (5 livres, sem swap) |
| Disco livre | **555 GB (D:)** | 89 GB |
| Rede | **600 Mb** | — |

Estimativa medida para a passada historica completa: **~5-6h de download + ~8-12h de parse ≈ um dia**.

Docker roda com data root em `D:\Docker`. O `C:` tem apenas 7,3 GB livres — o `docker_data.vhdx` (29,85 GB) e o `ext4.vhdx` da distro Ubuntu (37,77 GB) ja ocupam quase 68 GB dele. Manter o ClickHouse no `C:` enche o disco de sistema na primeira hora de ingestao.

### Entrega: Cloudflare, tudo estatico

| Recurso | Free tier verificado (2026-07-28) | Consumo do projeto |
|---------|-----------------------------------|--------------------|
| **R2** — storage | 10 GB/mes | 1,3 GB por versao do universo; ~7 versoes retidas |
| **R2** — egress | **sempre gratis** | ~20-60 MB por sessao |
| **R2** — Class B (leitura) | 10M/mes | ~200 tiles/sessao -> ~50.000 sessoes/mes |
| **Pages** | plano Free | bundle do site, poucos MB |

Egress gratuito no R2 e a peca que sustenta o projeto. Na AWS, um pico de 100 mil sessoes custaria ~US$ 340 num unico mes; no R2, custa zero. Para um projeto que ou nao recebe visita nenhuma ou aparece na front page do Hacker News, isso elimina o risco de cauda inteiro.

### Busca: indice estatico particionado por prefixo — sem Workers, sem D1

Esta era a peca em aberto. Foram avaliadas tres opcoes contra os limites reais.

**Cloudflare D1 (rejeitada).** Teto de **500 MB por banco** no free tier. O indice de ~30M devs (login, id, posicao, galaxia) da ~1,5 GB. Nao cabe. O free permite 10 bancos, e daria para fatiar o indice em 10 shards de ~150 MB — funciona, mas exige logica de roteamento, 10 bancos para popular e manter sincronizados a cada build, e um Worker no caminho de toda busca.

**Cloudflare Workers como camada de busca (rejeitada).** Free tier: **100.000 requisicoes/dia** e 10 ms de CPU por invocacao. Os 100k/dia sao justamente o limite que apertaria num lancamento viral — o unico momento em que a busca importa de verdade. Trocar um teto confortavel (10M/mes no R2) por um apertado (100k/dia) para ganhar nada e mau negocio.

**Indice estatico no R2 (aceita).** O indice de logins e particionado pelos **dois primeiros caracteres**:

```
/search/{v}/ab.bin   ~23.000 logins   ~700 KB cru / ~250 KB brotli
/search/{v}/ac.bin
...                  ~1.300 shards (alfanumericos, esparsos)
```

O cliente busca **um** shard quando o usuario digita o segundo caractere, e filtra localmente — inclusive com correspondencia difusa (fuzzy) sobre 23k entradas, que e instantaneo em memoria. Sem round-trip por tecla, sem servidor, sem banco.

Cada busca custa **uma** Class B op no R2, dentro dos 10M/mes. Nenhum Worker e necessario.

Consequencia: **a arquitetura fica sem nenhum componente de runtime.** R2 e Pages servem arquivos; ninguem computa nada em resposta a visitante.

### O que sai do desenho anterior

| Componente | Antes | Agora |
|-----------|-------|-------|
| `apps/api` (Fastify) | servico em producao | **eliminado** |
| Postgres | camada de serving | **so build local**; detalhe do dev vira shard JSON estatico no R2 |
| Redis | cache e rate limit | **eliminado** — nao ha API para limitar |
| ClickHouse | servidor | **ferramenta de build local**, nunca publicada |
| Busca | `SELECT` em Postgres | indice estatico particionado |

Detalhe do dev (`/devs/{devId % 4096}.json`, ~7.300 devs por shard) e carregado sob demanda quando o usuario seleciona uma estrela.

## Alternativas Consideradas

### A. VPS existente (rejeitada)
- Custo marginal zero, ja esta pago
- 2 vCPU e 5 GB livres sem swap: o pipeline derrubaria o InsightFlow por OOM
- Acopla dois produtos sem relacao; falha em um afeta o outro

### B. Servidor dedicado Hetzner (~EUR 55-75/mes) (rejeitada)
- Era a recomendacao inicial, correta enquanto se supunha guardar 9B eventos brutos
- A agregacao por streaming derrubou a necessidade de ~500 GB para ~25 GB
- Custo recorrente sem receita associada (SDD Secao 18.8 segue aberta)

### C. Vercel para o site (rejeitada, sem prejuizo)
- Hobby oferece 100 GB de Fast Data Transfer e 1M de invocacoes — suficiente para o site
- Rejeitada por consolidacao: com os tiles no R2, usar Pages mantem um CDN, uma conta, um lugar para depurar
- Hobby tambem proibe uso comercial, o que criaria atrito se a Secao 18.8 evoluir

### D. Build local + entrega estatica na Cloudflare (aceita)
- Custo recorrente zero, sem teto de trafego relevante
- Nenhum componente de runtime para operar, monitorar ou consertar as 3h da manha
- Independente do InsightFlow: uma falha la nao afeta aqui, e vice-versa

## Consequencias

### Positivas
- **Custo recorrente zero**, e estavel sob pico de trafego
- Nada para operar em producao: sem deploy de API, sem migrations, sem backup de banco de serving
- O universo publicado e imutavel e versionado; rollback e trocar um ponteiro
- Isolamento total entre os dois projetos do owner

### Negativas
- **O build depende de uma maquina pessoal.** Se ela quebrar ou for reinstalada, o pipeline precisa ser reconstruido. Mitigacao: todo o estado que importa esta no repositorio; os dados sao rederivaveis do GH Archive.
- **Atualizacao do universo depende do owner ligar a maquina.** Nao ha cron em servidor. O universo tera a idade da ultima execucao, e a UI precisa mostrar isso (ja e criterio de aceite em GU-1006).
- **Busca exige 2 caracteres** antes do primeiro resultado. E comportamento comum, mas e uma restricao real de UX.
- **Sem telemetria de servidor.** Metricas de uso so via analytics de cliente.
- Ingestao incremental horaria (GU-1203) perde o lugar natural de execucao — vira parte da execucao manual do build, nao um cron.

### Neutras
- Se um dia houver receita, migrar a busca para D1/Workers ou o build para um servidor e incremental, nao uma reescrita: os contratos (tiles, manifest, shards) nao mudam.
