# ADR-20260728: Estrategia de Atribuicao de Linguagem (Galaxia) em Escala Total

**Status**: ACCEPTED
**Date**: 2026-07-28
**Deciders**: Danilo (owner)
**Depende de**: ADR-20260728-gharchive-clickhouse

## Contexto

O SDD (Secao 6) define o algoritmo de galaxia do dev assim:

> 1. Coletar todos os repos publicos do dev
> 2. Para cada repo, calcular % de commits por linguagem (GitHub API)
> 3. SE linguagem_A > 60% -> galaxia A; SENAO SE nenhuma > 40% -> linguagem do repo mais popular; SENAO -> zona mista

O passo 2 tem um problema fatal na nova arquitetura: **o GH Archive nao carrega linguagem**. Um `PushEvent` traz `repo.name` e `payload.distinct_size`, e nada sobre em que linguagem o repo e escrito. Linguagem so existe em `GET /repos/{owner}/{repo}` da API REST.

Escala do problema: o GitHub tem >200M repos publicos. Resolver linguagem de todos a 15.000 req/h levaria **~1,5 anos**.

Sem linguagem nao ha galaxia. Sem galaxia nao ha universo — e a espinha visual inteira do SDD (Secoes 2, 5, 6, 7).

## Decisao

**Resolucao por cobertura ponderada de eventos, nao por completude.**

A distribuicao de eventos no GitHub e fortemente concentrada: uma minoria de repos concentra a maioria absoluta dos eventos. Nao precisamos da linguagem de 200M repos — precisamos da linguagem dos repos que **respondem pelos commits que estamos contando**.

### Algoritmo

**Fase 1 — ranquear repos por peso de evento (ClickHouse)**

```sql
SELECT repo_name, sum(distinct_size) AS commits, count() AS pushes
FROM events_raw
WHERE event_type = 'PushEvent' AND created_at >= now() - INTERVAL 24 MONTH
GROUP BY repo_name
ORDER BY commits DESC
```

**Fase 2 — resolver linguagem top-down, com orcamento**

Worker consome esse ranking em ordem decrescente chamando `GET /repos/{owner}/{repo}`, gravando em `repo_languages` (Postgres) — cache **permanente**, ja que linguagem primaria raramente muda (o proprio SDD, Secao 11, classifica como "semanal, raramente muda").

Orcamento: 15.000 req/h continuo = **~10,8M repos/mes**. Em 2 meses de operacao continua, ~21M repos resolvidos — cobrindo a esmagadora maioria dos commits, ainda que uma fracao minima dos repos.

**A cobertura real e medida, nao assumida.** A metrica `language_coverage_pct` (task L2-05) reporta:

```
commits em repos com linguagem resolvida / commits totais
```

**Gate de release: o universo so vai a producao com `language_coverage_pct >= 85%`.** Se ficar abaixo, a decisao e adiar o lancamento ou aumentar o orcamento de requests — nao lancar com galaxias erradas.

**Fase 3 — atribuir galaxia ao dev (SDD Secao 6, sobre dados resolvidos)**

Regra do SDD preservada, aplicada apenas sobre commits em repos **com linguagem conhecida**:

```
commits_por_linguagem = SUM(distinct_size) por language, so repos resolvidos

SE nenhum repo do dev tem linguagem resolvida:
   -> galaxia "unknown" (ver abaixo)
SENAO SE linguagem_A > 60% dos commits resolvidos:
   -> galaxia A
SENAO SE nenhuma linguagem > 40%:
   -> linguagem do repo com mais stars (mv_repo_stars)
SENAO:
   -> zona mista (SDD Secao 6)
```

### Galaxia `unknown`

Devs cuja atividade inteira caiu em repos nao resolvidos vao para uma galaxia propria, cinza (`#52525b`), posicionada na periferia do universo.

Isso e **honesto e nao decorativo**: e visivel na UI como "linguagem nao resolvida", com contagem no HUD. Nao inventamos linguagem por heuristica de nome de repo — isso produziria galaxias falsas, e uma estrela na galaxia errada e pior que uma estrela numa galaxia "nao sei".

Conforme o worker avanca, devs migram de `unknown` para sua galaxia real — o SDD ja preve a animacao de migracao interestelar (Secao 15).

### Zona mista

Preservada como no SDD Secao 6: regiao entre galaxias, halo cromatico com gradiente das linguagens do dev.

## Alternativas Consideradas

### A. Resolver linguagem de todos os repos (rejeitada)
- ~1,5 ano de coleta continua. Inviavel.

### B. Inferir linguagem por heuristica de nome/topico de repo (rejeitada)
- `awesome-python` nao e Python; `rust-analyzer` e Rust mas `vscode-rust` e TypeScript
- Produz erro silencioso e sistematico — estrela na galaxia errada sem sinal de que esta errada
- Degrada a metrica central do produto sem deixar rastro

### C. BigQuery `bigquery-public-data.github_repos.languages` (rejeitada como fonte primaria)
- Cobre so ~3M repos com licenca detectada, snapshot antigo
- **Aceito como seed opcional** para pre-popular `repo_languages` e reduzir o backlog do worker (task L2-06, opcional)

### D. Linguagem por extensao de arquivo nos commits (rejeitada)
- GH Archive nao carrega paths de arquivo em `PushEvent`
- Exigiria clonar repos — ordens de grandeza pior que a API

### E. Cobertura ponderada por eventos + galaxia `unknown` (aceita)
- Gasta o orcamento de API onde ele compra mais commits por request
- Cobertura e medida e vira gate de release, nao suposicao
- Falha visivel (galaxia cinza) em vez de falha silenciosa (galaxia errada)

## Consequencias

### Positivas
- Galaxia correta para a maioria dos commits com ~1/10 do orcamento de uma resolucao completa
- `language_coverage_pct` como gate de release torna a qualidade do dado auditavel
- Cache permanente: o custo e pago uma vez por repo, nao por snapshot

### Negativas
- **Devs de nicho sao os mais penalizados.** Quem so trabalha em repos pequenos e pouco movimentados fica em `unknown` por mais tempo — exatamente a cauda longa. Precisa estar dito na UI.
- O universo **muda de forma** nos primeiros meses conforme repos sao resolvidos e devs migram de galaxia. Isso e correto, mas pode ser lido como instabilidade — o indicador de cobertura no HUD (task L10-08) existe para explicar.
- Worker de resolucao precisa rodar **continuamente**, nao so no pipeline diario. E um servico, com sua propria observabilidade.
- Repos deletados/privatizados retornam 404 — precisam ser marcados como `resolved_at` com `language = null` para nao voltarem eternamente para a fila

### Neutras
- A paleta de cores do SDD (Secao 2) ganha uma entrada: `unknown` = `#52525b`, distinta de "Outras" = `#a1a1aa` (que significa "linguagem conhecida, sem galaxia propria")
