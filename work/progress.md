# GitHub Universe — Progresso

Uma entrada por task concluida. Escrita ao fim de `/execute-task`, depois da evidencia gravada em `docs/progress/github-universe/<TASK-ID>/`.

Formato:

```
## <TASK-ID> — <titulo>
**Data:** YYYY-MM-DD · **Agent:** <agent> · **Evidencia:** docs/progress/github-universe/<TASK-ID>/
- O que foi feito (1-2 linhas)
- Decisoes nao obvias tomadas durante a execucao
- Desvios do plano, se houver, e por que
```

---

## Status por camada

| Camada | Tasks | DONE | Squad |
|--------|-------|------|-------|
| L0 — Fundacao | GU-001 a GU-008 | 1/8 | Todos |
| L1 — Ingestao | GU-101 a GU-108 | 0/8 | Dados |
| L2 — Linguagem | GU-201 a GU-205 | 0/5 | Dados |
| L3 — Agregacao | GU-301 a GU-305 | 0/5 | Dados |
| L4 — Classificacao | GU-401 a GU-406 | 0/6 | Dados |
| L5 — Espacializacao | GU-501 a GU-504 | 0/4 | Dados |
| L6 — Tiles | GU-601 a GU-606 | 0/6 | Dados |
| L7 — Artefatos estaticos | GU-701 a GU-703 | 0/3 | Dados |
| L8 — Motor 3D | GU-801 a GU-810 | 0/10 | Universo |
| L9 — Navegacao | GU-901 a GU-904 | 0/4 | Universo |
| L10 — HUD | GU-1001 a GU-1007 | 0/7 | Interface |
| L11 — Eventos recentes | GU-1101 a GU-1105 | 0/3 (+2 DEFERRED) | Universo |
| L12 — Build e publicacao | GU-1201 a GU-1205 | 0/5 | Infra |
| **Total** | | **1/74** (+2 DEFERRED) | |

## Gates

Tres tasks bloqueiam o resto do projeto e nao podem ser puladas:

| Gate | Task | Bloqueia |
|------|------|----------|
| Tempo e disco do backfill medidos | GU-108 | Passada historica completa (GU-1203) |
| Cobertura de linguagem >= 85% | GU-205 | Build de universo publicado (GU-605) |
| Revisao de privacidade e ToS | GU-1205 | Lancamento publico |

## Tasks deferidas

| Task | Motivo |
|------|--------|
| GU-1101 — receptor de webhooks | Exige servidor HTTP sempre disponivel; eliminado pelo ADR-hospedagem |
| GU-1102 — broadcaster WebSocket | Exige processo de longa duracao (Durable Objects, plano pago) |

Nao promover a `TODO` sem reabrir o `ADR-20260728-hospedagem` — aceitar essas tasks e aceitar custo recorrente.

---

## GU-001 — Scaffold do monorepo pnpm com workspaces e tsconfig compartilhado
**Data:** 2026-07-29 · **Agent:** data-engineer · **Evidencia:** docs/progress/github-universe/GU-001/

- Monorepo pnpm com 5 pacotes vazios mas compilaveis (`schema`, `pipeline`, `universe`,
  `config`, `apps/web`), todos estendendo `packages/config/tsconfig.base.json` e ligados por
  `workspace:*`. Sem `apps/api` (ADR-hospedagem). `pnpm -r typecheck` verde nos 5.
- **Decisao:** `extends` por especificador de pacote (`@gu/config/tsconfig.base.json`,
  resolvido pelo symlink do pnpm) em vez de caminho relativo. Testado com `tsc --showConfig`
  antes de adotar. Caminho relativo acoplaria o `tsconfig` a posicao do pacote na arvore —
  mover um pacote quebraria o extends sem aviso.
- **Decisao:** o criterio "todo pacote estende a base" foi verificado por **teste negativo**,
  nao por leitura do `tsconfig.json`. Placeholder de uma linha compila verde tambem quando o
  `extends` falha em silencio; so um erro esperado (`TS2322` por `noUncheckedIndexedAccess`)
  distingue os dois casos.
- **Nao criado de proposito:** script `lint` na raiz. Um `lint` que so faz `echo` marca verde
  sem verificar nada — entra em GU-008, quando o ESLint existir. `pnpm -r test` e
  `pnpm -r build` existem na raiz mas hoje nao executam nada (nenhum pacote define esses
  scripts); registrado para nao parecer cobertura.
- **Criterio pre-satisfeito:** "git init + primeiro commit". O repo ja era git com 4 commits;
  o `riskNote` da task estava desatualizado. Anotado no proprio `riskNotes` e na evidencia.
- **Fora de escopo (intencional):** Next.js em `apps/web`, Vitest, ESLint, e qualquer
  conteudo de `packages/schema` (entidades/codec/classificacao sao GU-002..GU-006).

**Verify:** `PASS-COM-LACUNA 9/9` · 2026-07-29 · `docs/progress/github-universe/GU-001/verify.md`
- Os 9 criterios estao cumpridos, mas **5 de 7 mutacoes sobreviveram**. As duas graves:
  criar `apps/api` passa `pnpm install` e `pnpm -r typecheck` sem uma palavra (a regra
  inviolavel #1 nao tem verificacao automatica nenhuma), e remover o `extends` de
  `packages/schema/tsconfig.json` deixa o pacote compilar com os defaults do `tsc` — verde.
- `task.verify` cobre **3 de 9** criterios. A auditoria manual do `commands.txt` e mais forte
  que o contrato reexecutavel da task, que e o inverso do que deveria ser.
- 🔴 O verify pegou uma afirmacao **falsa** na evidencia: `commands.txt` dizia que
  `pnpm -r build` sai 0 em silencio como o `test`. Sai **1**
  (`ERR_PNPM_RECURSIVE_RUN_NO_SCRIPT`) — `pnpm build` na raiz esta quebrado hoje. Corrigido
  com o erro visivel, nao reescrito.
- 4 follow-ups com `prazo=GU-008` (2 `sev=ALTO`). ALTO em aberto na hora de verificar GU-008
  ⇒ FAIL de GU-008.
- ⚠️ Verify rodado **no mesmo contexto** que executou a task. Passada adversarial delegada ao
  `test-engineer` em contexto novo e as 2 mutacoes decisivas reproduzidas de forma
  independente, mas a **escolha** das mutacoes veio do executor. Proxima task: sessao separada.
