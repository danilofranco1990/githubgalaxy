# Verify — GU-003 · classificação estelar (TDD)

## 1. Veredito

**PASS-COM-LACUNA — 7/7 critérios atendidos; 54 dos 75 testes conseguem falhar sob o comando
que a task declara.**

`task.status` permanece `DONE`. Diferente de GU-001 e GU-002, aqui a proteção é real e
mensurável: um stub que substitui o corpo inteiro de `colorClass` mata **21 dos 75** testes,
`brightnessClass` mata 21, `starRadius` mata 5. As 6 mutações que sobreviviam antes de GU-003
morrem todas. Os 3 follow-ups herdados foram fechados de fato, e a fechadura foi conferida por
contexto independente.

O que impede o PASS são duas lacunas na *própria natureza do deliverable* — numa task cujo
produto **é** um conjunto de testes, o modo de falha não é código errado, é teste que não
consegue falhar:

1. **Um teste genuinamente tautológico.** `classification.test.ts:128-133` ("pureza:
   determinismo") é `expect(colorClass(1234)).toBe(colorClass(1234))`. Compara a função com ela
   mesma. **Provei por mutação:** com `colorClass` reescrita para ignorar a entrada e devolver
   sempre `'giant_orange'`, 21 testes morreram — e esse não. Qualquer implementação errada, se
   determinística, passa.
2. **`entities.test.ts` (20 testes) não pode falhar via Vitest, por construção.** `entities.ts`
   é só `interface`/`type`: não tem representação em runtime, o esbuild apaga tudo antes de
   executar. Nenhuma mutação de produção faz esses 20 testes falharem sob
   `pnpm --filter @gu/schema test` — que é exatamente o `task.verify` de GU-003.

A segunda merece precisão para não virar exagero: **`entities.test.ts` não é peso morto.** Ele
entrega proteção real — é o que mata as mutações E e G (renomear `BlackHole`, renomear
`Star.devId`) — só que via `tsc`, não via Vitest. O problema não é o arquivo; é o `task.verify`
não incluir o comando que o torna eficaz.

A evidência do executor já registrou essa lacuna, e com `sev=ALTO`. O que esta verificação
acrescenta é o **tamanho** dela: a evidência a enquadrou como "duas mutações morrem só no
typecheck"; a causa raiz implica **20 testes, 27% da suíte**, não dois casos.

### Precedência de contexto

⚠️ **Quarta vez no mesmo contexto que executou a task.** A skill exige sessão separada e isso
não foi feito. A recomendação continua de pé.

Mitigação, com a melhoria de GU-002 mantida e uma acrescentada:

- Passada adversarial delegada ao `test-engineer` em contexto novo.
- **Sem lista de mutações** (correção do furo de GU-001). As 8 mutações da §4 são dele.
- **Novo:** o brief nomeou o modo de falha específico desta task ("teste que não consegue
  falhar: tautologia, `skip`, arquivo fora do glob, asserção derivada da implementação") e
  pediu a contagem de *quantos testes ele demonstrou capazes de falhar*, por arquivo. Foi o
  que produziu os dois achados acima — nenhum deles estaria numa tabela de mutação comum.
- As duas conclusões decisivas foram reproduzidas por este contexto (§4).

O que não está resolvido: o escopo da auditoria e este documento saem de quem escreveu o
código. `/task-review` não rodou.

**Follow-ups herdados com `prazo=GU-003`:** 3, **todos fechados** e marcados `- [x]` no
`verify.md` de GU-002. O fechamento foi verificado de forma independente, não aceito por relato
(§5). Nenhum `sev=ALTO` vencido em aberto ⇒ a regra de cobrança não dispara FAIL.

---

## 2. Comandos re-executados do zero

| Comando | Saída | Exit |
|---|---|---|
| `pnpm --filter @gu/schema test` — **o `task.verify` declarado** | `Test Files 3 passed (3)` · `Tests 75 passed (75)` | 0 |
| `pnpm -r test --no-cache` | `Scope: 5 of 6` · mesmos 75 | 0 |
| `pnpm -r typecheck` | `Scope: 5 of 6`, 5 pacotes `Done` | 0 |
| `pnpm lint` | `Command "lint" not found` | 1 |
| `pnpm -r build` | `ERR_PNPM_RECURSIVE_RUN_NO_SCRIPT` | 1 |

**Contagem de testes: 75 em 3 arquivos** — `classification.test.ts` 48, `constants.test.ts` 7,
`entities.test.ts` 20. Contados por leitura, não citados da evidência.

Comparação com a task anterior: GU-002 tinha **zero**. Primeira suíte do projeto; não há queda
silenciosa de contagem, e nenhum `skip`/`todo`/`only` foi encontrado.

`pnpm lint` e `pnpm -r build` saem 1 por estado deliberado de L0, já rastreado com
`prazo=GU-008` desde GU-001. Nenhum dos dois está em `task.verify`.

---

## 3. Vacuidade

Aqui o `task.verify` **não** é vazio, ao contrário de GU-002: `pnpm --filter @gu/schema test`
roda o Vitest de verdade contra asserções de valor literal. A vacuidade desta task não está no
comando — está distribuída por arquivo, e é a §4.2.

| # | Critério | Coberto por | Vácuo? |
|---|---|---|---|
| 1 | exporta as 3 funções | `task.verify` (import falharia) | Não |
| 2 | limiares SDD §3 | `task.verify` | Não — stub mata 21 testes |
| 3 | limiares SDD §4 | `task.verify` | Não — stub mata 21 testes |
| 4 | `starRadius` = `Math.sqrt` | `task.verify` | Não — stub mata 5 testes |
| 5 | testes cobrem TODAS as fronteiras | `task.verify` | Não — as 18 fronteiras contadas uma a uma |
| 6 | independência cor × brilho | `task.verify` | Não |
| 7 | funções puras | **grep manual**, documentado no `commands.txt` | **Sim** — o `it` que alega cobrir isso é tautológico |

---

## 4. Mutação

### 4.1 As 8 mutações do verificador

Todas aplicadas, medidas, restauradas. Estado final idêntico à baseline (§7).

| # | Mutação | Por que ele escolheu | Resultado |
|---|---|---|---|
| M1 | `colorClass` → sempre `'dwarf_blue'` | mede sensibilidade agregada, não só de fronteira | **19/75 mortos** |
| M2 | `brightnessClass` → sempre `'V'` | idem | **21/75 mortos** |
| M3 | `starRadius` → sempre `0` | idem | **5/75 mortos** |
| M4 | `colorClass` → sempre `'giant_orange'` (errado, determinístico) | testar se o `it` "pureza" detecta implementação incorreta-porém-determinística | **o teste de pureza SOBREVIVE**; 21 outros morrem |
| M5 | `TILE_SCHEMA_VERSION` `2` → `3` | não citada na evidência (só `TILE_MAGIC` foi) | **MORTA** — `constants.test.ts` |
| M6 | hex do JavaScript (= mutação B de GU-002) | reproduzir do zero | **MORTA** — `constants.test.ts` |
| M7 | remover a chave `unknown` (= C de GU-002) | a mais grave por ADR | **MORTA** em dois comandos: `test`=1 **e** `typecheck`=2 |
| M8 | `Star.devId` → `userId` (= G de GU-002) | achado central da evidência | `test`=**0** (sobrevive) · `typecheck`=2 (morta) |

### 4.2 Testes capazes de falhar, por arquivo

A tabela que os verifies anteriores não produziram:

| Arquivo | Testes | Capazes de falhar via `task.verify` | Observação |
|---|---|---|---|
| `classification.test.ts` | 48 | **47** | a exceção é o bloco "pureza: determinismo" |
| `constants.test.ts` | 7 | **7** | `toEqual` contra literal completo; M5/M6/M7 confirmam |
| `entities.test.ts` | 20 | **0** | tipos não têm runtime; protegido só por `pnpm -r typecheck` |
| **Total** | **75** | **54 (72%)** | 21 dependem do `typecheck` ou de nada |

### 4.3 A tautologia — reproduzida por este contexto

```
$ <colorClass reescrita para ignorar a entrada e retornar sempre 'giant_orange'>
$ pnpm --filter @gu/schema test --no-cache
  Tests  21 failed | 54 passed (75)
  ^ o bloco "pureza: determinismo" NAO esta entre os 21 que falharam
```

O teste é:

```ts
expect(colorClass(1234)).toBe(colorClass(1234));
expect(brightnessClass(42)).toBe(brightnessClass(42));
expect(starRadius(81)).toBe(starRadius(81));
```

Ele só detectaria **não-determinismo**, que é inalcançável numa função sem estado, sem I/O e
sem `Date`/`Math.random` — precisamente as propriedades que já foram verificadas por grep. Não
retira cobertura de ninguém (os 74 outros asseguram os valores por literal), mas é um `it` que
não pode falhar dentro de uma task cujo deliverable é a suíte.

### 4.4 `entities.test.ts` — confirmado por inspeção das asserções

As 50 asserções do arquivo leem campos de objetos que o **próprio teste** constrói:
`expect(star.devId).toBe(42)` onde `star` é um literal declarado ali. Nenhum código de produção
é executado. O valor do arquivo é inteiramente no nível de tipo — e por isso real:

```
$ <renomeia Star.devId para userId>
$ pnpm --filter @gu/schema test     EXIT=0     <- task.verify passa
$ pnpm -r typecheck
  src/entities.test.ts(25,5):  error TS2353: ... 'devId' does not exist in type 'Star'
  src/entities.test.ts(43,17): error TS2339: Property 'devId' does not exist on type 'Star'
```

---

## 5. Critérios → evidência

| # | Critério | Veredito | Evidência |
|---|---|---|---|
| 1 | exporta `colorClass`, `brightnessClass`, `starRadius` | PASS | `classification.ts:30,50,66`; re-export em `index.ts` |
| 2 | limiares do SDD §3 | PASS | `classification.ts:31-35`, batidos contra `github_universe_sdd.md:82-88` por leitura direta do SDD (dois contextos independentes). M1 mata 19 testes |
| 3 | limiares do SDD §4 | PASS | `classification.ts:51-56` vs `github_universe_sdd.md:98-105`. M2 mata 21 testes |
| 4 | `starRadius` = `Math.sqrt` | PASS | `classification.ts:67`. M3 mata 5 testes |
| 5 | testes cobrem **TODAS** as fronteiras | PASS | as 8 de cor (99/100, 499/500, 1999/2000, 9999/10000) e as 10 de brilho (0/1, 9/10, 49/50, 199/200, 499/500) contadas par a par contra o SDD, pelos dois contextos |
| 6 | independência | PASS | `classification.test.ts:106-110`, literal; o `it` seguinte cobre o exemplo inverso do SDD |
| 7 | funções puras | **PASS com lacuna** | Verdadeiro: zero `Date.`, `Math.random`, `fetch`, I/O — só `Math.sqrt`. Mas verificado por **grep**, não por teste; o `it` de pureza é tautológico (§4.3) |

**7/7 atendidos.**

### Fechamento dos 3 follow-ups herdados — verificado, não aceito por relato

| # | Obrigação (`prazo=GU-003`) | Fechada por | Conferida por |
|---|---|---|---|
| i | `classification.ts` importar `ColorClass`/`BrightnessClass`, não redeclarar | `classification.ts:15` | leitura + ausência de redeclaração |
| ii | teste versionado dos valores **e da ordem** das tuplas | `constants.test.ts` | M5, M6, M7 reproduzidas do zero pelo verificador |
| iii | assertar as 6 interfaces e campos de `Star` por consumo real | `entities.test.ts` | M8 reproduzida do zero; morre no `typecheck` |

### Auditoria das claims da evidência

Reproduzidas de forma independente e **confirmadas**: as 6 mutações de GU-002 morrem, e por
qual comando cada uma; `Star.devId` renomeado passa o `task.verify` com exit 0; `entities.test.ts`
está no `include` e é exercitado pelo `tsc` (`tsc --listFiles` + mutação); os valores medidos de
`NaN`/negativo/`Infinity`; a pureza das funções; o escopo limpo; um único arquivo de produção
com limiares.

**Nenhuma afirmação falsa.** Um enquadramento subestimado (a lacuna do `typecheck` é de 20
testes, não de 2) e um achado que a evidência não menciona (a tautologia). Em GU-001 havia uma
claim falsa de exit code; em GU-002, ênfase inflada; aqui, subestimação de tamanho.

---

## 6. ADR, SDD, escopo, orçamento

**Nenhum ADR governa os limiares de `colorClass`/`brightnessClass`.** O `INDEX.md` não lista as
Seções 3 e 4 entre as substituídas, e o `CLAUDE.md` as declara explicitamente como "continua
valido". A fonte correta é o SDD §3/§4, e é dela que os números vieram — conferido lendo o SDD.

`ADR-tiles` incide indiretamente (a ordem das tuplas é o encoding `u8`) e é honrado:
`classification.ts` decide o limiar e nunca a tupla, que segue morando em `constants.ts`.

**Regra inviolável #2 respeitada.** `grep` pelos números de limiar em `.ts` de produção retorna
**somente** `classification.ts`. Nos arquivos de teste eles são valores esperados — o
verificador independente concordou explicitamente com essa distinção: o teste fixa o número
contra a fonte, não reimplementa a decisão.

**Escopo limpo:** só `packages/schema/*` e `pnpm-lock.yaml`, mais `work/` e `docs/progress/`.
Nada em `pipeline`, `universe` ou `apps/web`.

```
$ python -c "<sanidade do backlog>"
deps invalidas: nenhuma
tasks: 76
```

**Orçamento: não aplicável.** Funções puras; não toca render, tiles nem publicação.

### Nota de método do verificador

O `test-engineer` reportou que `python` não resolvia no ambiente dele e validou a sanidade do
backlog por `grep`/leitura do YAML. Rodei o script Python original neste contexto (saída
acima), então o fato está coberto — mas registro a divergência de ambiente porque ela afeta
qual evidência é reexecutável por quem.

---

## 7. Follow-ups

Herdados com `prazo=GU-003`: 3, **todos fechados** (marcados `- [x]` no verify de GU-002).

```
- [ ] FOLLOWUP prazo=GU-008 sev=ALTO — CI precisa rodar `pnpm -r typecheck` como passo separado e obrigatorio. REFORCO desta verificacao: a lacuna nao e de 2 mutacoes, e de 20 testes (27% da suite). entities.ts nao tem representacao em runtime, entao NENHUM dos 20 testes de entities.test.ts pode falhar via `pnpm --filter @gu/schema test`. Teste que fecha: job de CI que falhe se o typecheck nao rodar antes do merge
- [ ] FOLLOWUP prazo=oportuno sev=BAIXO — o bloco "pureza: determinismo" (classification.test.ts:128-133) e tautologico: `expect(colorClass(1234)).toBe(colorClass(1234))` sobrevive a uma implementacao errada-mas-deterministica (M4 provou). Ou reescrever para exercitar nao-determinismo de fato, ou remover o `it` e deixar a claim de pureza apenas no grep documentado — o que nao se deve fazer e manter um teste que nao pode falhar numa suite que se apresenta como protecao
- [ ] FOLLOWUP prazo=oportuno sev=MEDIO — task.verify das tasks de packages/schema deveria declarar `pnpm -r typecheck` explicitamente, nao so o comando de teste; a lacuna e estrutural (arquivo de tipos puros nao tem runtime) e se repete em GU-004/GU-005
- [ ] FOLLOWUP prazo=GU-303 sev=MEDIO — colorClass(NaN) retorna supergiant_red enquanto brightnessClass(NaN) retorna V; um commitsTotal corrompido produz uma das estrelas mais visiveis do universo. Nenhuma validacao foi adicionada (o spec nao pede). Teste que fecha: assercao no agregador de que commitsTotal e inteiro >= 0 antes da classificacao (herdado do summary de GU-003)
- [x] FOLLOWUP prazo=GU-004 sev=ALTO — FECHADO em GU-004 (load-bearing, nao redundante): teste de bytes literais do header assertando 49 4E 55 47 em disco (herdado de GU-002, em aberto)
- [x] FOLLOWUP prazo=GU-004 sev=ALTO — FECHADO em GU-004 (por indexOf na tupla compartilhada): encodeTile deve consumir COLOR_CLASS/BRIGHTNESS_CLASS por indice do array compartilhado, nunca enum proprio (herdado de GU-002, em aberto)
```

---

## 8. O que esta verificação NÃO atesta

- **Quarta verificação no contexto do executor.** As mutações vieram de fora e o modo de falha
  foi nomeado no brief — mas quem escolheu *o que auditar* e quem escreveu este documento é
  quem escreveu o código. O viés que resta é de enquadramento, não de medição.
- **Coverage não foi medido.** Nenhuma ferramenta de cobertura instalada. "54 de 75 testes
  capazes de falhar" é uma medida de poder de detecção, não de linhas ou branches exercitadas.
  As duas coisas não se substituem.
- **O verificador não refez as 4 mutações de operador** (`< 2000` → `<= 2000` etc.) do executor;
  usou stubs de função inteira, estritamente mais agressivos, mais 3 reproduções pontuais. As
  mutações de operador foram reproduzidas por este contexto na execução, não nesta passada.
- **Não sei se as duas lacunas foram descuido ou escolha.** Mede-se o estado, não a intenção.
- **`pnpm install` a frio nunca rodou** — lacuna herdada de GU-001, aberta em três tasks.
- **Uma só plataforma:** Windows 11, Node 22.13.1, pnpm 10.32.1, TS 5.9.3, Vitest 4.1.x. **CI
  real não existe** (GU-008) — e é justamente o CI que carregaria os 20 testes de
  `entities.test.ts`, então a proteção mais estrutural desta task está hoje sem executor
  automático.
- **Não atesta comportamento sob entrada real.** As funções foram exercitadas com literais
  escolhidos; nenhum dado do GH Archive passou por elas ainda.
- **Não avalia se os limiares do SDD são bons** — só que são os do SDD. Se a Seção 3 estiver
  errada, esta task reproduz o erro fielmente e os testes o protegem.

---

_Verify em 2026-07-29. Comandos: `task.verify`, `pnpm -r test --no-cache`, `pnpm -r typecheck`,
`pnpm lint`, `pnpm -r build`. Mutações: 8 aplicadas por contexto independente + 1 reproduzida
por este contexto (a tautologia). Todas restauradas; árvore final idêntica à baseline._
