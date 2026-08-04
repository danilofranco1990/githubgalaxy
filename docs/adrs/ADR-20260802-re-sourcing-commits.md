# ADR-20260802: Re-sourcing da contagem de commits para o formato novo do GH Archive

**Status**: DRAFT (aguarda decisao do owner sobre a fonte)
**Date**: 2026-08-02
**Deciders**: Danilo (owner)

## Contexto

O GH Archive passou a publicar o PushEvent **sem** os campos `payload.size`,
`payload.distinct_size` e `payload.commits[]` a partir de **2025-11-01** (amostras reais
2015-2026 em `docs/progress/github-universe/GU-108/evidence/mudanca-formato-gharchive-2025.md`).
O novo payload carrega apenas `repository_id`, `push_id`, `ref`, `head`, `before`.

O ADR-20260728-escala-github-completo (e o SDD) definem que **"commits totais"** =
"commits em pushes publicos desde 2011-02-12", contados por `payload.distinct_size`
(PushEvent trunca `commits[]` em 20, `payload.size` trunca em 20 também — o campo real e
`distinct_size`). Com a mudanca, todo evento >= 2025-11 entrado no ClickHouse tem
`push_distinct_size = 0`:

- `mv_dev_commits_monthly`: 4.289.351 linhas, `sum(commits)` = **3**
- `mv_dev_language_monthly`: **0 linhas** (atribuicao de galaxia por peso de eventos, ADR-atribuicao)

Isto e **perda de fonte**, nao bug do pipeline (prova em isolamento no GU-108: inserir
`distinct_size=5` dispara as MVs; `0` nao dispara `mv_language`).

## Decisao

1. **Registrar o problema e criar backlog** (`GU-109`) para o re-sourcing da contagem de
   commits no formato novo — nao corrigir com chute (regra 6 e 7: corte silencioso e
   metrica inventada sao proibidos).
2. **Fonte candidata para a contagem no formato novo** — a decidir no GU-109:
   - A) Campos alternativos do proprio payload novo (avaliados no GU-108: `head`/`before`
     nao contam; `push_id` nao carrega contagem) — sem esperanca.
   - B) GH Archive/API de segunda fonte por push (`repository_id` + `push_id`): contagem de
     commits por push via GitHub API de eventos — caro (rate limit) e nao escalonado a
     escala do backfill.
   - C) Re-parse historico com fonte nova: exigiria re-download de todos os arquivos do
     formato novo (novembro/2025+), cujo custo adicional e pequeno frente ao raw ja
     retido no ADR-divisao-de-armazenamento.
   - **Alternativa conservadora recomendada ao owner:** declarar na UI, pelo periodo novo,
  "commits desde 2011-02-12" como derivado do formato antigo — para a janela nova, a
  metrica de commits honesta e **indisponivel**: persistir o zero + bandeira de cobertura
  parcial no manifest (regras 6/7), e tratar GU-205 (gate 85%) como NAO satisfeito ate o
  re-sourcing. Nao inventar metrica e o cenario honesto escalado.
3. **Impacto no backfill (GU-108):** o custo de disco/tempo/projecao NAO muda (volume
   independe do payload); o que muda e a cobertura da metrica. A janela de backfill de
   2011->hoje teria ~95% dos anos com formato antigo (ok) e ~0,5 ano com formato novo —
   decisao de janela fica no owner (ADR-escala / gate GU-108).

## Alternativas consideradas

### A. Inventar fallback (rejeitada)
Chutar que cada PushEvent novo = 1 commit (ou usar `head`/`before` como shim) fabrica
numero. Viola a regra 7 (metrica honesta) e a 6 (sem corte silencioso).

### B. GH-API por push (rejeitada p/ agora)
Custo desproporcional a escala; fica como opcao caso o owner decida exatidao na janela
recente a qualquer preco.

### C. Sem mudanca / aceitar zeros (rejeitada)
Zeros viram "todo dev sem commits" e corrompem brilho/cor das estrelas e a cobertura de
linguagem (gate GU-205) silenciosamente.

## Consequencias

### Positivas
- **Honestidade preservada**: a contagem de commits p/ o periodo novo fica oficialmente
  "indisponivel/parcial", nunca fabricada — coerente com as regras 6/7.
- **Gate de linguagem (GU-205) ganha consciencia real** do que falta (nunca "85% maquiado").
- **Projecao de custo (GU-108) intacta**: disco/tempo nao dependem da contagem.

### Negativas
- O universo ate o re-sourcing tera as lentes de cor/brilho comprometidas na janela recente
  (~0,5 ano) — impacto visual aceito e documentado.
- GU-109 pode ser bloqueio ao gate de cobertura de linguagem (GU-205) enquanto nao
  re-sourced; nao bloqueia nada de L3-L12.

### Neutras
- **Atribuicao de linguagem** (ADR-atribuicao) continua valida como *metodo*; falta apenas
  a metrica por pesos do periodo novo.

## Links
- Finding/evidence: `docs/progress/github-universe/GU-108/evidence/mudanca-formato-gharchive-2025.md`
- Gate de custo: `docs/progress/github-universe/GU-108/cost-projection.md`
- Backlog: `GU-109`