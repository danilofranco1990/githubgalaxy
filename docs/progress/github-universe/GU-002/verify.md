# Verify — GU-002 · `packages/schema`: entidades e constantes

## 1. Veredito

**PASS-COM-LACUNA — 7/7 critérios atendidos, 6 de 7 mutações sobreviveram.**

`task.status` permanece `DONE`. Os sete critérios estão cumpridos literalmente, os 16 valores
hex conferem com a fonte, nenhum ADR é violado, o escopo não estourou, nenhum limiar de
classificação vazou para esta task.

O que impede o PASS é mais grave do que a contagem sugere. **Remover a chave `unknown` inteira
de `GALAXY_COLORS` passa `pnpm --filter` e `pnpm -r` com exit 0.** Essa é a distinção que o
`ADR-atribuicao-de-linguagem` trata como semanticamente central — *"uma estrela na galáxia
errada é pior do que uma estrela numa galáxia 'não sei'"*. Ela pode desaparecer do contrato
sem que nada no projeto emita um caractere. Reordenar `COLOR_CLASS` (que é o encoding `u8` do
tile), zerar `TILE_MAGIC`, renomear `Star.devId`, trocar um hex, renomear `BlackHole`: tudo
passa igual.

### Precedência de contexto

⚠️ **Este é o mesmo contexto que executou GU-002.** A skill exige contexto separado. Segunda
vez seguida; a recomendação de rodar em sessão nova continua valendo e não foi seguida.

Mitigação aplicada, e ela é melhor que a de GU-001 num ponto específico:

- Passada adversarial delegada ao `test-engineer` em contexto novo.
- **A lista de mutações NÃO foi fornecida.** No verify de GU-001 as 7 mutações vieram do
  executor, e a própria §9 daquele documento registrou isso como o furo da independência.
  Aqui o brief pediu explicitamente que o agent **desenhasse as próprias** mutações,
  justificasse cada escolha, e buscasse o que a evidência não menciona. As 7 mutações da §4
  são dele.
- As duas conclusões decisivas foram **reproduzidas** por este contexto (§4), não aceitas por
  relato.

O que a mitigação ainda não resolve: quem escolheu *o escopo da auditoria* (os itens A–F do
brief) foi o executor. `/task-review` não rodou antes.

**Follow-ups herdados com `prazo=GU-002`: nenhum.** Verificado por grep — nada era devido nesta
task.

---

## 2. Comandos re-executados do zero

| Comando | Saída | Exit |
|---|---|---|
| `pnpm --filter @gu/schema typecheck` — **o `task.verify` declarado** | `tsc --noEmit`, sem output | 0 |
| `pnpm -r typecheck` | `Scope: 5 of 6`, 5 pacotes `Done` | 0 |
| `pnpm -r test --no-cache` | `Scope: 5 of 6`, **nenhuma linha de execução de teste** | 0 |
| `pnpm lint` | `Command "lint" not found` | **1** |
| `pnpm -r build` | `ERR_PNPM_RECURSIVE_RUN_NO_SCRIPT` | **1** |

**Contagem de testes: zero.** Confirmado por busca de `*.test.ts` / `*.spec.ts` / `vitest*` em
todo o repositório — nenhum arquivo existe. Comparação com a task anterior: GU-001 também
tinha zero. Não há queda de contagem; há ausência de suíte, esperado até GU-003 (TDD).

`pnpm lint` e `pnpm -r build` saem 1 por estado conhecido e deliberado de L0 (script `lint`
não criado de propósito em GU-001; `build` sem implementação em nenhum pacote). Nenhum dos
dois está em `task.verify` de GU-002, então não são FAIL — mas ambos já têm follow-up com
`prazo=GU-008` no verify de GU-001, e continuam abertos.

---

## 3. Vacuidade dos comandos de verify

`task.verify` de GU-002 = `[pnpm --filter @gu/schema typecheck]`. Um comando só.

Esse comando verifica que os dois arquivos são TypeScript válido. Ele **não** verifica que
contenham os valores, os nomes ou as ordens que os critérios exigem.

