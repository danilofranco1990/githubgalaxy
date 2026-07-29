---
name: execute-task
description: Execute exactly one TASK-ID from work/tasks.yaml using the assigned agent. Mark status and write evidence. (GitHub Universe — monorepo pnpm/TypeScript)
argument-hint: "<TASK-ID>"
disable-model-invocation: true
---

# /execute-task

Regras (não negociáveis):
- Executar exatamente UM TASK-ID: `$0`
- Se as dependências não estiverem `DONE`, PARAR.
- Se os critérios de aceite estiverem ausentes ou ambíguos, PARAR e pedir esclarecimento.
- Preflight precisa passar: marcador do monorepo + árvore git limpa.
- Escrever evidência em `docs/progress/<slug>/<TASK-ID>/`.
- **Sem refatoração oportunista.** O escopo é a task, não o que se encontra pelo caminho.

## Passos

### 0) Preflight

- Confirmar marcador do repo: **`pnpm-workspace.yaml` na raiz**. Se não existir, PARAR.
  (Exceção: `GU-001` é a task que cria o monorepo — nela, o marcador ainda não existe.)
- Confirmar que `work/tasks.yaml` existe. Se não, PARAR.
- Confirmar árvore limpa: `git status --porcelain` vazio. Se não, PARAR.
- **Sanidade do backlog** — substitui o antigo `governance-check.sh`:

```bash
python -c "
import yaml,sys
d=yaml.safe_load(open('work/tasks.yaml',encoding='utf-8'))
t=d['tasks']; ids={x['id'] for x in t}
assert len(ids)==len(t), 'IDs duplicados'
bad=[x['id']+' -> '+dep for x in t for dep in (x.get('dependsOn') or []) if dep not in ids]
assert not bad, 'dependsOn invalido: '+str(bad)
miss=[x['id']+':'+f for x in t for f in ('agent','acceptance','verify','status','title') if not x.get(f)]
assert not miss, 'campos faltando: '+str(miss)
print('backlog OK -', len(t), 'tasks')
"
```

Falhou ⇒ PARAR e reportar. O backlog é o contrato; se ele está quebrado, nada mais importa.

### 1) Contexto
Ler `work/tasks.yaml` e localizar a task `$0`. Ler os `riskNotes` dela **e** os das tasks
de que ela depende — eles carregam as armadilhas já medidas.

### 2) Slug
Resolver `<slug>` de `meta.slug` (aqui: `github-universe`). Se ausente, PARAR.

### 3) Guardas
- Confirmar `task.status != DONE`.
- Confirmar que toda `dependsOn` está `DONE`.
- Se `task.status == DEFERRED`, **PARAR**: task deferida por decisão arquitetural não se
  executa sem antes reabrir o ADR que a deferiu (ver `riskNotes` da própria task).

### 4) Ler os ADRs que governam a área
Antes de escrever código, ler `docs/adrs/INDEX.md` e abrir os ADRs relevantes à task.
O SDD (`github_universe_sdd.md`) **foi substituído** em várias seções — implementar pelo SDD
sem checar o índice produz código que contradiz decisão tomada.

### 5) Executar
Rodar o agent de `task.agent` para implementar. Agents deste projeto:

| agent | domínio |
|---|---|
| `data-engineer` | pipeline, ClickHouse, Postgres, ETL, workers, publicação de artefatos |
| `graphics-engineer` | Three.js, R3F, GLSL, WebGL2, octree, LOD, câmera |
| `frontend-engineer` | Next.js, React, Zustand, HUD, UX |
| `release-devops` | build local, Docker, CI, Cloudflare, publicação |
| `test-engineer` | testes e evidência |
| `security-reviewer` | privacidade, opt-out, ToS |

Se o agent não existir em `.claude/agents/`, usar `claude` e registrar isso na evidência.

### 6) Verificar
Rodar os comandos de `task.verify`. Padrões quando a task não especifica:

```bash
pnpm -r typecheck      # tsc --noEmit em todos os pacotes
pnpm -r test           # vitest
pnpm lint
```

**`pnpm -r`, não `--filter`.** Rodar só o pacote alterado esconde quebra de contrato nos
pacotes que dependem dele — que é exatamente o tipo de erro que o monorepo existe para pegar.

### 7) Evidência
Criar `docs/progress/<slug>/$0/`:

- `summary.md` — o quê / por quê / não-objetivos + mapeamento **critério → evidência**
- `commands.txt` — comandos exatos + resultados resumidos
- `outputs/` — logs, se houver

### 8) Atualizar `work/tasks.yaml`
- `task.status = DONE`
- `task.evidencePath = docs/progress/<slug>/$0`
- `task.completedAt = <ISO-8601>`

### 9) Registrar
Acrescentar entrada concisa em `work/progress.md` e atualizar a contagem da camada na
tabela de status.

**Saída:** apenas a implementação + evidência + atualização de status.

---

## Armadilhas deste projeto

Ler antes de declarar qualquer coisa pronta:

- **`vitest` não checa tipos.** Ele transpila com esbuild e ignora erros de tipo. Suíte 100%
  verde com `tsc --noEmit` quebrado é rotina. `pnpm -r typecheck` é obrigatório, não opcional.
- **`packages/schema` é contrato compartilhado.** Mudança nele afeta pipeline e universe ao
  mesmo tempo. Alterar layout binário exige bump de `TILE_SCHEMA_VERSION`.
- **Nunca reimplementar limiares de classificação** em SQL ou no shader. Eles moram em
  `packages/schema/src/classification.ts` e em lugar nenhum mais (`GU-401`).
- **Não criar `apps/api`.** Não existe servidor neste projeto (`ADR-20260728-hospedagem`).
- **Corte silencioso é proibido.** Se a implementação limita (top-N, amostragem, sem retry),
  isso vai para o log e para a evidência. Truncar em silêncio parece cobertura completa.
- **Free tier tem teto.** Mudança que multiplique requisições ao R2, ou que faça tile passar
  pelo Pages em vez do R2, transforma um projeto gratuito em conta paga. Isso é regressão.

## Journal (fase final, opcional)

Se o vault `C:/Users/Danilo/Documents/Projetos/insightflow-brain/` existir, acrescentar ao
journal diário `01-journal/{YYYY}/{MM}/{YYYY-MM-DD}.md`:

```markdown
- /execute-task $0 DONE — GitHub Universe
  - {1 linha do que foi implementado}
  - Decisões: {as não óbvias}
  - Arquivos: {principais, máx. 3}
```

**Sem feature tracker.** `03-features/` é taxonomia do InsightFlow; este é outro produto e
não se encaixa lá. Falha de sync nunca altera o status da task.
