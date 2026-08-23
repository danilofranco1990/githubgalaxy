# GU-003 — `packages/schema`: funções puras de classificação estelar (TDD)

- **Agent**: `data-engineer` (declarado em `task.agent`)
- **Executado em**: 2026-07-29
- **Camada**: L0
- **DependsOn**: GU-002 (`DONE`)

## O que foi feito

`classification.ts` com as três funções puras, mais **três** arquivos de teste e o Vitest
instalado — esta é a primeira task do projeto com suíte.

| Arquivo | Papel |
|---|---|
| `src/classification.ts` | `colorClass`, `brightnessClass`, `starRadius` |
| `src/classification.test.ts` | fronteiras do SDD §3/§4, independência, pureza |
| `src/constants.test.ts` | **fecha follow-up ALTO**: valores e ORDEM de `constants.ts` |
| `src/entities.test.ts` | **fecha follow-up**: as 6 interfaces por consumo real |
| `vitest.config.ts`, `package.json` | Vitest 4.1.x + script `test` |

**75 testes em 3 arquivos, todos verdes.**

## Por quê

O `riskNote` da task é o resumo exato: *"erro de fronteira aqui reclassifica milhões de
estrelas de uma vez"*. `colorClass` é chamada uma vez por dev sobre ~30M devs; um `<` que
devia ser `<=` move uma faixa inteira de pessoas para a classe errada, e o resultado é um
universo plausível e errado — não um crash.

Por isso a evidência que importa aqui não é "os testes passam". É **os testes conseguem
falhar**, medido em §"Mutação" abaixo.

## Não-objetivos (deliberados)

| Fora de escopo | Onde entra |
|---|---|
| `tile-codec.ts` — `encodeTile`/`decodeTile` | GU-004 |
| `manifest.ts` — Zod | GU-005 |
| Validação de entrada (negativo, `NaN`) | **ninguém ainda** — ver §"Fora do domínio" |
| Coverage, UI do Vitest, jsdom | não instalados; nada nesta task usa |

## Critério → evidência

| # | Critério | Veredito | Evidência |
|---|---|---|---|
| 1 | exporta `colorClass`, `brightnessClass`, `starRadius` | PASS | `classification.ts:30,50,66`, re-exportadas no `index.ts` |
| 2 | limiares do SDD §3 | PASS | `classification.ts:31-35`. Fronteiras 99/100, 499/500, 1999/2000, 9999/10000 testadas — e **mutação própria** `< 2000` → `<= 2000` mata o teste |
| 3 | limiares do SDD §4 | PASS | `classification.ts:51-56`. Fronteiras 0/1, 9/10, 49/50, 199/200, 499/500 testadas — mutação `>= 200` → `> 200` mata o teste |
| 4 | `starRadius` = `Math.sqrt(commitsTotal)` | PASS | `classification.ts:67`, uma linha |
| 5 | testes cobrem **TODAS** as fronteiras | PASS | Conferido por grep, valor a valor: as 8 de cor e as 10 de brilho, todas presentes — `commands.txt` §4 |
| 6 | independência: `colorClass(10000)==='supergiant_red'` com `brightnessClass(0)==='V'` | PASS | `classification.test.ts:106-110`, literal. O teste seguinte cobre o exemplo inverso do SDD (anã azul em supernova) |
| 7 | funções puras | PASS | grep por `Date.`, `Math.random`, `require(`, `fetch(`, `process.`, I/O → zero. Único built-in é `Math.sqrt` |

**7/7.**

## TDD: os testes falharam antes

Saída RED, antes de `classification.ts` existir:

```
FAIL  src/classification.test.ts
Error: Cannot find module './classification.js'
Test Files  1 failed | 2 passed (3)
```

`constants.test.ts` e `entities.test.ts` já passavam nesse ponto — eles testam código de
GU-002, que já existia. Só `classification.test.ts` falhou, e falhou por ausência do módulo.

Depois da implementação: `Test Files 3 passed (3) · Tests 75 passed (75)`.

## Mutação — os testes de fronteira têm dente

Um teste de fronteira que sobrevive à mudança do limiar que ele deveria proteger é ruído.
Quatro mutações, duas do executor e **duas escolhidas por este contexto de propósito mais
sutis** (off-by-one no operador, não no número — o erro que um teste frouxo deixaria passar):

