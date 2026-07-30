# Verify — GU-004 · codec binário de tile (`encodeTile` / `decodeTile`)

## 1. Veredito

**PASS-COM-LACUNA — 7/7 critérios de aceite atendidos; 3 lacunas de cobertura medidas, nenhuma
delas defeito do código atual.**

`task.status` permanece `DONE`.

O codec está correto. 24 mutações independentes não encontraram um único defeito de
implementação: offsets, endianness do corpo, ordem dos arrays, zero-cópia e os quatro erros
nomeados morrem todos quando quebrados. Os dois follow-ups `sev=ALTO` herdados de `GU-002`
fecharam de fato, e o de bytes literais fechou **com margem** — não é redundante, é a única
guarda de quatro campos do header.

As três lacunas são **buracos de rede**, não bugs: coisas que o código faz certo hoje e que
nenhum teste impediria de dar errado amanhã.

### Precedência de contexto — declaração obrigatória

⚠️ **O contexto que executou `GU-004` é o mesmo que está escrevendo este verify.** A skill exige
sessão separada. Mitigação aplicada: a mutação adversarial foi **delegada a um agent
`test-engineer` de contexto independente**, com instrução explícita de desenhar as próprias
mutações e de tratar a evidência do executor como alegação a refutar — não como fato.

Os três achados que mudam a leitura (§7) **vieram do verificador independente, não de mim**, e
eu os reproduzi por conta própria antes de registrá-los. Isso não neutraliza o viés: eu ainda
escolhi o brief, e um achado que nenhum de nós dois imaginou continua invisível. Quinta task
seguida nesta condição — o padrão já é estrutural.

`/task-review` não rodou antes desta verificação.

## 2. Comandos re-executados

| Comando | Resultado |
|---|---|
| `pnpm -r typecheck` | **0 erros**, 5 de 6 projetos (config, schema, pipeline, universe, web) |
| `pnpm -r test --no-cache` | **140 passed (140)**, 4 arquivos |
| `pnpm --filter @gu/schema test` (o `task.verify`) | 140 passed (140) |
| `pnpm lint` | ❌ **`Command "lint" not found`** |

**Contagem por pacote:** só `packages/schema` tem testes. 140 = 75 herdados de `GU-003` + 65 de
`GU-004`. Nenhuma queda silenciosa; nenhum arquivo saiu do glob.

`pnpm lint` não existe em lugar nenhum do monorepo — nenhum `package.json` declara o script.
**Não é regressão de `GU-004`**: lint/CI é `GU-008`, ainda `TODO`. Registrado como follow-up,
não como falha desta task.

## 3. Vacuidade dos comandos de verify

`task.verify` de `GU-004` é **um único comando**: `pnpm --filter @gu/schema test`. Não há `grep`
na lista, então a tabela padrão de padrão/ocorrência não se aplica. O que se aplica — e é
achado — são as duas armadilhas conhecidas:

| Armadilha | Medição |
|---|---|
| `--filter` esconde quebra de contrato | Hoje **inócuo**: `pipeline`, `universe` e `web` não importam `tile-codec` (grep = 0). `-r` e `--filter` são equivalentes para toda mutação de conteúdo. Follow-up `prazo=GU-008` já aberto em `GU-002`, segue válido |
| `vitest` é cego a tipos | ❌ **NÃO é inócuo, e foi medido.** Ver A4 em §7 |

O `task.verify` **não inclui `pnpm -r typecheck`**. Isso já seria achado por si; o verificador
mediu o tamanho do buraco em vez de só apontá-lo (A4).

## 4. Mutação

24 mutações desenhadas pelo verificador independente, todas aplicadas e revertidas. As duas
alegadas pelo executor foram reproduzidas e os números **conferem exatamente**.

### Mortas (21) — resumo por critério