| # | Critério | Coberto por | Vácuo? |
|---|---|---|---|
| 1 | 6 interfaces nomeadas em `entities.ts` | nada | **Sim, total** |
| 2 | campos exatos de `Star` | nada | **Sim, total** |
| 3 | `GALAXY_COLORS` = 11 do SDD + `unknown` | nada | **Sim, total** |
| 4 | `other` distinto de `unknown` | nada | **Sim, total** |
| 5 | `STAR_COLORS` = 5 `ColorClass` → hex do SDD §3 | `tsc`, só a completude das **chaves** (`Record<ColorClass, string>`) | **Parcial** — valores não |
| 6 | `TILE_MAGIC` / `TILE_SCHEMA_VERSION` | nada | **Sim, total** |
| 7 | tudo exportado no `index.ts` | nada, no estado permanente do repo | **Sim, total** |

**6 de 7 critérios sem verificação automática.** O critério 5 é o único com proteção mecânica
parcial, e ela vem de um efeito colateral da anotação de tipo, não de um comando de verify.

### 🔴 Correção de ênfase na minha própria evidência

O `summary.md` (achado 1) e o `commands.txt` (§2) afirmam:

> Rodei os dois. **Não divergiram** — ambos exit 0. Mas isso é sorte de estado, não solidez do
> comando […] Na primeira task em que eles consumirem o schema de verdade, o `--filter` passa
> verde com o contrato quebrado.

Verdadeiro, e **mais fraco do que a realidade**. A frase sugere que `pnpm -r` é o comando
sólido e `--filter` o frouxo. Medido: para as **6** mutações de conteúdo da §4, `pnpm -r
typecheck` e `pnpm --filter @gu/schema typecheck` deram exatamente o mesmo resultado — exit 0.

Hoje **`pnpm -r` não adiciona proteção nenhuma sobre `--filter`** para mutação de conteúdo do
schema. Confirmado por inspeção direta:

```
packages/pipeline/src/index.ts   export const PACKAGE_NAME = '@gu/pipeline';
packages/universe/src/index.ts   export const PACKAGE_NAME = '@gu/universe';
apps/web/src/index.ts            export const PACKAGE_NAME = 'web';

$ grep -rn "@gu/schema" --include=*.ts packages apps
  (só um comentário dentro do próprio packages/schema/src/index.ts)
```

Zero consumidores importam `@gu/schema`. A recomendação do `CLAUDE.md` (`pnpm -r` em vez de
`--filter`) está certa como política, mas em L0 ela não compra nada — e a minha evidência
tratou o `-r` como se comprasse. Não é claim falsa; é ênfase que induz confiança maior do que
o estado permite. Registrado aqui, não reescrito lá.

---

## 4. Mutação — desenhada pelo verificador, não pelo executor

Sete mutações, escolhidas pelo `test-engineer` sem lista prévia. Todas aplicadas, medidas e
restauradas; árvore final idêntica à baseline, conferida por `diff` byte a byte contra backup
antes de apagá-lo (§7).

| # | Mutação | Por que ele a escolheu | Resultado |
|---|---|---|---|
| A | trocar a ordem de `dwarf_blue`/`dwarf_white` em `COLOR_CLASS` | o comentário do arquivo *promete* que reordenar invalida todo tile publicado; testar se a promessa tem lastro | **SOBREVIVEU** |
| B | `GALAXY_COLORS.JavaScript`: `#f7df1e` → `#f7df1f` | testar se o "16/16 hex conferidos" virou proteção versionada ou foi script de uma vez | **SOBREVIVEU** |
| C | remover a chave `unknown` inteira | é a distinção que o ADR-atribuicao trata como central; deveria gritar mais alto que qualquer outra | **SOBREVIVEU** |
| D | `TILE_MAGIC` → `0x00000000` | valor citado literalmente do ADR-tiles | **SOBREVIVEU** |
| E | renomear `interface BlackHole` | critério 1 exige as 6 interfaces por nome | **SOBREVIVEU** |
| F | remover `export * from './constants.js'` do `index.ts` | reproduzir o critério 7 nos dois estados | **SOBREVIVEU** sem consumidor · **MORTA** com probe real: `TS2305: Module '"@gu/schema"' has no exported member 'TILE_MAGIC'` |
| G | `Star.devId` → `Star.userId` | critério 2 exige o nome do campo | **SOBREVIVEU** |

