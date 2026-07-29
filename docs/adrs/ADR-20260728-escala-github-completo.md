# ADR-20260728: Escala Alvo e Github Completo (sem fase MVP de 10k devs)

**Status**: ACCEPTED
**Date**: 2026-07-28
**Deciders**: Danilo (owner)

## Contexto

O SDD original (`github_universe_sdd.md`, Secao 1) define um MVP de **10.000 devs** coletados via GitHub GraphQL API v4, com escala completa (20-30M devs) prevista apenas para a fase M8-M12 (Secao 17).

O owner decidiu ir **direto para todos os devs do GitHub**, eliminando a fase de 10k.

Essa decisao nao e um ajuste de parametro. Ela invalida a fonte de dados, o formato do snapshot e a estrategia de render definidos no SDD.

### Por que a GitHub API deixa de ser viavel

A coleta por API assume 1+ request por dev. Com GitHub App a 15.000 req/hora:

| Devs | Requests (minimo, so `contributionsCollection`) | Tempo por snapshot |
|------|--------------------------------------------------|--------------------|
| 10.000 | 10.000 | ~40 min |
| 1.000.000 | 1.000.000 | ~2,8 dias |
| 30.000.000 | 30.000.000 | **~83 dias** |

Um snapshot diario (SDD Secao 11) exigiria terminar a coleta em 24h. A 30M devs isso demanda ~1,25M req/hora — **83x acima do teto do GitHub App**. Nao ha configuracao de infra que resolva: o limite e da contraparte.

Alem disso, nao existe endpoint para *enumerar* todos os usuarios com metricas. `GET /users` pagina por ID sequencial sem dados de atividade, exigindo um segundo request por usuario.

## Decisao

**Escala alvo: todo o GitHub publico ativo.** A definicao operacional de "ativo" e: conta com >= 1 evento publico no GH Archive nos ultimos 24 meses. Contas sem eventos no periodo nao entram no universo (nao viram nem buraco negro) — ver ADR-20260728-atribuicao-de-linguagem para o tratamento de contas dormentes.

Consequencia direta, formalizada nos ADRs irmaos:

1. **Fonte de dados** muda de GitHub API para GH Archive (event stream) — `ADR-20260728-gharchive-clickhouse`
2. **Formato de saida** muda de snapshot JSON unico para octree de tiles binarios — `ADR-20260728-tiles-binarios-octree`
3. **GitHub API** e rebaixada a canal de *enriquecimento* e *real-time*, nunca de coleta em massa

### Estrategia de execucao: escala real desde o dia 1, com janela de dados parametrizada

O pipeline e construido para a escala total desde a primeira task. O que varia entre desenvolvimento e producao e **apenas a janela temporal de ingestao**, via config:

| Ambiente | Janela GH Archive | Volume aprox. | Uso |
|----------|-------------------|---------------|-----|
| `dev` | 24 horas | ~2 GB / ~5M eventos | Loop de desenvolvimento e testes |
| `staging` | 30 dias | ~60 GB / ~150M eventos | Validacao de agregacoes e tiling |
| `prod` | 2011-02-12 -> hoje | ~1,2 TB comprimido / ~9B eventos | Universo completo |

Isso **nao e uma fase de MVP reduzido**. E paridade dev/prod do mesmo pipeline: o mesmo codigo, o mesmo schema, as mesmas queries. Nenhuma task assume cardinalidade pequena; nenhum caminho de codigo existe so em dev.

## Alternativas Consideradas

### A. Manter MVP de 10k via GitHub API, migrar depois (rejeitada)
- Rejeitada por decisao explicita do owner
- Custo tecnico real: o pipeline de API e 100% descartavel. Coleta por dev, snapshot JSON monolitico e render por instanced mesh nao sobrevivem a 30M. Seria construir duas vezes.

### B. GitHub API com pool de contas de servico (rejeitada)
- Precisaria de ~85 GitHub Apps rodando em paralelo para fechar 24h
- Viola o ToS do GitHub (evasao de rate limit por multiplicacao de identidades)
- Risco de ban permanente da organizacao — matando o projeto

### C. Clone/scrape de perfis via HTML (rejeitada)
- Viola ToS explicitamente
- Frágil a mudancas de layout
- Nao escala melhor que a API

### D. GH Archive como fonte primaria (aceita)
- Dataset publico, licenca CC-BY-4.0, uso analitico e o proposito declarado
- Cobertura completa de eventos publicos desde 2011-02-12
- Custo de coleta desacoplado do numero de devs: e funcao do volume de eventos, nao de contas
- Um unico download de ~1,2 TB substitui 30M requests

## Consequencias

### Positivas
- Coleta deixa de escalar com numero de devs — 30M devs custa o mesmo que 30M eventos processados
- Historico real desde 2011 permite as lentes "Ascensao" e "Supernova" com dados verdadeiros, nao estimados
- Sem dependencia de rate limit para o caminho critico do pipeline

### Negativas
- **Metricas mudam de definicao.** "Commits totais" passa a ser "commits em pushes publicos desde 2011-02-12", nao o total historico real do dev. Commits antes de 2011, em repos privados, ou em repos que se tornaram privados depois **nao existem** no universo. Isso precisa estar visivel na UI (ver risco R-03 no plano).
- **PushEvent trunca em 20 commits** no array `commits`, mas o campo `size` traz a contagem real do push. Usar `size` para contagem e `commits[]` apenas para amostragem de mensagens.
- Infra deixa de ser trivial: ClickHouse com ~500 GB nao roda em free tier
- Latencia de dados: GH Archive publica com ~1h de atraso. Real-time verdadeiro so via webhook (SDD Secao 15)

### Neutras
- A modelagem visual do SDD (Secoes 2-8, 14) permanece integralmente valida. O que muda e de onde vem o numero, nao o que ele significa visualmente.
- Roadmap da Secao 17 do SDD fica obsoleto — substituido pelas camadas L0-L12 do plano.
