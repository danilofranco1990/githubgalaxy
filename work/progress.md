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
| L0 — Fundacao | GU-001 a GU-008 | 3/8 | Todos |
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
| **Total** | | **3/74** (+2 DEFERRED) | |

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

## GU-002 — packages/schema: entidades e constantes do universo
**Data:** 2026-07-29 · **Agent:** data-engineer · **Evidencia:** docs/progress/github-universe/GU-002/

- `entities.ts` (Star, Galaxy, Planet, Moon, Org, BlackHole + Vec3) e `constants.ts`
  (COLOR_CLASS, BRIGHTNESS_CLASS, GALAXY_COLORS com 12 entradas, STAR_COLORS com 5,
  TILE_MAGIC, TILE_SCHEMA_VERSION), tudo re-exportado no `index.ts`. So tipos e constantes —
  zero limiar, zero funcao. 7/7 criterios.
- **A verificacao que valia a pena:** os criterios 3-5 sao transcricao de 16 hex de duas
  tabelas do SDD. Script extraiu os hex das tabelas e comparou com `constants.ts` — **16/16
  conferem, zero hex sem fonte no SDD/ADR**. Revisar isso a olho nao pegaria troca de digito.
- **Criterio 7 verificado por consumo real**, nao por leitura: arquivo-probe em `@gu/pipeline`
  importou os 16 simbolos de `@gu/schema` e compilou. Ler o `export *` no arquivo provaria que
  a linha existe, nao que outro pacote resolve. Probe revertido.
- **Decisao:** COLOR_CLASS/BRIGHTNESS_CLASS e seus tipos ficaram em `constants.ts`, nao em
  `classification.ts` como o plano esboca — `STAR_COLORS` precisa ser tipado por `ColorClass`.
  Divergencia deliberada e mais restritiva que o plano (uma fonte so para nomes de classe).
  GU-003 deve IMPORTAR, nunca redeclarar; ha comentario no arquivo cobrando isso.
- **Decisao:** a ordem das tuplas de classe e contrato binario (encoding u8 do tile), nao
  estilo. Reordenar nao lanca erro — o leitor decodifica bytes validos para a classe errada.
  Dito no comentario de cada tupla.
- **Decisao:** `Galaxy.name` tipado como `GalaxyLanguage` (= chave de GALAXY_COLORS), entao
  nao existe galaxia cuja cor venha de fora de `constants.ts`.
- **Linguagem neutra:** o SDD chama a classe V de "Conta abandonada" e o buraco negro de
  "Conta inativa". `BlackHole` nao usa nenhum dos dois — descreve o dado observavel
  (`lastPublicCommitAt`). Regra inviolavel #7; sao ~30M pessoas reais.
- **Metrica honesta no tipo:** `commitsTotal` documentado como "commits publicos desde
  2011-02-12" somando `payload.distinct_size` (nao `size`). O aviso chega a quem escreve a UI.
- 🟡 **Achado: `task.verify` usa `pnpm --filter`**, que o CLAUDE.md proibe explicitamente — e
  numa task que altera o pacote de CONTRATO. Rodei os dois; nao divergiram, mas por sorte de
  estado (os consumidores sao placeholders). Vai divergir quando consumirem o schema.
- 🟡 **Achado: ADR-tiles linha 85 cita `GET /api/devs/{dev_id}`**, superado pelo
  ADR-hospedagem (shard JSON estatico no R2). Quem implementar detalhe lendo so o ADR-tiles
  constroi uma API e viola a regra inviolavel #1. Precisa de nota de superseção no INDEX.md.
- **Corrigido dentro do escopo:** o comentario do `TILE_MAGIC` dizia "GUNI em ASCII,
  little-endian" — impreciso. `0x47554E49` em disco little-endian da `49 4E 55 47` = "INUG".
  Quem esperasse "GUNI" no hexdump inverteria o endianness, e o round-trip nao pega isso.
- **Lacuna aberta:** a conferencia de hex foi script ad-hoc, nao teste versionado. Nada impede
  editar um hex para valor errado. Candidato para GU-003, que ja traz o Vitest.
- 4 follow-ups: `prazo=GU-003` sev=ALTO (importar os tipos), `prazo=GU-004` sev=ALTO (bytes
  literais do header), 2 `prazo=oportuno` sev=MEDIO (`--filter` no verify; superseção do ADR).