| Mutação | Resultado |
|---|---|
| `colorClass`: `500` → `501` | **MORTA** — `expected 'dwarf_white' to be 'giant_yellow'` |
| `brightnessClass`: `10` → `11` | **MORTA** — `expected 'IV' to be 'III'` |
| `colorClass`: `< 2000` → `<= 2000` | **MORTA** — `fronteira 1999/2000: giant_yellow -> giant_orange`, `expected 'giant_yellow' to be 'giant_orange'` |
| `brightnessClass`: `>= 200` → `> 200` | **MORTA** — `fronteira 199/200: II -> Ib`, `expected 'II' to be 'Ib'` |

Todas restauradas, 75/75 verde de novo.

## As 6 mutações que sobreviveram em GU-002 agora morrem

Esta é a obrigação principal da task depois dos seus próprios critérios. O `/verify-task` de
GU-002 registrou 6 mutações sobreviventes e três follow-ups com `prazo=GU-003`. Reexecutei
**as 6 mutações originais** contra o estado pós-GU-003:

| Mutação (verify de GU-002) | Antes | Agora | Morta por |
|---|---|---|---|
| A — reordenar `COLOR_CLASS` | SOBREVIVIA | **MORTA** | `constants.test.ts` (`toEqual` de array literal) |
| B — trocar hex do JavaScript | SOBREVIVIA | **MORTA** | `constants.test.ts` |
| C — remover a chave `unknown` | SOBREVIVIA | **MORTA** | `constants.test.ts` **e** `typecheck` |
| D — `TILE_MAGIC` → `0x0` | SOBREVIVIA | **MORTA** | `constants.test.ts` |
| E — renomear `interface BlackHole` | SOBREVIVIA | **MORTA** | `typecheck` (só) |
| G — renomear `Star.devId` | SOBREVIVIA | **MORTA** | `typecheck` (só) |

A mutação C — remover a galáxia `unknown`, apontada no verify de GU-002 como a mais grave
porque é o mecanismo pelo qual o projeto se recusa a adivinhar linguagem — agora falha por
dois caminhos independentes.

### 🔴 O detalhe que muda a leitura: E e G morrem só no `typecheck`

```
$ <renomeia Star.devId para userId>
$ pnpm --filter @gu/schema test        EXIT=0    <- task.verify NAO pega
$ pnpm -r typecheck
  src/entities.test.ts(25,5): error TS2353: ... 'devId' does not exist in type 'Star'
  src/entities.test.ts(43,17): error TS2339: Property 'devId' does not exist on type 'Star'
```

`task.verify` de GU-003 é `pnpm --filter @gu/schema test` — **só o Vitest**. E o Vitest
transpila com esbuild e não roda o type-checker, armadilha nº1 registrada no `CLAUDE.md`.

Então a proteção que fecha o follow-up (iii) é real, mas é **carregada por um comando que não
está em `task.verify`**. Rodar só o que a task declara deixa passar o renome de um campo do
contrato de três pacotes. `pnpm -r typecheck` não é passo opcional aqui: é metade da defesa.

## Follow-ups herdados — fechados

Todos os três com `prazo=GU-003`, marcados `- [x]` no `verify.md` de GU-002:

| # | Obrigação | Como foi fechada |
|---|---|---|
| i | `classification.ts` deve **importar** `ColorClass`/`BrightnessClass`, nunca redeclarar | `classification.ts:15` — `import type { BrightnessClass, ColorClass } from './constants.js'`. Zero redeclaração |
| ii | teste versionado dos valores **e da ordem** das tuplas | `constants.test.ts` com `toEqual` de literal completo. Mutações A, B, C, D agora morrem |
| iii | assertar as 6 interfaces e os campos de `Star` por consumo real | `entities.test.ts` constrói e lê um objeto de cada interface. Mutações E e G morrem — **no `typecheck`** |

## Decisões não óbvias

**Vitest por pacote, não na raiz.** Segue o padrão que GU-001 já estabeleceu (`typescript` é
devDependency de cada pacote, não só da raiz), evita phantom dependency sob o node-linker do
pnpm, e não obriga os quatro pacotes sem teste a carregar o Vitest. Custo: quando outro
pacote precisar de teste, repete a devDependency.

**Os limiares aparecem nos testes como valores esperados.** Isso não viola a regra inviolável
#2 (uma fonte de verdade para limiares): o teste existe justamente para fixar os números
contra a fonte. O que a regra proíbe é reimplementar a **decisão** em SQL ou shader.
`classification.ts` é o único arquivo de produção com esses números.

