# Journal — fase final do /verify-task

Contabilidade pessoal. **Não faz parte da verificação**: roda depois do veredito estar
escrito em `docs/progress/<slug>/<TASK-ID>/verify.md`, e uma falha aqui nunca altera o
veredito nem o `task.status`.

- Vault: `C:/Users/Danilo/Documents/Projetos/insightflow-brain/`
- Se o vault não existir, **pular esta fase inteira sem erro**.
- Journal inexistente ⇒ criar a partir de `templates/daily-journal.md`.

## Em qualquer veredito — journal diário

`01-journal/{YYYY}/{MM}/{YYYY-MM-DD}.md`, append:

```markdown
- /verify-task <TASK-ID> <VEREDITO> — GitHub Universe
  - {1 linha: o que a mutação provou, ou o que falhou}
```

`<VEREDITO>` ∈ `PASS` | `PASS-COM-LACUNA` | `FAIL`.

Em `FAIL`, acrescentar:

```markdown
  - Criterio(s) que falharam: {lista}
  - Acao: re-executar /execute-task <TASK-ID>
```

Em `PASS-COM-LACUNA`, acrescentar a linha do follow-up e seu prazo.

## Sem feature tracker

A skill original atualizava `03-features/active/{BIZ-XX-slug}.md` e movia para `completed/`
ao fim da feature. Isso é taxonomia do **InsightFlow** — outro produto, outro ciclo de vida.

O GitHub Universe rastreia progresso em `work/progress.md` e `work/tasks.yaml`, dentro do
próprio repositório. Não duplicar esse estado no vault: duas fontes de verdade divergem, e a
que ninguém lê fica errada em silêncio.

## Fechamento de camada

Quando **todas** as tasks de uma camada (L0…L12) estiverem `DONE` e verificadas, atualizar a
tabela de status em `work/progress.md` e registrar no journal:

```markdown
- Camada <LN> COMPLETA — {N} tasks, {M} mutações mortas
```

**Guarda:** não declarar camada completa com follow-up `sev=ALTO` em aberto:

```bash
grep -rn 'FOLLOWUP' docs/progress/github-universe/*/verify.md | grep -F '- [ ]' | grep 'sev=ALTO'
```