**Verify:** `PASS-COM-LACUNA 7/7` · 2026-07-29 · `docs/progress/github-universe/GU-002/verify.md`
- 7/7 criterios atendidos, **6 de 7 mutacoes sobreviveram**. A mais grave: **remover a chave
  `unknown` inteira de GALAXY_COLORS passa `--filter` e `-r` com exit 0.** E a distincao que o
  ADR-atribuicao trata como central ("uma estrela na galaxia errada e pior que uma numa galaxia
  'nao sei'") — pode sair do contrato sem que nada emita um caractere. Reordenar COLOR_CLASS
  (encoding u8 do tile), zerar TILE_MAGIC, renomear `Star.devId`, trocar um hex, renomear
  `BlackHole`: tudo passa igual.
- `task.verify` cobre **1 de 7** criterios (e o unico, o 5, so por efeito colateral da anotacao
  `Record<ColorClass, string>`, que forca as chaves e nao os valores).
- 🔴 **Correcao de enfase na minha propria evidencia:** o summary dizia que `--filter` e `-r`
  "nao divergiram, por sorte de estado", tratando o `-r` como o comando solido. Medido: para as
  6 mutacoes de conteudo os dois deram exit 0. **Hoje `pnpm -r` nao compra nada sobre
  `--filter`** neste pacote — zero consumidores importam `@gu/schema` (os tres index.ts sao
  placeholders). Nao era claim falsa, era enfase que induz mais confianca que o estado permite.
- **Nenhuma afirmacao falsa encontrada** na evidencia, procurando com essa expectativa (em
  GU-001 havia uma). Os 16 hex, o endianness e o probe de consumo foram reproduzidos com metodo
  independente e confirmados.
- ✅ **A independencia melhorou:** ao contrario de GU-001, **nao entreguei a lista de mutacoes**
  ao verificador — ele desenhou as 7 e justificou cada uma. Era exatamente o furo que a §9 do
  verify de GU-001 apontou. Continua o mesmo contexto do executor; sessao separada segue devida.
- 8 follow-ups, 3 `sev=ALTO` com `prazo=GU-003` (teste versionado dos valores + ordem das
  tuplas; importar os tipos; consumo real dos campos). ALTO em aberto la ⇒ FAIL de GU-003.

## GU-003 — packages/schema: funcoes puras de classificacao estelar (TDD)
**Data:** 2026-07-29 · **Agent:** data-engineer · **Evidencia:** docs/progress/github-universe/GU-003/

- `classification.ts` (`colorClass`, `brightnessClass`, `starRadius`) com os limiares exatos do
  SDD §3/§4, mais **a primeira suite do projeto**: Vitest + 75 testes em 3 arquivos. 7/7.
- **TDD de verdade:** os testes falharam primeiro (`Cannot find module './classification.js'`,
  1 arquivo falhando de 3) e a saida RED esta na evidencia. Sem isso, "os testes passam" nao
  distingue teste que protege de teste que nao consegue falhar.
- **Os testes de fronteira tem dente — 4/4 mutacoes mortas.** Duas do executor (500→501,
  10→11) e **duas escolhidas por este contexto de proposito mais sutis**: off-by-one no
  OPERADOR (`< 2000` → `<= 2000`, `>= 200` → `> 200`), que e o erro que um teste frouxo passa.
  Todas mataram o teste de fronteira correspondente.
- **As 6 mutacoes que sobreviveram no verify de GU-002 morrem todas agora.** Reordenar
  COLOR_CLASS, trocar hex, remover a chave `unknown`, zerar TILE_MAGIC (morrem no teste);
  renomear `BlackHole` e `Star.devId` (morrem no typecheck). A mutacao C — remover a galaxia
  `unknown`, apontada como a mais grave — agora falha por dois caminhos independentes.
- 🔴 **Achado que muda a leitura:** `Star.devId` renomeado passa `pnpm --filter @gu/schema
  test` **com exit 0** e so morre em `pnpm -r typecheck` (`TS2353`/`TS2339`). O `task.verify`
  desta task e so o vitest, que e cego a tipos — **metade da protecao do contrato de tres
  pacotes esta fora do contrato reexecutavel da task.**
- **Decisao:** Vitest por pacote, nao na raiz — segue o padrao que GU-001 estabeleceu
  (`typescript` tambem e devDependency por pacote), evita phantom dependency e nao obriga os 4
  pacotes sem teste a carregar vitest.
- **Decisao:** os limiares aparecem nos testes como valores esperados. Isso nao viola a regra
  inviolavel #2 — o teste existe para fixar os numeros contra a fonte; o que a regra proibe e
  reimplementar a DECISAO em SQL ou shader. `classification.ts` segue o unico arquivo de
  producao com esses numeros.
- **Verificado por mutacao, nao por leitura de config:** `entities.test.ts` so protege se
  estiver no `include` do tsconfig. `tsc --listFiles` lista os 3 `.test.ts`, e renomear um
  campo produz `TS2339` apontando para o proprio arquivo de teste.
- 🟡 **Fora do dominio do spec, medido e nao inventado:** `colorClass(NaN)` retorna
  `supergiant_red` (toda comparacao `<` com NaN e falsa, entao NaN escapa por todos os ramos),
  enquanto `brightnessClass(NaN)` retorna `V`. Um `commitsTotal` corrompido nao vira ana azul
  discreta — vira uma das estrelas mais visiveis do universo. Nenhuma validacao adicionada: o
  spec nao pede e inventar seria pior. Vai para FOLLOWUP prazo=GU-303.
- ✅ **3 follow-ups herdados fechados** e marcados `- [x]` no verify.md de GU-002.
- **Nao medido:** coverage nao foi instalado. "75 testes verdes" nao e "codigo coberto" — o que
  esta medido e que 10 mutacoes morrem, evidencia mais forte que uma %, mas nao equivalente.
- **Preflight falhou na primeira tentativa** (GU-002 inteiro sem commit). Parei, reportei, e o
  commit de GU-002 veio antes.

**Verify:** `PASS-COM-LACUNA 7/7` · 2026-07-29 · `docs/progress/github-universe/GU-003/verify.md`
- 7/7 criterios. Diferente de GU-001 e GU-002, aqui a protecao e **real e mensuravel**: stub do
  corpo inteiro de `colorClass` mata 21 dos 75 testes, `brightnessClass` 21, `starRadius` 5. As
  6 mutacoes que sobreviviam antes de GU-003 morrem todas; 3 reproduzidas do zero pelo
  verificador.
- 🔴 **Achado novo: um teste tautologico.** `classification.test.ts:128-133` e
  `expect(colorClass(1234)).toBe(colorClass(1234))` — compara a funcao com ela mesma. Provado
  por mutacao: com `colorClass` reescrita para ignorar a entrada e sempre retornar
  `'giant_orange'`, **21 testes morreram e esse nao**. Qualquer implementacao errada, se
  deterministica, passa. O criterio 7 (pureza) esta cumprido — mas por grep, nao por esse `it`.
- 🔴 **A lacuna do typecheck e maior do que eu documentei.** Eu enquadrei como "2 mutacoes
  morrem so no typecheck". A causa raiz — `entities.ts` e so `interface`/`type`, sem
  representacao em runtime — implica que **nenhum dos 20 testes de `entities.test.ts` pode
  falhar via Vitest**, por construcao. Sao 27% da suite, nao dois casos. O arquivo nao e peso
  morto (e o que mata E e G), mas a protecao dele vive num comando que nao esta no `task.verify`.
- **Tabela nova que os verifies anteriores nao produziam:** testes capazes de falhar por
  arquivo — `classification.test.ts` 47/48, `constants.test.ts` 7/7, `entities.test.ts` 0/20.
  **54 de 75 (72%)** conseguem falhar sob o comando que a task declara.
- ✅ **Melhoria de metodo:** mantive a de GU-002 (o verificador desenha as proprias mutacoes) e
  acrescentei nomear no brief o modo de falha desta task — "teste que nao consegue falhar" — e
  pedir a contagem de testes demonstravelmente falhaveis por arquivo. Os dois achados acima
  sairam disso; nenhum apareceria numa tabela de mutacao comum.
- **Nenhuma claim falsa** na evidencia. O padrao dos tres verifies: GU-001 tinha claim falsa de
  exit code, GU-002 tinha enfase inflada, GU-003 tem subestimacao de tamanho.
- 3 follow-ups herdados fechados e a fechadura conferida de forma independente. Nenhum ALTO
  vencido em aberto. 6 novos/herdados registrados, 3 `sev=ALTO` (1 `prazo=GU-008`, 2 `GU-004`).
- ⚠️ Quarta verificacao no mesmo contexto do executor. Sessao separada segue devida.
