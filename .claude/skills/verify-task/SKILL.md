---
name: verify-task
description: Verify a TASK-ID is truly DONE — adversarial check of acceptance criteria with mutation evidence, not snippet-matching. (GitHub Universe — monorepo pnpm/TypeScript)
argument-hint: "<TASK-ID>"
disable-model-invocation: true
---

# /verify-task

## Princípio

**Um teste que passa não prova nada. Um teste que não consegue falhar é ruído.**

A pergunta desta skill NÃO é "o critério parece atendido?" — é "**se eu quebrar isto de
propósito, algo grita?**". Sem mutação, o verify é opinião com formatação de tabela.

## Pré-condição — contexto separado

`/verify-task` **NÃO** roda no mesmo contexto que executou a task. Quem escreveu o código
carrega o mesmo mal-entendido que o produziu e vai olhar o próprio trabalho com a
calculadora quebrada.

- Rodar em sessão nova, ou delegar a um agent (`test-engineer`/`security-reviewer`).
- Se o contexto atual executou a task, **declarar isso no topo do verify.md** e tratar todo
  veredito como suspeito por padrão.
- Registrar a precedência: se `/task-review` rodou antes, dizer isso e o que ele achou.

## Regras

- Verificação é adversarial. "Looks good" não é evidência. Snippet no arquivo não é evidência.
- Nenhuma mudança de código além de `docs/progress/` e `work/tasks.yaml`.
- Não corrigir o que se acha. Achado vira registro + prazo; a correção é de outra passada.
- Escrever o que a verificação **não** consegue atestar. Toda vez.

---

## Passos

### 1) Contexto
Ler a task `$0` em `work/tasks.yaml`, resolver `<slug>` de `meta.slug`, ler os `riskNotes`
(eles carregam as armadilhas medidas nas tasks anteriores — em especial as de verify).

### 2) Re-rodar os comandos de verify — do zero

```bash
pnpm -r typecheck
pnpm -r test --no-cache
pnpm lint
```

Registrar a **contagem de testes por pacote** e comparar com a task anterior. Queda
silenciosa de contagem = teste desativado ou arquivo renomeado para fora do glob.

**ARMADILHA CONHECIDA — `vitest` é cego a tipos.** Ele transpila com esbuild e **não roda o
type-checker**. Uma suíte 100% verde convive com `tsc --noEmit` quebrado indefinidamente.
`pnpm -r typecheck` separado é obrigatório; ausência dele em `task.verify` já é um achado.

**ARMADILHA CONHECIDA — escopo de `--filter`.** `pnpm --filter <pkg> test` roda só um pacote
e dá verde enquanto o contrato quebrou para quem depende dele. Verify sempre com `pnpm -r`.

**ARMADILHA CONHECIDA — cache do vitest.** Sem `--no-cache`, resultado pode vir de execução
anterior a uma mutação. Toda rodada de mutação usa `--no-cache`.

### 3) Os comandos de verify são vácuos?

Antes de confiar em qualquer `grep` da lista `verify:`, medir se ele casa **fora de
comentário**:

```bash
grep -vE '^[[:space:]]*(\*|//|/\*)' <arquivo> | grep -cE '<padrão>'
```

Um grep que só casa com o comentário que *explica a proibição* passa vacuamente. Produzir a
tabela: padrão | ocorrências totais | fora de comentário | vácuo?

Vale também para comandos `pnpm`: um `pnpm --filter X test` cujo pacote não tem nenhum teste
para o critério passa vacuamente. Medir: o comando executou **quantos** testes relevantes?

Comando vácuo ⇒ o critério que ele cobre está **sem verificação**, trate como não-verificado.

### 4) Mutação — obrigatório para todo critério marcado P0

Para cada critério P0 (e para os demais, quando barato):

1. Aplicar a mutação mínima que viola o critério (uma linha).
2. Rodar `pnpm -r test --no-cache` **e** `pnpm -r typecheck`.
3. Registrar: qual teste morreu, com que mensagem — ou **SOBREVIVEU**.
4. Restaurar e provar com `git diff --quiet`.

Tabela obrigatória: mutação | critério | MORTA (teste:linha) | SOBREVIVE.

**Mutação sobrevivente ⇒ o critério NÃO é PASS.** É `PASS-COM-LACUNA` (ver taxonomia), com o
teste que a fecharia escrito no verify.md e um prazo.

#### Mutações que este projeto exige

| Área da task | Mutação mínima | O que deve morrer |
|---|---|---|
| `tile-codec` | inverter um `littleEndian` de `true` para `false` | **teste de bytes literais.** Round-trip sozinho SOBREVIVE — encode e decode erram simetricamente e o teste passa (risco R-05) |
| `tile-codec` | trocar um offset de campo por ±1 byte | assertion de `byteLength` e de valor por campo |
| `classification` | mudar um limiar (ex.: 500 → 501) | teste de fronteira de `GU-003` |
| classificação em massa | reimplementar limiar em SQL divergindo do pacote | teste de amostragem de `GU-401` |
| sync ClickHouse→Postgres | alterar 1 linha em um dos lados | reconciliação de `GU-305` (limiar 0,1%) |
| octree | reduzir `tile_capacity` sem rebuild | teste de "nenhum tile excede capacidade" |
| opt-out | remover login da lista de exclusão | teste de `GU-404` — precisa falhar em **Postgres E nos tiles** |
| corte top-N | aumentar N silenciosamente | teste que compara total vs incluído no manifest |