| Mutação | Critério | Resultado |
|---|---|---|
| `LITTLE_ENDIAN true→false` | 4 | **MORTA — 16** (nº do executor confirmado) |
| offset `galaxyId` `16n→17n` | 1, 3 | **MORTA — 21** (confirmado) |
| flip endianness só no `magic` | 4 | MORTA — 3 |
| flip só no `starCount` | 4 | MORTA — **1** (só o teste de bytes literais) |
| flip só no `bboxMin` | 4 | MORTA — **1** (idem) |
| flip só no `depth` | 4 | MORTA — **1** (idem) |
| troca `metricRecent`↔`metricImpact` | 3 | MORTA — 4 |
| troca `colorClass`↔`brightnessClass` | 3 | MORTA — 12 |
| troca `position[1]`↔`position[2]` | 3 | MORTA — 4 |
| off-by-one no `starCount` do header | 3 | MORTA (aborta o arquivo, exit 1) |
| `reserved` gravado como `1` | 2 | MORTA — 2 |
| `decodeTile` copia UM array (`.slice()`) | **6** | MORTA — 2 |
| `TILE_BYTES_PER_STAR 36→34` | 7 | MORTA (exit 1) |
| `TILE_BYTES_PER_STAR 36→40` | 7 | MORTA — 10 |
| `tileByteLength +1` | 7 | MORTA — 10 |
| remove guarda `BAD_MAGIC` | 5 | MORTA — 2 |
| remove guarda `SCHEMA_VERSION_MISMATCH` | 5 | MORTA — 2 |
| remove guarda `BUFFER_LENGTH_MISMATCH` | 5 | MORTA — 3 |
| remove guarda `BUFFER_TOO_SHORT` | 5 | MORTA — 1 |
| `bboxMax` 24→26 | 1, 2 | MORTA — 3 |
| mapa privado + `COLOR_CLASS` reordenada | follow-up #1 | MORTA — 3 |

### Sobreviventes (3) — reproduzidas por mim, uma a uma

| Mutação | Critério / regra | Resultado |
|---|---|---|
| **`reserved` gravado sem o flag de endianness** | 4 | 🔴 **SOBREVIVE — 140/140 + tsc verde** |
| **`encodeTile` faz `stars.slice(0, 8192)`** | **regra inviolável #6** | 🔴 **SOBREVIVE — 140/140 + tsc verde** |
| **`COLOR_CLASS` reordenada, codec intacto** | contrato binário `u8` | 🔴 **65/65 de `tile-codec.test.ts` VERDES** |
| `COLOR_CLASS.indexOf` → mapa privado, mesma ordem | follow-up #1 | SOBREVIVE — esperado e correto (é equivalente) |
| tipo-only: `DecodedTile.devId: Uint32Array→Uint16Array` | 6 | SOBREVIVE ao vitest; morre **só** em `tsc` |

Árvore restaurada e conferida após cada mutação: `git status --porcelain` vazio,
`git diff --quiet` = 0, `HEAD` = `403614e` inalterado.

## 5. Critérios de aceite → evidência

| # | Critério | Veredito | Evidência |
|---|---|---|---|
| 1 | `tile-codec.ts` implementa o layout do ADR | **PASS** | offsets conferidos campo a campo contra a errata (§6); mutação de offset e de troca de arrays morrem |
| 2 | Header de 40 bytes | **PASS** | `tile-codec.ts:88-96`; `bboxMax 24→26` morre em 3; `reserved=1` morre em 2 |
| 3 | Corpo em SoA na ordem do ADR | **PASS** | `tile-codec.ts:125-136`; trocar dois arrays de mesmo tamanho morre em 4 e em 12 — o round-trip **não** é cego aqui |
| 4 | Little-endian explícito em todo DataView | **PASS-COM-LACUNA** | Código: todos os acessos passam a constante. Teste: flip global morre em 16, flip isolado em `depth`/`starCount`/`bboxMin` morre em 1 cada — mas `reserved` sem flag **sobrevive** (A1) |
| 5 | Erro nomeado para magic/schemaVersion | **PASS** | 4 guardas, cada uma morre ao ser removida (2/2/3/1). `TileDecodeError` com `code` distinto |
| 6 | Views sem cópia sobre o buffer original | **PASS-COM-LACUNA** | `.slice()` em um só array morre em 2. Mas metade do critério é contrato de tipo e vive fora do `task.verify` (A4) |
| 7 | `byteLength === 40 + N*36` | **PASS** | 3 mutações independentes de tamanho morrem (10, 10, exit 1) |