**`entities.test.ts` depende de estar no `include` do `tsconfig.json`.** Se ficasse fora, o
`tsc` não o veria e as mutações E e G voltariam a sobreviver — o arquivo pareceria proteger
sem proteger. Confirmado por `tsc --noEmit --listFiles`, que lista os três `.test.ts`, e por
mutação (renomear o campo produz `TS2339` apontando para `entities.test.ts`).

## Fora do domínio do spec — medido, não inventado

O SDD não define comportamento para entrada negativa, `NaN`, `Infinity` ou não-inteiro. **Não
foi adicionada validação que o spec não pede.** O comportamento atual foi medido, testado e
documentado no JSDoc:

| Entrada | `colorClass` | `brightnessClass` | `starRadius` |
|---|---|---|---|
| negativo (`-5`) | `dwarf_blue` | `V` | `NaN` |
| `NaN` | `supergiant_red` | `V` | `NaN` |
| `Infinity` | `supergiant_red` | `Ia` | `Infinity` |
| não-inteiro (`99.9`) | sem arredondamento | sem arredondamento | — |

**`colorClass(NaN)` → `supergiant_red` é a que merece atenção.** Toda comparação `<` com
`NaN` é falsa, então `NaN` escapa por todos os ramos e cai no `return` final. Um dev com
`commitsTotal` corrompido não vira anã azul discreta: vira supergigante vermelha, uma das
maiores e mais visíveis do universo. Assimetria silenciosa — `brightnessClass(NaN)` cai em
`V`, o extremo oposto.

Não é bug desta task: nenhum critério pede validação, e adicionar guarda aqui seria inventar
spec. Mas é decisão implícita que alguém encontra em produção, então vai para follow-up com
prazo na task que popula esses campos.

## Follow-ups

```
- [ ] FOLLOWUP prazo=GU-303 sev=MEDIO — decidir onde `NaN`/negativo em commitsTotal e barrado antes de chegar a colorClass: colorClass(NaN) retorna supergiant_red (toda comparacao `<` com NaN e falsa), entao um valor corrompido produz uma das estrelas mais visiveis do universo, nao um outlier discreto. Teste que fecha: assercao no agregador de que commitsTotal e inteiro >= 0 antes da classificacao
- [ ] FOLLOWUP prazo=GU-008 sev=ALTO — o CI precisa rodar `pnpm -r typecheck` como passo separado de `pnpm -r test`: medido nesta task que renomear `Star.devId` passa `pnpm --filter @gu/schema test` com exit 0 e so morre no typecheck. Metade da protecao do contrato esta fora do task.verify
- [x] FOLLOWUP prazo=GU-004 (FECHADO em GU-004; ver GU-004/verify.md §8) sev=ALTO — teste de bytes literais do header do tile assertando 49 4E 55 47 em disco; round-trip sozinho SOBREVIVE a inversao de endianness (herdado de GU-002, segue em aberto)
- [x] FOLLOWUP prazo=GU-004 (FECHADO em GU-004; ver GU-004/verify.md §8) sev=ALTO — encodeTile deve consumir COLOR_CLASS/BRIGHTNESS_CLASS por indice do array compartilhado, nunca por enum proprio (herdado de GU-002, segue em aberto)
- [ ] FOLLOWUP prazo=oportuno sev=MEDIO — task.verify de GU-003 usa `pnpm --filter ... test`, que o CLAUDE.md proibe e que aqui e demonstravelmente insuficiente (nao pega E nem G)
```

Fechados nesta task: os 3 com `prazo=GU-003` (marcados `- [x]` no verify de GU-002).

## Arquivos

```
packages/schema/src/classification.ts        (novo)
packages/schema/src/classification.test.ts   (novo)
packages/schema/src/constants.test.ts        (novo — fecha follow-up ALTO)
packages/schema/src/entities.test.ts         (novo — fecha follow-up)
packages/schema/vitest.config.ts             (novo)
packages/schema/package.json                 (alterado — vitest + script test)
packages/schema/src/index.ts                 (alterado — re-exporta classification)
pnpm-lock.yaml                               (alterado — efeito do pnpm add)
```

`entities.ts` e `constants.ts` **não** foram tocados — são GU-002, já verificados e commitados.

## Desbloqueia

GU-004 (codec binário), GU-005 (manifest Zod), GU-006 (tiles sintéticos), e GU-401
(classificação em massa, que consome estas funções sem reimplementar os limiares).
