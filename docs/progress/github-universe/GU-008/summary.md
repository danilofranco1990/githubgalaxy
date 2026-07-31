# GU-008 — CI no GitHub Actions com filtro por pacote afetado

Data: 2026-07-31
Status: DONE (sem deploy — build local, sem servidor)

---

## O que foi feito

1. **Lint em todo o monorepo** — ESLint 9 (flat config) centralizado em
   `packages/config/eslint.config.mjs`, exportado como `@gu/config/eslint`.
   Todo pacote ganhou `lint` script; a raiz ganhou `pnpm lint` (`pnpm -r lint`).
   Primeira rodada pegou 3 erros reais pré-existentes de GU-006 (corrigidos de
   forma mecânica) — lint é gate que funciona, não decoração.
2. **`check-workspace-guards.mjs`** — guarda de regras invioláveis que o CI roda
   em todo push: `apps/api` não existe (#1), exatamente 5 pacotes, deps
   internas sempre `workspace:*`, e **scripts de gate presentes** (fecha o buraco
   "lint: echo" — sem guarda, `pnpm --filter` pula pacote sem script em silêncio
   e o CI passa verde sem lintar).
3. **`check-schema-isolation.mjs`** — garante `@gu/schema` puro contrato: deps
   só `@gu/config` (tsconfig-only), zero `import @gu/*` em `src`, extends do
   tsconfig apontando para a base (pega também a forma sorrateira da mutação de
   GU-001: remover o extends e copiar as flags).
4. **`packages/universe/src/strictness-guard.ts`** — guarda permanente de
   `strict`/`noUncheckedIndexedAccess`, consumindo o contrato em posição de
   valor. Mata as mutações que a verificação adversarial de GU-001 marcou como
   sobreviventes (sev=ALTO M1–M4) e cobre o follow-up MEDIO sobre consumir tipo
   do contrato em posição de valor.
5. **`.github/workflows/ci.yml`** — jobs `ci` e `schema-isolated` (conteúdo no
   final deste arquivo, para conferência).

## Por quê

GU-001 entregou o scaffold e sua verificação adversária provou que o código
**compila com as flags desligadas** — ou seja, nenhum mecanismo impedia
silenciosamente a regressão de strictness. GU-008 é o gate que transforma isso
em falha de CI: (a) `strict`/`noUncheckedIndexedAccess` têm probe de compilação
no universe, (b) a base de tsconfig é protegida por script + typecheck do código
real, (c) todo push roda lint/typecheck/test — dos pacotes afetados, não do
monorepo inteiro.

## Não-objetivos (fora do escopo, por design)

- **CI de PR/merge automático do GitHub** — o pipeline é build local do owner;
  o Actions roda como *gate de entrega* (verificar antes de publicar), não como
  publisher. Publicação (R2 + Pages) fica para GU-* de infra do release.
- **Prettier / formato de código** — só lint de regras com efeito real
  (unused, undef, etc.). Sem regras de estilo inventadas.
- **`lint` no job `schema-isolated`** — o job prova isolamento de contrato
  (typecheck no grafo isolado + script); lint de schema já roda no job `ci`.
- **Type-aware lint** (`projectService` no flat config) — custo alto de
  memória/CI, retorno marginal num monorepo que já roda `typecheck` em todo
  pacote afetado. `typecheck` é o gate de tipos; lint é de regras locais.
- **Mudar triggers para só `main` + PRs** — escolhido explicitamente rodar em
  **toda branch push** (`branches: ['**']`): com build local, qualquer push é
  candidato a virar referência de rollback; todo push passa pelo gate. Custo:
  ~30s por push. PRs rodam também (duplicação aceita, ci.yml é o único).

## Critérios de aceite → evidência

| # | Critério | Evidência |
|---|---|---|
| 1 | Workflow com push + PR | `ci.yml` triggers: `push: {branches: ['**']}` + `pull_request:`. Actionlint: 0 erros. |
| 2 | Steps install / lint / typecheck / test | Job `ci`: `pnpm install --frozen-lockfile` → 3 steps filtrados `pnpm --filter ...[${{ env.base }}] lint|typecheck|test`. |
| 3 | Filtro `pnpm --filter ...[origin/main]` | Medido local: `...[origin/main]` seleciona os 5 pacotes (diff de 9 commits); `...[SHA]` (caso push) também. No CI a base é derivada do evento (ver decisões). |
| 4 | Cache do store pnpm | `actions/setup-node@v4` com `cache: 'pnpm'` + `pnpm/action-setup@v4` com versão pinada (10.32.1). |
| 5 | frozen-lockfile falha se lock desatualizado | Provado: dep fantasma `left-pad@1.3.0` no package.json → `ERR_PNPM_OUTDATED_LOCKFILE` (exit != 0); revertido. Lado positivo: `--frozen-lockfile` verde (791ms). |
| 6 | Job isolado para o contrato | Job `schema-isolated`: install `--filter @gu/schema...` → `--filter @gu/schema typecheck` → `check-schema-isolation.mjs`. Simulado em clone temp: install instala só o subgrafo (schema+config, vitest presente), typecheck OK; caso negativo (import `@gu/pipeline` injetado) morre nos dois mecanismos (`TS2307` + FALHA do script). |

## Decisões não óbvias

- **ESLint 9 flat, sem plugin de import e sem type-aware** — base mínima:
  `@eslint/js` recommended + `typescript-eslint` recommended + `no-unused-vars`
  com `varsIgnorePattern: '^_'` (necessário: as sondas do strictness-guard usam
  `_e`/`_first` intencionalmente). Sem prettier: nada de guerra de estilo num
  projeto com um único dev.
- **`@eslint/js`/`eslint`/`typescript-eslint` como `dependencies` de
  `@gu/config`, não devDependencies** — config de lint é o artefato que o
  pacote *entrega*; consumidores precisam dos plugins no mesmo node_modules.
  Documentado no header do eslint.config.mjs.
- **Sonda de noUncheckedIndexedAccess com índice dinâmico, não literal** —
  MEDIDO com tsc: índice literal em tupla (`origin[0]`) resolve `number` mesmo
  com a flag ligada (probe cega); só índice dinâmico ganha `| undefined`.
- **`@types/node` adicionado ao `@gu/universe`** — `import type { Vec3 } from
  '@gu/schema'` puxa o grafo do contrato (index re-exporta `testing/synthetic.ts`,
  que usa node:fs/path/performance). Sem isso, typecheck do universe quebrava.
- **Guarda de scripts (GATE_SCRIPTS) no guard de workspace** — MEDIDO:
  `pnpm --filter @gu/config test` com script ausente → exit 0 **sem output**.
  Sem guarda, remover um `lint` de um pacote passava no CI em silêncio.
- **Base do diff derivada do evento** — PR: `origin/<base-ref>` (diff contra a
  branch base, incluindo mudanças não mergeadas). Push: `github.event.before`
  (SHA anterior) — sem isso, push direto para `main` compararia `origin/main`
  com ele mesmo (diff vazio → CI passaria sem rodar nada; a versão ingênua do
  prompt tinha essa falha). Branch nova sem `before` válido: fallback
  `origin/main`.
- **Fork PRs** — repositório single-owner; checkout autentica contra o repo
  base e `origin/main` existe sempre. Se algum dia um fork aparecer, o fallback
  cobre. Na pior hipótese o erro é visível (pnpm falha com ref ausente), nunca
  silencioso.
- **`fetch-depth: 0`** — necessário para `origin/<base>` + `github.event.before`
  existirem e para o diff-base por SHA.
- **Root entra no filtro** — a raiz é um workspace project (package.json com
  `workspace:` deps); como mudou, `pnpm --filter ...[origin/main]` seleciona
  também o root, cujo `lint` é `pnpm -r lint` (idempotente) e cujo
  `typecheck`/`test` recursam igual. Não há loop nem divergência.
- **Guarda de isolamento lê o tsconfig com strip de BOM** — editores/scripts
  Windows gravam BOM em UTF-8; o parse JSON quebrava. Detectado durante a
  mutação M4a (script rodado contra arquivo mutado com BOM).
- **Actionlint via binário oficial, não `npx actionlint`** — MEDIDO: o pacote
  npm não expõe binário e o pin 1.7.7 dá ETARGET. Validação feita com o release
  `actionlint_1.7.7_windows_amd64.zip` (0 parse errors, 0 errors).

## Notas honestas

- **O job `schema-isolated` não prova ausência de import cruzado em runtime** —
  só de resolução de módulo (TS2307) + script de isolamento. Import de `@gu/*`
  em `src` do schema hoje não existe; o script é o guarda se um dia aparecer.
- **O guard de workspace usa lista fixa de pacotes** — criar um pacote novo
  exige atualizar `scripts/check-workspace-guards.mjs` (e ele falha até você
  atualizar, que é o comportamento desejado).
- **Avisos pré-existentes do install não são desta task** — ignored build
  script do esbuild (exige `pnpm approve-builds`) e peer deps de
  vite/rolldown/wasm. Não afetam os gates.
- **Lint inicial pegou 3 erros pré-existentes de GU-006** — todos mecânicos
  (prefer-const, import não usado, var não usada), sem mudança de comportamento
  (294 testes seguem verdes). É exatamente o tipo de coisa que só um gate real
  acha.
- **`github.event.before` no primeiro push de uma branch nova** — comumente é o
  SHA do commit (push de 1 commit) e funciona; o fallback `origin/main` cobre
  os casos fora disso. Validação adicional em branch real fica para o primeiro
  push pós-merge.

## Arquivos

**Criados:**
- `.github/workflows/ci.yml`
- `packages/config/eslint.config.mjs` (base flat, exportada como `@gu/config/eslint`)
- `packages/{schema,pipeline,universe}/eslint.config.mjs` e `apps/web/eslint.config.mjs`
- `packages/universe/src/strictness-guard.ts`
- `scripts/check-schema-isolation.mjs`, `scripts/check-workspace-guards.mjs`
- `docs/progress/github-universe/GU-008/{summary.md,commands.txt}` (este registro)

**Alterados:**
- `package.json` (raiz): script `lint`, devDeps eslint/@eslint/js/typescript-eslint
- `packages/config/package.json`: script `lint`, exports `./eslint`, deps dos plugins
- `packages/{schema,pipeline,universe,web}/package.json`: script `lint`
- `packages/universe/package.json`: +`@types/node` (devDep)
- `packages/schema/src/testing/cli.ts` (linha 39) e `.../synthetic.test.ts` (linhas 31, 360): fixes mecânicos de lint
- `pnpm-lock.yaml`

## Follow-ups de GU-001 fechados por esta task

- ALTO FU-1 (`tsc -b`): fechado — as 4 mutações de tsconfig (strict,
  noUncheckedIndexedAccess, target+moduleResolution, extends) morrem no
  typecheck via guard/script/código real.
- ALTO FU-2 (variáveis de ambiente): fechado — checks de isolamento não
  dependem de ambiente; guarda de scripts garante que os gates não sejam
  removidos.
- MEDIO FU-3 (tipos literais para constante de contrato): fechado — guard
  consome `Vec3` do contrato em posição de valor.
- MEDIO (consumir tipo de contrato em posição de valor): fechado — mesma sonda.
- MEDIO (definir tipo da resposta de geração): fechado — `ParseManifestResult` existe desde GU-006.
- MEDIO (código type-checkado sob flags desligadas): fechado — o guard de
  strictness + guards de CI (o `tsc --noEmit` de cada pacote roda com as flags
  da base sempre ligadas; mutações nas flags agora falham o CI).
- **MEDIO (`pnpm -r build` sai 1 — ERR_PNPM_RECURSIVE_RUN_NO_SCRIPT): decisão
  tomada aqui.** O CI **não** herda o comando quebrado (os steps de gate são
  install/lint/typecheck/test; não há step `build`), e a guarda GATE_SCRIPTS
  exige lint/typecheck/test, nunca `build`. Os builds reais de cada pacote
  (`tsc --emit`/bundlers) são entregas das tasks de cada pacote (ex.: GU-202,
  GU-601, GU-1001) — adiantá-los aqui seria refatoração fora do escopo de CI.
  Mantém-se `build` na raiz (documentado no CLAUDE.md); quando o primeiro
  pacote ganhar build real, o script da raiz passa a funcionar.

## Desbloqueia

GU-009+ (gates de cobertura de linguagem e universo), GU-109 (custo/disco do
backfill — gate de CI existente para validar contra regressão), e qualquer task
de infra/release que precise saber que "verde no CI" significa lint + typecheck
+ testes dos pacotes afetados + guards estruturais + isolamento de contrato.

---

## Conteúdo do workflow (para conferência)

```yaml
name: CI

# GU-008 — CI no GitHub Actions com filtro por pacote afetado.
#
# Triggers:
# - push em QUALQUER branch (`branches: ['**']` cobre refs/heads/* e exclui tags):
#   o fluxo de dev deste repo e por branches de feature; cada push recebe o gate.
# - pull_request contra qualquer base (o diff e contra `origin/<base>`).
#
# Filtro de pacotes afetados (`pnpm --filter ...[<base>]`):
# - PR: base = origin/<branch base> (na pratica origin/main).
# - push: base = SHA do commit anterior ao push (`github.event.before`) — o diff cobre
#   exatamente o que o push trouxe, inclusive no proprio main. Sem isso, num push para
#   main o origin/main local ja aponta para o proprio HEAD e o diff ficaria vazio
#   (CI passaria sem rodar nada — armadilha real, evitada).
# - push de branch nova (before = zeros): fallback para origin/main (diff = branch inteira).
# - Com `fetch-depth: 0` o historico completo existe no runner, entao tanto origin/main
#   quanto o SHA de `before` resolvem. PR de fork: o checkout autentica contra o repo
#   base, logo origin/main existe; se algum ref faltar, o pnpm falha de forma VISIVEL
#   (exit != 0), nunca passa em silencio.

on:
  push:
    branches: ['**']
  pull_request:

jobs:
  ci:
    name: Lint / typecheck / test (pacotes afetados)
    runs-on: ubuntu-latest
    steps:
      - name: Checkout com historico completo (base do diff de pacotes)
        uses: actions/checkout@v4
        with:
          fetch-depth: 0

      - name: Instalar pnpm 10.32.1 (pin exato do packageManager)
        uses: pnpm/action-setup@v4
        with:
          version: 10.32.1

      - name: Node 22 + cache do store pnpm (criterio 4)
        uses: actions/setup-node@v4
        with:
          node-version: 22
          cache: pnpm

      # Criterio 5: --frozen-lockfile falha se pnpm-lock.yaml nao bater com os
      # package.json — lockfile desatualizado derruba o CI sem depender de ninguem.
      - name: pnpm install --frozen-lockfile
        run: pnpm install --frozen-lockfile

      - name: Resolver base do diff de pacotes afetados
        id: diff-base
        shell: bash
        run: |
          if [ "${{ github.event_name }}" = "pull_request" ]; then
            BASE="origin/${{ github.event.pull_request.base.ref }}"
          elif [ "${{ github.event.before }}" != "0000000000000000000000000000000000000000" ]; then
            BASE="${{ github.event.before }}"
          else
            BASE="origin/main"
          fi
          echo "base=$BASE" >> "$GITHUB_ENV"
          echo "diff base: $BASE"

      - name: Guardas de estrutura do workspace (sem apps/api; 5 pacotes; workspace:*)
        run: node scripts/check-workspace-guards.mjs

      - name: Lint dos pacotes afetados
        run: pnpm --filter ...[${{ env.base }}] lint

      - name: Typecheck dos pacotes afetados
        run: pnpm --filter ...[${{ env.base }}] typecheck

      - name: Test dos pacotes afetados
        run: pnpm --filter ...[${{ env.base }}] test

  # Criterio 6: o contrato (@gu/schema) compila isolado. Instala-se apenas o subgrafo
  # do schema (--filter @gu/schema... = schema + dependencias), entao qualquer import
  # de outro workspace nao resolve e derruba o typecheck. O script de isolamento
  # reforca no nivel do package.json/tsconfig/src (roda ate sem node_modules).
  schema-isolated:
    name: Schema compila isolado (contrato)
    runs-on: ubuntu-latest
    steps:
      - name: Checkout
        uses: actions/checkout@v4

      - name: Instalar pnpm 10.32.1 (pin exato do packageManager)
        uses: pnpm/action-setup@v4
        with:
          version: 10.32.1

      - name: Node 22 + cache do store pnpm
        uses: actions/setup-node@v4
        with:
          node-version: 22
          cache: pnpm

      - name: Instalar somente o subgrafo de @gu/schema (frozen)
        run: pnpm install --frozen-lockfile --filter @gu/schema...

      - name: Typecheck de @gu/schema isolado
        run: pnpm --filter @gu/schema typecheck

      - name: Checagem de isolamento do contrato (deps, imports, extends)
        run: node scripts/check-schema-isolation.mjs
```

> Validação: `actionlint -verbose` → 0 parse errors, 0 errors, exit 0.
> O step "Resolver base" escreve em `GITHUB_ENV` (multi-linha `>>`), por isso
> `env.base` já existe quando os steps de filtro rodam. O conteúdo acima é
> cópia literal do arquivo no working tree (ainda não commitado).
