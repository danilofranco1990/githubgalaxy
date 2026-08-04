# ADR-20260802: Re-sourcing da contagem de commits para o formato novo do GH Archive

**Status**: ACCEPTED
**Date**: 2026-08-03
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

**Decidido pelo owner em 2026-08-03: CAMINHO CONSERVADOR.** Nao existe campo fiel no
payload novo (`head`/`before` nao contam commits; API por push nao escala ao volume do
backfill — avaliado na causa-raiz do GU-108 e na secao de alternativas abaixo). A metrica
de commits passa a ser oficialmente **"indisponivel"** para eventos PushEvent sem
`payload.distinct_size` (formato novo desde ~2025-11). E proibido inventar fallback
(regras inviolaveis 6 e 7 — corte silencioso e metrica fabricada).

1. **Metrica declarada indisponivel na janela do formato novo.** O parser marca a contagem
   como desconhecida por evento (`pushCommitCountKnown = false`); `push_distinct_size`
   permanece 0 (schema ClickHouse inalterado — nenhum numero inventado). A contagem de
   pushes com e sem contagem fica no checkpoint (`pipeline_runs.pushes_total` /
   `pushes_without_count`, migration 002) e vira cobertura no manifest (GU-109).
2. **Cobertura parcial registrada no manifest.** `meta.commit_coverage` (schema, campo
   obrigatorio) carrega a janela (`window_start`/`window_end`), os totais de pushes com e
   sem contagem e o `status` ('complete' | 'partial' | 'unavailable') — regra 6 executavel:
   corte nunca e silencioso. Nenhum manifest publicado existe ainda, entao tornar o campo
   obrigatorio nao quebra contrato com cliente.
3. **GU-205 permanece como gate de cobertura de linguagem** e NAO se satisfaz com a janela
   nova sem contagem: a atribuicao de galaxia por peso de eventos (ADR-atribuicao) continua
   valida como metodo — falta a metrica da janela recente, e isso e consciencia real do
   gate, nunca "85% maquiado".
4. **Sem re-sourcing via API.** GitHub API por push (`repository_id` + `push_id`) fica
   descartada na escala do backfill (rate limit desproporcional ao volume; ver alternativa
   B abaixo). Se o GH Archive voltar a publicar a contagem, o re-sourcing e apenas
   re-ingestao com o parser novo — o mecanismo de cobertura (GU-109) ja registra a
   transicao de 'unavailable' para 'complete'.
5. **Re-carga da janela impactada (>= 2025-11) com o parser novo** (GU-109): os arquivos
   locais ja retidos (ADR-divisao-de-armazenamento) sao reingeridos sem re-download
   (`scripts/reingest-window.ts`), o zero continua sendo a fonte e a cobertura passa a ser
   medida, nao presumida.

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
- **Cobertura mensuravel**: `pipeline_runs.pushes_total/pushes_without_count` + manifest
  `commit_coverage` permitem dizer com numeros o quanto da metrica esta indisponivel.

### Negativas
- O universo ate o re-sourcing tera as lentes de cor/brilho comprometidas na janela recente
  (~0,5 ano) — impacto visual aceito e documentado.
- GU-109 e bloqueio ao gate de cobertura de linguagem (GU-205) enquanto nao re-sourced;
  nao bloqueia nada de L3-L12.

### Neutras
- **Atribuicao de linguagem** (ADR-atribuicao) continua valida como *metodo*; falta apenas
  a metrica por pesos do periodo novo.

## Links
- Finding/evidence: `docs/progress/github-universe/GU-108/evidence/mudanca-formato-gharchive-2025.md`
- Gate de custo: `docs/progress/github-universe/GU-108/cost-projection.md`
- Execucao (parser, checkpoint, cobertura, re-carga): `docs/progress/github-universe/GU-109/summary.md`
- Backlog: `GU-109`