Nenhum critério ficou sem verificação. Os dois `PASS-COM-LACUNA` têm o código **correto** — a
lacuna é a rede que o protege.

## 6. Conformidade com ADR

**Área sensível: layout binário de tile.** Evidência de ADR é obrigatória e existe.

| | ADR/errata | Código | |
|---|---|---|---|
| magic u32 | 0 | 0 | ✅ |
| schemaVersion u16 | 4 | 4 | ✅ |
| depth u16 | 6 | 6 | ✅ |
| starCount u32 | 8 | 8 | ✅ |
| bboxMin f32×3 | 12 | 12 | ✅ |
| bboxMax f32×3 | 24 | 24 | ✅ |
| reserved u32 | 36 | 36 | ✅ |
| corpo, 9 arrays | 40 · +12N · +16N · +18N · +19N · +20N · +24N · +28N · +32N | idêntico | ✅ |

Semântica dos códigos `u8` (0=`dwarf_blue`…4=`supergiant_red`; 0=`Ia`…5=`V`) bate com as tuplas
de `constants.ts`. `TILE_SCHEMA_VERSION = 2` bate com `schema_version 2` do ADR.

**A implementação honra `ADR-20260728-tiles-binarios-octree` corrigido por
`ADR-20260729-errata-tamanho-do-tile`** — não segue o SDD §12, que o `INDEX.md` marca como
obsoleto. ✅

**`TILE_SCHEMA_VERSION` deveria ter sido bumpado? Não** — e o verificador independente
adicionou a razão que a errata só insinuava: os totais "32/34" **nunca foram implementáveis**
contra a lista de campos do próprio ADR, logo nenhum tile jamais existiu no layout antigo.
Não há artefato a invalidar. `GU-004` é o primeiro codec.

Os números antigos permanecem em `ADR-20260728-...:57,79` — **correto**: ADR `ACCEPTED` é
imutável e a errata é a emenda. Busca por resíduo nos arquivos vivos: zero.

**Sanidade do backlog:** `deps invalidas: nenhuma` · `tasks: 76`.

**Escopo:** `git show --stat HEAD` — a task tocou `CLAUDE.md`, `README.md`,
`graphics-engineer.md` e o `acceptance` de `GU-602` (task futura). Diffs conferidos: são
**exclusivamente** a troca numérica 34→36, sancionada pela errata que o owner aceitou. Código
de `GU-002`/`GU-003` intacto (`constants.ts`, `classification.ts`, `entities.ts` sem diff;
`index.ts` só ganhou o `export`). **Escopo limpo** — com a ressalva de que alterar `CLAUDE.md` a
partir de uma execução de task só se sustenta com ADR aceito pelo owner, que foi o caso.

## 7. Achados novos — o que a evidência do executor não viu

### 🔴 A1 · `sev=MEDIO` — `reserved` sem o flag de endianness sobrevive a 100% da suíte

Trocar `tile-codec.ts:332` de `view.setUint32(HEADER_OFFSET.reserved, 0, LITTLE_ENDIAN)` para
`view.setUint32(HEADER_OFFSET.reserved, 0)` (big-endian por default do `DataView`) passa
**140/140 e `tsc` verde**. Reproduzido por mim.

Hoje é inócuo porque o valor é `0` — e `0` é o mesmo byte em qualquer ordem. Mas `decodeTile`
**suporta explicitamente `reserved != 0`** (forward-compat, com teste dedicado). No primeiro
tile que usar o campo, o writer grava big-endian e o reader lê little-endian: **lixo silencioso,
o risco R-05 exato**, no único campo do header sem guarda de byte literal.