**6 de 7 sobreviveram.** A única morte exige um arquivo-probe que não existe no repositório.

### Mutação C — reproduzida por este contexto (a mais grave)

```
$ <remove a linha "unknown: '#52525b'," de GALAXY_COLORS>
$ grep -c "52525b" packages/schema/src/constants.ts
  0
$ pnpm --filter @gu/schema typecheck   ->  EXIT=0
$ pnpm -r typecheck                    ->  EXIT=0
```

A galáxia `unknown` é o mecanismo pelo qual o projeto se recusa a adivinhar linguagem. Sem ela
não há para onde mandar um dev cuja atividade inteira caiu em repos não resolvidos — e a
alternativa é o palpite que o ADR existe para proibir. Apagá-la do contrato é silencioso.

Por que compila: `GalaxyLanguage` é `keyof typeof GALAXY_COLORS`, então remover a chave só
encolhe a união. Nada no repositório referencia o literal `'unknown'`, então nada quebra.

### Nota de método do verificador — vale registrar

Antes de declarar "sobreviveu", ele checou se algum consumidor real exercitaria o símbolo
mutado. Não existe nenhum. É por isso que a §3 acima corrige a ênfase da minha evidência:
a diferença entre `--filter` e `-r` é hoje inexistente para este pacote.

---

## 5. Critérios → evidência

| # | Critério | Veredito | Evidência | Mutação que o atinge |
|---|---|---|---|---|
| 1 | 6 interfaces em `entities.ts` | PASS | `grep 'export interface'` → `Star`, `Galaxy`, `Planet`, `Moon`, `Org`, `BlackHole` | E — **sobrevive** |
| 2 | campos de `Star` | PASS | `entities.ts:25-90`; `position` é `Vec3`, `metrics` com os 5 campos | G — **sobrevive** |
| 3 | `GALAXY_COLORS` 11 + `unknown` | PASS | 12 entradas; os 11 hex do SDD §2 conferidos **um a um contra o texto do SDD**, por dois métodos independentes (script do executor + leitura direta do verificador) | B, C — **sobrevivem** |
| 4 | `other` ≠ `unknown` | PASS | `constants.ts:72-73` + JSDoc com a semântica (resolvido-sem-galáxia vs não-resolvido) | C — **sobrevive** |
| 5 | `STAR_COLORS` = 5 `ColorClass` → hex SDD §3 | PASS | 5 entradas, `Readonly<Record<ColorClass, string>>` força as chaves; hex conferidos | B — **sobrevive** (valores não são protegidos) |
| 6 | `TILE_MAGIC` / `TILE_SCHEMA_VERSION` | PASS | idênticos ao ADR-tiles | D — **sobrevive** |
| 7 | tudo exportado no `index.ts` | PASS | verdadeiro **por consumo real**, reproduzido de forma independente pelo verificador com probe próprio | F — sobrevive sem consumidor, morre com probe |

**7/7 atendidos. 6/7 sem proteção contra regressão.**

### Auditoria das claims da evidência

O verificador checou cada afirmação verificável do `summary.md`/`commands.txt` e reproduziu as
duas centrais (16 hex; probe de consumo) com método próprio. Resultado: **nenhuma afirmação
falsa ou exagerada.** Confirmadas como verdadeiras: os 16 hex, a decomposição de endianness
(`47 55 4E 49` MSB-first vs `49 4E 55 47` em disco), o probe de consumo real, a ausência de
limiares, o esboço do plano em `classification.ts`, e o achado sobre a linha 85 do ADR-tiles.

Em GU-001 o verify encontrou uma claim falsa de exit code. Aqui, procurando com a mesma
expectativa, não encontrou nenhuma — só a ênfase excessiva sobre `-r` vs `--filter`, corrigida
na §3.

---

## 6. Conformidade com ADR + sanidade do backlog

