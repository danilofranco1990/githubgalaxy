# GU-001 — Scaffold do monorepo pnpm com workspaces e tsconfig compartilhado

- **Agent**: `data-engineer` (declarado em `task.agent`)
- **Executado em**: 2026-07-29
- **Camada**: L0
- **DependsOn**: nenhuma

## O que foi feito

Criado o esqueleto do monorepo pnpm com TypeScript ponta a ponta, conforme
`ADR-20260728-monorepo-pnpm-typescript`, com a estrutura emendada por
`ADR-20260728-hospedagem` (sem `apps/api`).

Cinco pacotes de workspace, todos vazios mas compiláveis, todos estendendo um único
`tsconfig.base.json` em `packages/config`:

```
pnpm-workspace.yaml        apps/*, packages/*
package.json               raiz privada, packageManager pnpm@10.32.1
.npmrc                     engine-strict=true
packages/config/           tsconfig.base.json (fonte única de opções de compilação)
packages/schema/           placeholder — entidades/codec/classificação são GU-002..GU-006
packages/pipeline/         placeholder
packages/universe/         placeholder
apps/web/                  placeholder — Next.js não é escopo desta task
```

## Por quê

`packages/schema` é contrato de três pacotes (`pipeline` escreve tiles, `universe` lê).
Para que quebra de contrato seja **erro de compilação** e não bug silencioso de runtime,
duas coisas precisam valer desde o primeiro commit de código:

1. As opções de compilação vivem em **um** lugar. Se cada pacote definisse seu próprio
   `strict`, um deles cederia sob pressão e o contrato passaria a ser verificado com
   rigor diferente em cada lado.
2. As dependências internas usam `workspace:*`, resolvido em tempo de build. Com semver
   interno, `pipeline` e `universe` poderiam compilar contra versões diferentes de
   `schema` — exatamente a divergência writer/reader que o ADR-tiles quer impossibilitar.

## Não-objetivos (deliberados)

| Fora de escopo | Onde entra |
|---|---|
| Entidades, codec binário, classificação, manifest | GU-002 … GU-006 |
| Next.js em `apps/web` | camada L10 (interface) |
| Vitest | primeira task que precise de teste (GU-003, TDD) |
| ESLint e script `lint` | GU-008 (CI) |
| `apps/api` | **nunca** — não existe servidor (`ADR-20260728-hospedagem`) |

Nenhum script `lint` foi criado na raiz. Um `lint` que faz `echo` e sai 0 marca verde sem
verificar nada — é a forma de corte silencioso mais fácil de cometer num scaffold. O script
aparece em GU-008, quando o ESLint existir de fato.

O script `test` da raiz existe (`pnpm -r test`) e hoje não executa nada, porque nenhum
pacote define `test`. Está registrado aqui para não parecer cobertura.

## Critério → evidência