O `summary.md` afirma para o critério 4 que *"nenhum acesso omite o flag"* e cita a mutação da
constante global como prova. **A prova não cobre a afirmação**: a constante global é fácil de
pegar; um acesso isolado é o bug real.

### 🔴 A2 · `sev=MEDIO` — corte silencioso em `encodeTile` sobrevive

`input.stars.slice(0, 8192)` antes de `starCount = stars.length` passa **140/140 + tsc verde**.
Reproduzido por mim. Isso viola a **regra inviolável #6** ("corte silencioso é proibido") e
nenhum teste percebe. O teste com N=8192 usa exatamente a `tile_capacity` do octree, então o
cap fica invisível.

Não é defeito do código atual — `encodeTile` não trunca. É um buraco de rede que o autor de
`GU-601` (octree, que chamará `encodeTile` em laço) pode atravessar sem alarme nenhum.

### 🔴 A3 · `sev=MEDIO` — reordenar `COLOR_CLASS` é invisível para os 65 testes de `GU-004`

O mais importante dos três, porque **corrige uma alegação minha**.

Reordenei `COLOR_CLASS` deixando o codec intacto — que é a quebra de contrato binário mais
grave possível, a que invalida todo tile publicado sem lançar erro. Resultado medido:

```
so tile-codec.test.ts  ->  Tests  65 passed (65)      <- TODOS VERDES
suite inteira          ->  Tests  1 failed (140)      <- constants.test.ts, de GU-003
```

Os 11 testes de `tile-codec.test.ts:378-425` que se anunciam como guarda desse contrato derivam
o índice esperado **da própria tupla** (`it.each(COLOR_CLASS.map((name, index) => ...))`) e
acompanham a reordenação em silêncio — só os títulos se renomeiam.

O comentário logo acima deles, em `tile-codec.test.ts:376-377`, diz textualmente: *"reordenar
COLOR_CLASS invalidaria todo tile publicado sem quebrar nenhum teste. Estas assercoes leem o
indice DA TUPLA e o comparam com o byte em disco."* **O teste descreve corretamente o perigo e
então não protege contra ele.** Ler a tupla e comparar com o byte que a tupla produziu é
comparar a fonte com ela mesma.

Meu `summary.md` credita ao codec o fechamento do follow-up #1 apresentando "mapa privado +
tupla reordenada mata 3 testes". O número é verdadeiro, mas a leitura era generosa: a proteção
contra reordenação pura vem de `constants.test.ts`, que é **deliverable de `GU-003`**, não de
`GU-004`.

### 🟡 A4 · `sev=MEDIO` — a vacuidade do `task.verify`, medida

`DecodedTile.devId: Uint32Array → Uint16Array` passa o vitest com **140/140** e morre **só** em
`tsc --noEmit` (`TS2322`). O critério 6 é parcialmente contrato de tipo, e essa metade está
**fora do único comando reexecutável da task**.

Agravante de processo: `GU-003` registrou essa mesma medição nos `riskNotes` de `work/tasks.yaml`.
Os `riskNotes` de `GU-004` **não a carregaram adiante**, apesar de a task ter o mesmo `verify` e
um critério com conteúdo de tipo. É regressão de disciplina de evidência, não de código.

### 🟡 A5 · `sev=BAIXO` — coleta dentro do `describe` degrada a atribuição de mutação

`tile-codec.test.ts:227-231` chama `encodeTile`/`decodeTile` no corpo do `describe`, ou seja, na
coleta. Qualquer mutação que lance (`starCount` off-by-one, `TILE_BYTES_PER_STAR 36→34`) **apaga
os 65 testes do relatório** em vez de derrubá-los: a saída vira "0 falhas, exit 1". A suíte fica
vermelha — a proteção funciona — mas quem lê não descobre *o que* quebrou, e dois testes de
alinhamento ficam estruturalmente inalcançáveis.