A task toca **atribuição de galáxia** e **layout binário de tile** — áreas sensíveis, evidência
de ADR obrigatória.

| ADR | Honrado? | Como |
|---|---|---|
| `ADR-20260728-atribuicao-de-linguagem` | **Na letra, sim; sem proteção mecânica** | `unknown` (`#52525b`) e `other` (`#a1a1aa`) distintos, com a semântica no JSDoc. Mutação C prova que a distinção pode desaparecer sem erro |
| `ADR-20260728-tiles-binarios-octree` | **Na letra, sim; sem proteção mecânica** | `TILE_MAGIC`, `TILE_SCHEMA_VERSION` e a ordem das tuplas conferem literalmente. Mutações A e D provam ausência de guarda |
| `ADR-20260728-hospedagem` | **Sim** | Nenhum tipo pressupõe servidor. O JSDoc de `Star` fala em "carregados sob demanda" sem citar API — honra a emenda, e não copia a linha 85 desatualizada do ADR-tiles |

**Nenhuma seção substituída do SDD foi seguida.** Conferidas especificamente as seções que o
`INDEX.md` marca como substituídas (1, 6-passo-2, 11, 12, 15, 17): nenhuma se reflete no código
desta task. Onde o SDD e um ADR divergem, a implementação seguiu o ADR — o caso concreto é a
entrada `unknown`, que **não** existe no SDD §2 e vem do ADR-atribuicao.

```
$ python -c "<sanidade do backlog>"
deps invalidas: nenhuma
tasks: 76
GU-002 status: DONE
```

---

## 7. Escopo e orçamento

**Escopo: limpo.** Somente `packages/schema/src/{entities.ts,constants.ts,index.ts}`, mais
`work/tasks.yaml`, `work/progress.md` e `docs/progress/github-universe/GU-002/`.

Nada de GU-003/004/005 adiantado: `ls packages/schema/src/` mostra os 3 arquivos e nenhum
`classification.ts`, `tile-codec.ts` ou `manifest.ts`. **Zero limiar numérico** de
classificação (100/500/2000/10000/50/200) — regra inviolável #2 respeitada, conferido por grep
mais amplo que o do executor.

O arquivo-probe temporário que o executor usou em `packages/pipeline` foi revertido, e o
verificador criou e removeu o seu próprio. Baseline e estado final idênticos:

```
 M packages/schema/src/index.ts
 M work/progress.md
 M work/tasks.yaml
?? docs/progress/github-universe/GU-002/commands.txt
?? docs/progress/github-universe/GU-002/summary.md
?? packages/schema/src/constants.ts
?? packages/schema/src/entities.ts
```

**Orçamento: não aplicável.** Arquivo de tipos e constantes. Não toca render, carga de tiles
nem publicação; nenhum fps a medir, nenhuma requisição ao R2, nenhum risco de tile pelo Pages.

---

## 8. Follow-ups

Herdados com `prazo=GU-002`: **nenhum**.