### 5) Critérios de aceite → evidência
Um por linha, com veredito e evidência concreta: `arquivo:linha` + o que a mutação provou.
Snippet sozinho só basta para critério puramente declarativo (naming, comentário, doc).

### 6) Conformidade com ADR

Se a task toca área sensível — **layout binário de tile ou manifest, limiares de
classificação, atribuição de galáxia, fonte de dados, opt-out/privacidade, publicação e
versionamento, consumo de free tier** — evidência de ADR é **obrigatória**:

- existe ADR relevante em `docs/adrs/`? Se não ⇒ **FAIL** com instrução acionável.
- se existe, linkar E dizer, por ADR, se a implementação o honra (não basta o ADR existir).
- conferir `docs/adrs/INDEX.md`: o SDD foi **substituído** em várias seções. Implementação
  que segue o SDD onde um ADR o substituiu é **FAIL**, mesmo que os testes passem.

Rodar a sanidade do backlog no lugar do antigo `governance-check.sh`:

```bash
python -c "
import yaml
d=yaml.safe_load(open('work/tasks.yaml',encoding='utf-8'))
t=d['tasks']; ids={x['id'] for x in t}
bad=[x['id']+' -> '+dep for x in t for dep in (x.get('dependsOn') or []) if dep not in ids]
print('deps invalidas:', bad or 'nenhuma')
print('tasks:', len(t))
"
```

### 7) Escopo
`git diff HEAD` dos arquivos que a task **não** deveria tocar = vazio. Task que mexeu em
código de outra task fechada é achado, mesmo que tudo esteja verde.

Atenção especial a `packages/schema`: é contrato de três pacotes. Mudança ali por uma task
que não é de schema é achado por padrão.

### 8) Orçamento — verificação específica deste projeto

Se a task toca render, carga de tiles ou publicação, medir e registrar:

- **fps** ainda dentro do orçamento de `GU-808` (≥50 médio, ≥30 p1 a 1080p)
- **requisições ao R2 por sessão** — aumento aqui consome free tier (10M Class B/mês)
- **tiles servidos pelo Pages em vez do R2** ⇒ **FAIL imediato**: é o erro que transforma
  custo zero em conta paga (`ADR-20260728-hospedagem`)

Regressão de orçamento é FAIL, não observação.

---

## Taxonomia de veredito

Três valores. Não colapsar em dois — a pressão sempre empurra para PASS.

| Veredito | Quando | `task.status` | Obrigação |
|---|---|---|---|
| **PASS** | todo critério com evidência; toda mutação P0 morta | permanece `DONE` | — |
| **PASS-COM-LACUNA** | código correto e literal, mas mutação sobrevive / cobertura ausente / intenção do critério frustrada mesmo com a letra cumprida | permanece `DONE` | follow-up **com prazo** + o teste que fecha, escrito |
| **FAIL** | critério não atendido, ADR violado, comando de verify falha, escopo estourado, orçamento regredido | volta para `TODO` | motivo + correção exigida em `work/progress.md` |

**Divergência deliberada do literal do critério** (a implementação faz diferente do que o
critério pede) só é PASS se: (a) for **estritamente mais restritiva** que o critério, e
(b) resolver contradição com ADR/CLAUDE.md **citando a fonte**. Caso contrário é FAIL —
a task muda ou o critério muda, mas alguém decide.

---

## Follow-ups — formato obrigatório

Uma linha por item, greppável, no fim do verify.md. O prazo é um ID de task, não uma
intenção:

```
- [ ] FOLLOWUP prazo=GU-602 sev=ALTO — teste de bytes literais no codec (mutação de endianness sobrevive)
- [ ] FOLLOWUP prazo=GU-808 sev=MEDIO — medir fps com nebulosas ativas
- [ ] FOLLOWUP prazo=oportuno sev=BAIXO — extrair constante duplicada
```

`sev` ∈ ALTO | MEDIO | BAIXO. `prazo` ∈ `<TASK-ID>` | `oportuno`.

**Regra de cobrança:** ao verificar a task `X`, procurar follow-ups em aberto com `prazo=X`
nos verify.md anteriores do slug:

```bash
grep -rn "FOLLOWUP prazo=$0" docs/progress/<slug>/*/verify.md | grep -F '- [ ]'
```

Item `sev=ALTO` vencido e não fechado ⇒ **FAIL da task X**. Sem isso o prazo é decoração.
Ao fechar, marcar `- [x]` no verify.md de origem.

---

## Saída

Escrever `docs/progress/<slug>/$0/verify.md` com, nesta ordem:

1. Veredito + contagem (`PASS 9/9`) + precedência de contexto
2. Comandos re-executados e resultados (incluindo `typecheck` separado do `test`)
3. Tabela de vacuidade dos comandos de verify
4. Tabela de mutação
5. Critérios → evidência
6. Conformidade com ADR + sanidade do backlog
7. Orçamento (fps / requisições ao R2), quando aplicável
8. Follow-ups no formato acima (incluindo os herdados que esta task fechou)
9. **O que esta verificação NÃO atesta** — seção obrigatória, nunca vazia

Se FAIL: `task.status = TODO` + nota curta em `work/progress.md`.

---

## Journal (fase final, PASS ou FAIL)

Contabilidade, não verificação — instruções em [`references/journal.md`](references/journal.md).
Executar **depois** do veredito estar escrito; falha de sync **nunca** altera o veredito.