### 🟡 A6 · `sev=BAIXO` — unidade errada em número de divulgação

`summary.md` compara "1,01 GiB" (correto: 30M×36 B = 1,0058 GiB) com "~1,02 GiB anunciado a
34 B/estrela". Mas 30M×34 B = 1,02 **GB decimal** = 0,95 GiB. Os 5,9% estão certos; a unidade da
comparação não. Sob a regra inviolável #7 ("métrica honesta"), número de divulgação com unidade
errada merece correção.

### Falsificabilidade — a tabela que `GU-003` ensinou a pedir

| Arquivo | Testes | Conseguem falhar |
|---|---|---|
| `tile-codec.test.ts` | 65 | **62** |
| — incapazes por escopo de coleta (A5) | 2 | 0 |
| — incapaz por construção (`:220-224`, premissa de plataforma; não referencia o codec) | 1 | 0 |

**62 de 65 (95%)** sob o comando que a task declara. Contra `GU-003`, onde `entities.test.ts`
tinha **0 de 20**, é melhora grande e real.

**Sobre as alegações do executor:** todas as verificáveis foram conferidas e **nenhuma é falsa**.
16 e 21 batem exatamente. O `summary.md` declara espontaneamente uma mutação sobrevivente
(mapa privado com mesma ordem), o que é raro e correto. O padrão dos quatro verifies se mantém:
`GU-001` claim falsa de exit code, `GU-002` ênfase inflada, `GU-003` subestimação de tamanho,
**`GU-004` atribuição generosa** — creditar ao próprio deliverable uma proteção que mora em
arquivo de outra task.

## 8. Follow-ups

### Herdados com `prazo=GU-004` — ambos FECHADOS

**#1 — `encodeTile` consome as tuplas compartilhadas, nunca enum próprio: FECHADO na
consequência, não no mecanismo.** Mapa privado com a mesma ordem sobrevive (é equivalente, ok);
mapa privado + tupla reordenada morre em 3. A *divergência* é detectada, que é o que o
follow-up pedia. Mas a redação "nunca por enum próprio" segue sem enforcement mecânico, e a
proteção contra reordenação pura depende de `constants.test.ts` (A3).

**#2 — teste de bytes literais `49 4E 55 47`: FECHADO, e load-bearing.** Feito o experimento
exato: neutralizando o bloco de literais, o flip de endianness em `depth` **sobrevive
(140/140)**; com o bloco ativo, morre por exatamente 1 teste. Mesmo padrão para `starCount` e
`bboxMin`. Para esses quatro campos o teste de bytes literais é a **única** guarda existente.
Não é redundante — apagá-lo abre buraco real.

Marcados `- [x]` em `GU-002/verify.md:247-248` e `GU-003/verify.md:245-246`.

### Novos