```
- [x] FOLLOWUP prazo=GU-003 sev=ALTO — FECHADO em GU-003 (src/constants.test.ts): teste Vitest versionado comparando GALAXY_COLORS/STAR_COLORS/TILE_MAGIC/TILE_SCHEMA_VERSION com os valores literais do SDD §2/§3 e do ADR-tiles, e assertando a ORDEM de COLOR_CLASS/BRIGHTNESS_CLASS elemento a elemento; fecha as mutacoes A, B, C, D, G, que hoje sobrevivem
- [x] FOLLOWUP prazo=GU-003 sev=ALTO — FECHADO em GU-003 (classification.ts:15): classification.ts deve IMPORTAR ColorClass/BrightnessClass de constants.ts, nunca redeclarar (herdado do summary.md de GU-002; segue em aberto)
- [x] FOLLOWUP prazo=GU-003 sev=MEDIO — FECHADO em GU-003 (src/entities.test.ts, morre no typecheck): assertar a presenca das 6 interfaces e dos nomes de campo de Star por consumo real (um teste que importa e usa os campos), nao por grep; fecha as mutacoes E e G
- [x] FOLLOWUP prazo=GU-004 sev=ALTO — FECHADO em GU-004 (tile-codec.ts:339,347; mapa privado + tupla reordenada mata 3 testes): encodeTile deve consumir COLOR_CLASS/BRIGHTNESS_CLASS por indice do array compartilhado, nunca por enum proprio; e o que transforma a reordenacao da tupla em erro detectavel
- [x] FOLLOWUP prazo=GU-004 sev=ALTO — FECHADO em GU-004 (tile-codec.test.ts, load-bearing: sem ele o flip de endianness em depth/starCount/bboxMin SOBREVIVE): teste de bytes literais do header assertando 49 4E 55 47 em disco; round-trip sozinho SOBREVIVE a inversao de endianness (herdado, segue em aberto)
- [ ] FOLLOWUP prazo=GU-008 sev=MEDIO — o CI precisa de um consumidor real de @gu/schema (ou um teste de tipo dedicado) para que `pnpm -r` passe a valer mais que `--filter`; hoje os dois sao equivalentes para toda mutacao de conteudo
- [ ] FOLLOWUP prazo=oportuno sev=MEDIO — task.verify de GU-002 usa `pnpm --filter`, proibido pelo CLAUDE.md (herdado; a evidencia desta verificacao e mais forte que a original)
- [ ] FOLLOWUP prazo=oportuno sev=BAIXO — registrar no docs/adrs/INDEX.md a supersecao da linha 85 do ADR-tiles (`GET /api/devs/{dev_id}`) pelo ADR-hospedagem, antes de L6/L10 (herdado)
```

Cobrança: `sev=ALTO` com `prazo=GU-003` em aberto na hora de verificar GU-003 ⇒ **FAIL de
GU-003**. São três itens.

---

## 9. O que esta verificação NÃO atesta

- **A independência melhorou, mas não é total.** As mutações foram desenhadas pelo verificador
  em contexto novo — correção direta do furo apontado no verify de GU-001. Mas o **escopo da
  auditoria** (itens A–F do brief) foi escrito pelo executor, e o verify.md que você está
  lendo também. Um verificador que definisse o próprio escopo poderia olhar para outro lugar.
- **Sete mutações, não o espaço todo.** Não foram testadas: `Vec3` com 2 ou 4 elementos,
  mutações individuais em `Planet`/`Moon`/`Org`, remoção de `readonly`, troca de `string | null`
  por `string`.
- **Não sei se estas lacunas *deveriam* ser fechadas por GU-002.** É leitura razoável do
  backlog que L0 entregue tipos e que GU-003 (que traz o Vitest) traga a proteção. O que está
  atestado é o estado: hoje a proteção não existe. Se essa divisão foi intenção do autor do
  `work/tasks.yaml`, não é verificável a partir do backlog.
- **Zero teste executado**, porque não há suíte. Toda afirmação sobre comportamento vem de
  `tsc` e do `pnpm`, não de asserção versionada. Vale para o veredito inteiro.
- **`pnpm install` a frio nunca rodou** — lacuna herdada de GU-001 e não fechada aqui.
- **Uma só plataforma**: Windows 11, Node 22.13.1, pnpm 10.32.1, TypeScript 5.9.3. Resolução de
  `moduleResolution: bundler` com especificador `.js` pode diferir em Linux/CI, que não existe
  (GU-008).
- **Não atesta qualidade de design.** Se `Moon.openCount` agregado é a modelagem certa, se
  `BlackHole.formerGalaxyId` é redundante, se `Galaxy.color: string` deveria ser o literal do
  `GALAXY_COLORS` — nada disso foi julgado. Verificação mede conformidade com critério.
- **Não atesta que os follow-ups serão fechados.** Registra que hoje a proteção não existe.

---

_Verify em 2026-07-29. `task.verify` re-executado, mais `pnpm -r typecheck`,
`pnpm -r test --no-cache`, `pnpm lint`, `pnpm -r build`. Mutações: 7 aplicadas por contexto
independente, 7 restauradas, 2 reproduzidas pelo executor. Árvore final idêntica à baseline._
