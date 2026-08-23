# @gu/config

Configuracao de build compartilhada entre os pacotes do monorepo (GU-001).

## `tsconfig.base.json`

Base TS estrita para todo o projeto (strict, `noUncheckedIndexedAccess`, ES2022,
`moduleResolution: bundler`). Todo pacote consumidor:

1. Declara `"@gu/config": "workspace:*"` em `devDependencies` (criterio de aceite GU-001 #6 —
   dependencia interna via protocolo workspace, nunca semver).
2. Estende a base no `tsconfig.json` do pacote via `"extends": "@gu/config/tsconfig.base.json"`.

### Por que o `extends` usa o nome do pacote, nao caminho relativo

Testado (`tsc --showConfig` em `packages/schema` e `apps/web`, TypeScript 5.9.3): o resolvedor
de `extends` segue o symlink que o pnpm cria em `node_modules/@gu/config` e le o campo
`exports` do `package.json` do pacote (`resolvePackageJsonExports` fica ligado por padrao com
`moduleResolution: bundler`), entao `"@gu/config/tsconfig.base.json"` resolve corretamente e
aplica `strict`, `noUncheckedIndexedAccess` etc. em todos os pacotes, inclusive `apps/web`, que
fica em profundidade de diretorio diferente de `packages/*`.

Por isso o especificador de pacote foi preferido a caminho relativo (`../config/...`): nao
quebra se um pacote mudar de profundidade no workspace, e a dependencia declarada em
`devDependencies` deixa de ser so documentacao — e o mesmo symlink que o `extends` usa.

`packages/config/tsconfig.json` (o tsconfig do proprio pacote `@gu/config`, usado so para o
`typecheck` do seu `src/index.ts` placeholder) e a unica excecao: usa `"./tsconfig.base.json"`
porque estende um arquivo dentro do proprio pacote, sem symlink envolvido.