```
- [ ] FOLLOWUP prazo=GU-602 sev=MEDIO — teste de byte literal para `reserved` com valor NAO-ZERO (ex.: 0xDEADBEEF -> EF BE AD DE em 36..39). MEDIDO: remover o flag LITTLE_ENDIAN do setUint32 de `reserved` (tile-codec.ts:332) sobrevive a 140/140 + tsc verde. Unico campo do header sem guarda
- [ ] FOLLOWUP prazo=GU-601 sev=MEDIO — teste que prove que encodeTile NAO trunca: N > tile_capacity deve produzir 40+36N bytes ou lancar erro nomeado. MEDIDO: slice(0, 8192) silencioso sobrevive a 140/140 + tsc verde; viola a regra inviolavel #6
- [ ] FOLLOWUP prazo=GU-602 sev=MEDIO — assertar os codigos u8 contra LITERAIS ('dwarf_blue' -> 0, ...), nao contra COLOR_CLASS.map(). MEDIDO: reordenar COLOR_CLASS deixa os 65 testes de tile-codec.test.ts VERDES; so constants.test.ts (GU-003) pega. O comentario em tile-codec.test.ts:376-377 descreve exatamente o perigo contra o qual o teste nao protege
- [ ] FOLLOWUP prazo=GU-008 sev=MEDIO — task.verify das tasks de packages/schema precisa incluir `pnpm -r typecheck`. MEDIDO: DecodedTile.devId Uint32Array->Uint16Array passa o vitest e so morre no tsc. Metade do criterio 6 esta fora do contrato reexecutavel
- [ ] FOLLOWUP prazo=GU-008 sev=BAIXO — `pnpm lint` nao existe em nenhum package.json do monorepo; o comando falha com "Command not found". Esperado nesta camada (lint/CI e GU-008), registrado para nao passar por regressao depois
- [ ] FOLLOWUP prazo=GU-602 sev=BAIXO — mover encode/decode do corpo do describe (tile-codec.test.ts:227-231) para beforeAll. Hoje mutacao que lanca apaga os 65 testes do relatorio e torna 2 casos de alinhamento estruturalmente inalcancaveis
- [ ] FOLLOWUP prazo=oportuno sev=BAIXO — corrigir summary.md de GU-004: "1,02 GiB" na comparacao e GB decimal (0,95 GiB); os 5,9% estao certos. Regra inviolavel #7
```

## 9. Orçamento

**Não aplicável e a razão importa.** `GU-004` é biblioteca pura em `packages/schema`: não há
render, não há carga de tile, não há publicação. Nenhum fps a medir, nenhuma requisição ao R2,
nenhum risco de servir tile pelo Pages. O codec **habilita** o tráfego que `GU-601`/`GU-802`
vão gerar, mas não gera nenhum.

O único número com efeito orçamentário é o tamanho do tile, e ele **cresceu 5,9%** (34→36 B por
estrela). Isso não é regressão: é a correção de uma soma que nunca foi implementável. A 30M
estrelas, 1,0058 GiB de corpo de tile. Registrado como consequência declarada no ADR da errata,
não como estouro.

## 10. O que esta verificação NÃO atesta

1. **Que as 24 mutações cobrem o espaço de defeitos.** Não houve mutação sistemática (Stryker).
   A cobertura é amostral e enviesada pelo que dois contextos conseguiram imaginar — e um deles
   escreveu o código.
2. **Comportamento em host big-endian.** Não existe ambiente BE aqui. A afirmação de que
   `decodeTile` inverteria o corpo é dedução da semântica de `TypedArray`, **não medição**. E o
   único teste que tocaria nisso (`:220-224`) é justamente o que não consegue falhar.
3. **Os números de bench** do `summary.md` (12,43 M estrelas/s; 2,0 µs/tile). O script era
   scratchpad não versionado e não existe mais. Não reproduzidos. Não são critério de aceite,
   mas estão na evidência sem artefato — se importarem, precisam virar teste versionado.
4. **Que `-r` e `--filter` seguirão equivalentes.** Confirmado por grep que nenhum outro pacote
   importa `tile-codec` hoje; não foi inspecionado se `pipeline`/`universe` são placeholders
   vazios ou já têm código que deveria consumir o codec.
5. **Que os 2 testes de alinhamento inalcançáveis são realmente inalcançáveis.** Argumentado por
   construção, sem contraexemplo encontrado — não é prova exaustiva.
6. **`decodeTile` sobre `ArrayBuffer` destacado** (transferido de um Worker). O follow-up
   `prazo=GU-802` menciona a limitação de `byteOffset`, mas o caso não foi testado.
7. **Colisão de `TILE_MAGIC`** com magic numbers de outros formatos no R2. Fora do escopo da
   task; ninguém verificou.
8. **Que a delegação a um agent independente equivale a uma sessão separada.** Ela reduz o viés
   de confirmação, não o elimina: o brief foi escrito por quem executou a task, e um achado que
   nenhum dos dois contextos imaginou continua invisível para ambos.
