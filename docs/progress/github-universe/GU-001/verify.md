# Verify — GU-001 · Scaffold do monorepo pnpm

## 1. Veredito

**PASS-COM-LACUNA — 9/9 critérios atendidos, 5 de 7 mutações sobreviveram.**

`task.status` permanece `DONE`. Os nove critérios de aceite estão cumpridos no estado atual
do código, verificados duas vezes por contextos diferentes. Nenhum ADR foi violado, nenhum
comando de `task.verify` falha, o escopo não estourou.

O que impede o PASS: **`task.verify` é vácuo para 6 dos 9 critérios**, e duas mutações graves
passam sem que nada grite — criar `apps/api` (a regra inviolável #1 do projeto) e remover o
`extends` de um pacote, que volta a compilar com os defaults do `tsc` e ainda dá verde. O
scaffold está certo hoje; o que não existe é qualquer coisa que avise quando deixar de estar.

### Precedência de contexto — leia antes de confiar neste documento

⚠️ **O contexto que escreveu este `verify.md` é o mesmo que executou GU-001.** A skill
`/verify-task` exige contexto separado justamente porque quem escreveu o código carrega o
mal-entendido que o produziu.

Mitigação aplicada, e ela é parcial:

- A passada adversarial (7 mutações, auditoria das claims, vacuidade) foi **delegada ao agent
  `test-engineer`**, em contexto novo, com brief que não continha as conclusões do executor.
- As duas mutações que sustentam o veredito (#4 e #5) foram **reproduzidas de forma
  independente** por este contexto, com as saídas coladas na §4 — não aceitas por relato.
- `/task-review` **não** rodou antes deste verify.

O que a mitigação **não** resolve: a escolha das 7 mutações veio do executor. Um verificador
genuinamente independente teria escolhido outras, e possivelmente melhores. Trate a
**cobertura** da tabela de mutação como suspeita; os resultados individuais estão colados.

---

## 2. Comandos re-executados do zero

| Comando | Saída | Exit |
|---|---|---|
| `pnpm install` | `Scope: all 6 workspace projects` · `Already up to date` | 0 |
| `pnpm -r typecheck` | `Scope: 5 of 6` · `config`, `schema`, `pipeline`, `universe`, `apps/web` todos `Done` | 0 |
| `pnpm -r test --no-cache` | `Scope: 5 of 6` · **nenhuma linha de execução de teste** | 0 |
| `pnpm -r build` | `ERR_PNPM_RECURSIVE_RUN_NO_SCRIPT: None of the selected packages has a "build" script` | **1** |
| `pnpm lint` | script não existe (deliberado, ver GU-008) | — |

**Contagem de testes: zero.** Nenhum pacote define script `test`. O exit 0 vem do tratamento
especial que o pnpm dá ao nome `test` (ausência não é erro). Comparação com a task anterior
não se aplica: GU-001 é a primeira task do projeto. Não há queda de contagem — há ausência
de contagem, que é o esperado nesta camada (Vitest entra em GU-003, TDD).

### 🔴 Correção de uma claim da própria evidência

O `commands.txt` §"NÃO EXECUTADO" afirmava, sobre `pnpm -r build`:

> `pnpm -r build` : script da raiz existe, nenhum pacote define `build`. **Idem.**

Aquele "Idem" remetia à linha do `pnpm -r test` ("roda, exit 0, mas não executa nada"). Está
**errado**: `pnpm -r build` **sai com código 1**, não 0. O pnpm trata `test` e `build` de
forma diferente — a ausência de `test` é tolerada, a de `build` é `ERR_PNPM_RECURSIVE_RUN_NO_SCRIPT`.

Consequência real: `pnpm build` na raiz está **quebrado hoje**. Não é violação de critério
(`build` não aparece na lista de aceite nem em `task.verify`) e não muda o veredito, mas é uma
afirmação falsa numa evidência que se propõe a ser honesta sobre suas lacunas. Corrigida em
`commands.txt` com o erro **visível**, não reescrita em silêncio. Follow-up registrado.

---

## 3. Vacuidade dos comandos de verify

`task.verify` de GU-001 = `[pnpm install, pnpm -r typecheck]`.

| # | Critério | Coberto por | Cobre de fato? | Vácuo? |
|---|---|---|---|---|
| 1 | workspace declara `apps/*`, `packages/*` | `pnpm install` | Indireto — `Scope: all 6` só é possível com os dois globs | Não |
| 2 | 5 pacotes vazios **mas compiláveis** | `pnpm -r typecheck` | Só "compilável". "Vazio" não é verificado por nada | Parcial |
| 3 | NÃO criar `apps/api` | — | Nenhum comando detecta a presença de `apps/api` | **Sim, total** |
| 4 | base com `strict`/`noUncheckedIndexedAccess`/`ES2022`/`bundler` | — | `typecheck` passa igual com qualquer valor dos 4 flags (mut. 1–3) | **Sim, total** |
| 5 | todo pacote estende a base | — | `typecheck` passa mesmo **sem** `extends` (mut. 4) | **Sim, total** |
| 6 | deps internas em `workspace:*` | `pnpm install` | Morre — mas por acidente de infraestrutura, não por checagem do projeto (mut. 6) | Vácuo por design |
| 7 | `pnpm -r typecheck` passa em todos | `pnpm -r typecheck` | Sim, literal | Não |
| 8 | `.gitignore` cobre os 5 caminhos | — | Nenhum comando roda `git check-ignore` | **Sim, total** |
| 9 | `git init` + primeiro commit | — | Nenhum comando checa `git log` | **Sim, total** |

**6 de 9 critérios não têm verificação automática** pelo contrato reexecutável da task. O que
os protege hoje são checagens manuais registradas em `commands.txt` — que não reexecutam em
`/verify-task` futuro nem em CI, e que, como a §4 prova, nem sempre pegariam a regressão.

A distinção que importa: a auditoria manual do `commands.txt` é **mais forte** que o
`task.verify` declarado. Isso é o inverso do que deveria ser.

---

## 4. Mutação

Toda mutação aplicada, medida, restaurada. Arquivos do scaffold são `untracked` (`??`), então
`git diff` não os cobre — restauração feita por backup/`cp` e conferida por inspeção do
conteúdo. Estado final da árvore na §9.

| # | Mutação | Critério | Resultado |
|---|---|---|---|
| 1 | `strict: true → false` na base | 4 | **SOBREVIVEU** — `pnpm -r typecheck` exit 0, 5/5 `Done` |
| 2 | `noUncheckedIndexedAccess: true → false` | 4 | **SOBREVIVEU** — exit 0 |
| 3 | `target: ES2022 → ES5` | 4 | **SOBREVIVEU** — exit 0. `lib: ["ES2022"]` continua sobrepondo, e placeholders não usam sintaxe downlevel |
| 4 | remover `"extends"` de `packages/schema/tsconfig.json` | 5 | **SOBREVIVEU** — a mais grave. Reproduzida por este contexto |
| 5 | remover `- "apps/*"` do `pnpm-workspace.yaml` | 1, 2 | **SOBREVIVEU** — perda silenciosa de pacote. Reproduzida por este contexto |
| 6 | `"@gu/config": "workspace:*"` → `"^0.0.0"` | 6 | **MORTA** — `pnpm install` falha com `ERR_PNPM_FETCH_404`. Mas morre por o pacote não existir no npm público, não por checagem do projeto |
| 7 | criar `apps/api` com script `typecheck` | 3 | **SOBREVIVEU** — `pnpm install` (`all 7`) e `pnpm -r typecheck` (`6 of 7`, todos `Done`) passam normalmente |

**5 de 7 sobreviveram.** A única morte é vácua por design.

### Mutação 4 — reproduzida (saída literal)

`packages/schema/tsconfig.json` sem a linha `extends`:

```json
{
  "compilerOptions": { "rootDir": "src" },
  "include": ["src"]
}
```

```
packages/schema typecheck$ tsc --noEmit
packages/schema typecheck: Done
EXIT=0
```

O pacote que é **contrato de três pacotes** compila verde com `strict` desligado,
`noUncheckedIndexedAccess` desligado e `moduleResolution` no default — e nada no projeto
percebe. O único guarda-corpo que já existiu para o critério 5 foi o `__negcheck.ts` da
execução: um arquivo criado e apagado na mesma sessão. A proteção sumiu junto com ele.

### Mutação 5 — reproduzida (saída literal)

`pnpm-workspace.yaml` com apenas `packages/*`:

```
pnpm install       -> Scope: all 5 workspace projects        (era 6)
pnpm -r typecheck  -> Scope: 4 of 5 workspace projects       (era 5 of 6)
TYPECHECK_EXIT=0
```

`apps/web` desaparece do escopo e os dois comandos de `task.verify` continuam verdes. É
exatamente o padrão que o `CLAUDE.md` chama de **corte silencioso**: menos cobertura com a
mesma cara de sucesso. Aqui, aplicado à própria verificação.

### Mutação 7 — a que mais importa

`apps/api` é a **regra inviolável #1** do `CLAUDE.md` e a consequência central do
`ADR-20260728-hospedagem`. Com o diretório presente, `pnpm install` e `pnpm -r typecheck`
passam sem uma palavra. A proibição mais explícita do projeto é hoje sustentada por nada além
de disciplina humana e revisão de PR.

---

## 5. Critérios → evidência

| # | Critério | Veredito | Evidência |
|---|---|---|---|
| 1 | workspace declara `apps/*`, `packages/*` | PASS | `pnpm-workspace.yaml:2-3`; `pnpm install` → `Scope: all 6`. Regressão **não** detectada (mut. 5) |
| 2 | 5 pacotes vazios mas compiláveis | PASS | `pnpm -r typecheck` nomeia os 5 com `Done`. `packages/schema/src/index.ts` é placeholder de 1 linha — sem entidades/codec/classificação, confirmado |
| 3 | NÃO criar `apps/api` | PASS (hoje) | `test -d apps/api` → ausente. **Zero proteção contra reintrodução** (mut. 7) |
| 4 | base com os 4 flags | PASS | `packages/config/tsconfig.base.json:4-9` + `tsc --showConfig` resolvido nos **5** pacotes → `strict=True`, `noUncheckedIndexedAccess=True`, `target=es2022`, `moduleResolution=bundler`. Regressão **não** detectada (mut. 1–3) |
| 5 | todo pacote estende a base | PASS | `extends: "@gu/config/tsconfig.base.json"` nos 5 `tsconfig.json`, verificado **por efeito** via `--showConfig`, não por leitura. Remoção **não** detectada (mut. 4) |
| 6 | deps internas em `workspace:*` | PASS | grep por `"@gu/*": "<não-workspace>"` → zero. `apps/web/node_modules/@gu/{config,schema,universe}` são symlinks para `packages/`. Semver quebra o install, por acidente (mut. 6) |
| 7 | `pnpm -r typecheck` passa em todos | PASS | exit 0, 5 pacotes `Done`, re-executado 2× por 2 contextos |
| 8 | `.gitignore` cobre 5 caminhos | PASS (pré-existente) | `git check-ignore` → `node_modules/x`, `apps/web/.next/x`, `packages/schema/dist/x`, `.env`, `data/gharchive/*.json.gz` todos IGNORED. `.gitignore` não foi tocado pela task |
| 9 | `git init` + primeiro commit | PASS (pré-existente) | `git log --oneline` → 4 commits, `e382df5` no topo. **O critério veio satisfeito de fora**; a task não o exercitou. `riskNote` desatualizado, já anotado |

**9/9.** Nota sobre 8 e 9: PASS por estado do repositório, não por trabalho desta task. A
evidência do executor já declarava isso — auditado e confirmado verdadeiro.

Auditoria das claims da evidência: o `test-engineer` checou cada afirmação verificável do
`summary.md`/`commands.txt`. Todas se sustentam **exceto** a de `pnpm -r build` (corrigida na
§2). O `--showConfig`, que a evidência original mediu só em `packages/schema`, foi
re-medido nos 5 — a generalização estava correta, mas não estava provada.

---

## 6. Conformidade com ADR + sanidade do backlog

| ADR | Honrado? | Como |
|---|---|---|
| `ADR-20260728-monorepo-pnpm-typescript` | **Sim** | pnpm workspaces, TS em todos os pacotes, `packages/schema` como contrato compartilhado por referência de workspace, `workspace:*` estrito. `pnpm -r typecheck` é o "um comando que valida o projeto inteiro" do ADR |
| `ADR-20260728-hospedagem` | **Sim** | Nenhum `apps/api`, nenhum Redis, nenhum componente de runtime introduzido |

**Conflito entre ADRs, resolvido corretamente.** O `ADR-monorepo` desenha `apps/api/ Fastify`
na árvore de diretórios. O `ADR-hospedagem` declara-se `Emenda` a ele e elimina o `apps/api`.
A implementação segue a **emenda** — que é a decisão mais recente e a que o `CLAUDE.md`
codifica como regra inviolável #1. Se tivesse seguido o texto do `ADR-monorepo`, seria FAIL
mesmo com tudo verde. Não seguiu.

Áreas sensíveis que exigiriam evidência de ADR adicional (layout binário, limiares de
classificação, atribuição de galáxia, opt-out, publicação, free tier): **nenhuma tocada** por
esta task. Scaffold puro.

```
$ python -c "<sanidade do backlog>"
deps invalidas: nenhuma
tasks: 76
```

---

## 7. Escopo e orçamento

**Escopo: limpo.** Os 21 arquivos criados são todos de scaffold. `packages/schema/src/`
contém só o placeholder — nada de GU-002…GU-006 adiantado, o que importa porque `schema` é
contrato de três pacotes e conteúdo antecipado ali seria achado por padrão. Nenhum arquivo
temporário sobreviveu (`__negcheck*`, `*.bak`, `apps/api` — todos ausentes).

Fora do scaffold, apenas o que o fluxo `/execute-task` exige: `work/tasks.yaml` (status) e
`work/progress.md` (registro), mais a evidência em `docs/progress/`.

**Orçamento: não aplicável.** A task não toca render, carga de tiles nem publicação. Sem fps
a medir, sem requisições ao R2, sem risco de tile passar pelo Pages. Nenhum artefato é
publicado nesta camada.

---

## 8. Follow-ups

Herdados com `prazo=GU-001`: **nenhum** — GU-001 é a primeira task verificada do slug.

```
- [ ] FOLLOWUP prazo=GU-008 sev=ALTO — guarda contra apps/api no CI (`test ! -d apps/api`); mutação 7 sobrevive e a regra inviolável #1 não tem nenhuma verificação automática
- [ ] FOLLOWUP prazo=GU-008 sev=ALTO — teste de tipo PERMANENTE (versionado, não temporário) que force erro dependente de strict/noUncheckedIndexedAccess em um pacote consumidor, para que mutações 1-4 morram; hoje remover o `extends` de packages/schema passa verde
- [ ] FOLLOWUP prazo=GU-008 sev=MEDIO — assertar contagem esperada de pacotes do workspace no CI; mutação 5 remove apps/web do escopo com exit 0 nos dois comandos de verify
- [ ] FOLLOWUP prazo=GU-008 sev=MEDIO — `pnpm -r build` sai 1 (`ERR_PNPM_RECURSIVE_RUN_NO_SCRIPT`); decidir entre remover o script `build` da raiz ou dar a cada pacote um `build` real, antes que o CI herde um comando quebrado
- [ ] FOLLOWUP prazo=oportuno sev=BAIXO — `task.verify` de GU-001 cobre 3 de 9 critérios; ao revisar o backlog, considerar que critério declarativo sem comando que o exerça é critério não-verificado
```

Cobrança: `sev=ALTO` com `prazo=GU-008` em aberto na hora de verificar GU-008 ⇒ **FAIL de
GU-008**. É o que dá dente ao prazo.

---

## 9. O que esta verificação NÃO atesta

Seção obrigatória. Nada aqui é retórico.

- **A independência do verificador é parcial.** O contexto que escreve este documento executou
  a task. A passada adversarial foi delegada e as duas mutações decisivas foram reproduzidas,
  mas **a escolha das 7 mutações veio do executor** — que testa onde já pensou olhar. As
  mutações que um verificador de fora imaginaria e este não, seguem não testadas.
- **Não é varredura exaustiva.** Sete mutações, não todo o espaço de regressão do scaffold.
- **`pnpm install` genuinamente a frio nunca rodou.** Todas as execuções encontraram
  `Already up to date`; o store e o `node_modules` estavam populados. Instalação em máquina
  limpa — o caso do dia em que a máquina de build morrer, risco explícito do
  `ADR-hospedagem` — **não foi exercitada**.
- **Uma única plataforma e um único conjunto de versões**: Windows 11, Node 22.13.1,
  pnpm 10.32.1, TypeScript 5.9.3. A resolução de `extends` por especificador de pacote
  depende do symlink do pnpm e do campo `exports`; pode se comportar diferente em Linux/CI,
  com `node-linker=hoisted`, ou em outra minor do TS. **CI real nunca rodou** — não existe
  ainda (GU-008).
- **Não atesta que as lacunas continuarão abertas.** É plausível que os testes de GU-003 (TDD
  em `classification`) passem a exercitar `strict` organicamente e matem parte das mutações
  1–4 sem ação dedicada. Plausível, não garantido — e a mutação 7 (`apps/api`) não é fechada
  por teste de domínio nenhum.
- **Zero teste executado**, porque não há suite. Toda afirmação sobre comportamento vem de
  `tsc` e do `pnpm`, não de asserções versionadas.
- **Não atesta a qualidade das escolhas de design do scaffold** — nomes de pacote, campo
  `exports`, `.npmrc`, `pnpm-lock.yaml` versionado. Verificação mede conformidade com
  critério, não bom gosto arquitetural.
- **Não sei por que os 6 critérios vácuos não entraram em `task.verify`.** Registro que estão
  fora do contrato reexecutável; a intenção do autor do backlog é inacessível a mim.

---

_Verify em 2026-07-29. Comandos re-executados: `pnpm install`, `pnpm -r typecheck`,
`pnpm -r test --no-cache`, `pnpm -r build`. Mutações: 7 aplicadas, 7 restauradas, árvore
final idêntica à inicial._