| # | Critério de aceite | Evidência | Resultado |
|---|---|---|---|
| 1 | `pnpm-workspace.yaml` declara `apps/*`, `packages/*` | `pnpm-workspace.yaml`; `pnpm install` reporta `Scope: all 6 workspace projects` | PASS |
| 2 | Pacotes vazios mas compiláveis: `schema`, `pipeline`, `universe`, `config`, `web` | `pnpm -r typecheck` lista os 5 com `Done` — ver `commands.txt` §2 | PASS |
| 3 | NÃO criar `apps/api` | `test -d apps/api` → ausente — `commands.txt` §5 | PASS |
| 4 | `tsconfig.base.json` com `strict`, `noUncheckedIndexedAccess`, `target ES2022`, `moduleResolution bundler` | `packages/config/tsconfig.base.json` + `tsc --showConfig` resolvido — `commands.txt` §3 | PASS |
| 5 | Todo pacote estende `packages/config/tsconfig.base.json` | `extends: "@gu/config/tsconfig.base.json"` nos 5 `tsconfig.json`; **verificado por efeito**, não por leitura — `commands.txt` §4 | PASS |
| 6 | Dependências internas usam `workspace:*` | grep por `"@gu/*": "<não-workspace>"` → zero ocorrências; symlinks de `apps/web/node_modules/@gu/` apontam para `packages/` — `commands.txt` §5 | PASS |
| 7 | `pnpm -r typecheck` passa em todos os pacotes | exit 0, 5 pacotes — `commands.txt` §2 | PASS |
| 8 | `.gitignore` cobre `node_modules`, `.next`, `dist`, `.env`, `data/gharchive` | `git check-ignore` nos 5 caminhos → todos IGNORED — `commands.txt` §6. `.gitignore` **já existia** e já cobria tudo; não foi alterado | PASS (pré-existente) |
| 9 | `git init` + primeiro commit | **Já satisfeito antes da task.** O repo já é um repositório git com 4 commits (`e382df5` é o mais recente). O `riskNote` da task — "o diretorio nao e um repo git hoje" — está desatualizado: o `/execute-task` já rodou o preflight de árvore limpa com sucesso, o que só é possível num repo git | PASS (pré-existente) |

## Verificação adversarial do critério 5

Um `pnpm -r typecheck` verde sobre cinco arquivos com uma linha cada não prova que a base
foi aplicada — provaria o mesmo se o `extends` falhasse em silêncio e cada pacote caísse no
default do `tsc`. Duas checagens além da leitura do arquivo:

1. `tsc --showConfig` em `packages/schema` mostra a configuração **resolvida**:
   `strict=true`, `noUncheckedIndexedAccess=true`, `target=es2022`, `moduleResolution=bundler`.
2. Teste negativo: um arquivo temporário com `const y: number = xs[0]` foi inserido em
   `packages/schema/src/`. `pnpm -r typecheck` **falhou** com
   `error TS2322: Type 'number | undefined' is not assignable to type 'number'` — que só
   ocorre com `noUncheckedIndexedAccess` ativo. Arquivo removido; typecheck verde de novo.

Sem o teste negativo, o critério 5 seria uma afirmação sobre o texto do `tsconfig.json`, não
sobre o comportamento do compilador.

## Decisões não óbvias

**`extends` por especificador de pacote, não por caminho relativo.** Os pacotes usam
`"extends": "@gu/config/tsconfig.base.json"`, resolvido pelo symlink que o pnpm cria em
`node_modules/@gu/config` via o campo `exports`. Testado empiricamente com `tsc --showConfig`
antes de ser adotado (TypeScript 5.9.3). O caminho relativo `../config/tsconfig.base.json`
funcionaria também, mas acopla o `tsconfig` à posição do pacote na árvore de diretórios —
mover `packages/universe` quebraria o extends sem nenhum aviso do resolver de módulos.
Registrado em `packages/config/README.md`.

**`pnpm-lock.yaml` versionado.** Não está no `.gitignore` — confirmado. O build roda numa
máquina local única (`ADR-20260728-hospedagem`); um lockfile não versionado tornaria a
única máquina de build não reproduzível.

**TypeScript resolvido em 5.9.3** a partir de `^5.7.3`.

## Arquivos criados

21 arquivos, nenhum modificado. `.gitignore` intocado.

```
.npmrc
package.json
pnpm-lock.yaml
pnpm-workspace.yaml
apps/web/{package.json,tsconfig.json,src/index.ts}
packages/config/{package.json,tsconfig.json,tsconfig.base.json,README.md,src/index.ts}
packages/pipeline/{package.json,tsconfig.json,src/index.ts}
packages/schema/{package.json,tsconfig.json,src/index.ts}
packages/universe/{package.json,tsconfig.json,src/index.ts}
```

## Desbloqueia

GU-002 … GU-006 (`packages/schema`), GU-007 e GU-008 (infra e CI). L0 é barreira dura:
nenhum squad começa antes de `packages/schema` existir.
