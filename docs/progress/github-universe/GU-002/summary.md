# GU-002 — `packages/schema`: entidades e constantes do universo

- **Agent**: `data-engineer` (declarado em `task.agent`)
- **Executado em**: 2026-07-29
- **Camada**: L0
- **DependsOn**: GU-001 (`DONE`)

## O que foi feito

Três arquivos em `packages/schema/src/`. Só tipos e constantes — nenhuma função, nenhum
limiar, nenhum codec.

| Arquivo | Conteúdo |
|---|---|
| `entities.ts` | `Star`, `Galaxy`, `Planet`, `Moon`, `Org`, `BlackHole` + `Vec3` |
| `constants.ts` | `COLOR_CLASS`, `BRIGHTNESS_CLASS`, `GALAXY_COLORS` (12), `STAR_COLORS` (5), `TILE_MAGIC`, `TILE_SCHEMA_VERSION` |
| `index.ts` | `export *` dos dois — placeholder `PACKAGE_NAME` de GU-001 removido |

## Por quê

Este é o arquivo que os outros três pacotes importam. `@gu/pipeline` escreve tiles a partir
destes tipos, `@gu/universe` os lê, `apps/web` os exibe. Um campo renomeado aqui é quebra de
contrato em três lugares — e é exatamente por isso que o monorepo existe: a quebra vira erro
de compilação em vez de lixo binário silencioso.

Duas propriedades importam mais que o conteúdo:

**A ordem das tuplas de classe é contrato binário, não estilo.** `COLOR_CLASS` e
`BRIGHTNESS_CLASS` são o encoding `u8` dos campos `color_class` e `brightness_class` do tile
(ADR-tiles: `0=ana_azul … 4=supergigante_vermelha`, `0=Ia … 5=V`). Reordenar um elemento não
lança erro nenhum — o leitor continua decodificando bytes válidos, só que para a classe
errada. Está dito no comentário de cada tupla.

**Nenhum hex mora em dois lugares.** `Galaxy.name` é tipado como `GalaxyLanguage`
(= `keyof typeof GALAXY_COLORS`), então não existe `Galaxy` cuja cor não venha de
`constants.ts`. Um hex solto num shader ou num componente seria a segunda fonte de verdade
que a regra inviolável #2 proíbe para limiares, aplicada a cores.

## Não-objetivos (deliberados)

| Fora de escopo | Onde entra |
|---|---|
| `classification.ts` — funções e limiares | GU-003 (TDD) |
| `tile-codec.ts` — `encodeTile`/`decodeTile` | GU-004 |
| `manifest.ts` — `UniverseManifest` + Zod | GU-005 |
| Vitest e qualquer teste | GU-003 traz o TDD |

**Nenhum limiar numérico aparece nesta task.** Verificado por grep (`100`, `499`, `500`,
`2000`, `10000`, `50`, `200`…): zero ocorrências em `constants.ts` e `entities.ts`. Só nomes
de classe e cores. Regra inviolável #2.

## Critério → evidência

| # | Critério | Veredito | Evidência |
|---|---|---|---|
| 1 | `entities.ts` define `Star`, `Galaxy`, `Planet`, `Moon`, `Org`, `BlackHole` como interfaces | PASS | `grep 'export interface'` → exatamente esses 6, nessa ordem |
| 2 | `Star` tem `devId`, `login`, `name`, `avatarUrl`, `position`, `galaxyId`, `colorClass`, `brightnessClass`, `metrics{5}` | PASS | `entities.ts:25-90`. `position` é `Vec3` (tupla `readonly [x,y,z]`), `metrics` tem os 5 campos exigidos |
| 3 | `GALAXY_COLORS` = 11 entradas do SDD §2 + `unknown: '#52525b'` | PASS | 12 entradas. As 11 do SDD conferidas **uma a uma contra o texto do SDD** por script — `commands.txt` §3 |
| 4 | distingue `other` (`#a1a1aa`) de `unknown` (`#52525b`) | PASS | `constants.ts:72-73`, com JSDoc explicando a diferença semântica (resolvido-sem-galáxia vs não-resolvido) |
| 5 | `STAR_COLORS` mapeia as 5 `ColorClass` para os hex do SDD §3 | PASS | 5 entradas, tipado `Readonly<Record<ColorClass, string>>` — acrescentar uma `ColorClass` sem cor quebra o build. Hex conferidos contra o SDD |
| 6 | `TILE_MAGIC = 0x47554e49` e `TILE_SCHEMA_VERSION = 2` | PASS | `constants.ts`, valores idênticos ao ADR-tiles |
| 7 | tudo exportado no `index.ts` | PASS | **Verificado por consumo real de outro pacote**, não por leitura: um arquivo-probe em `@gu/pipeline` importou os 16 símbolos de `@gu/schema` e compilou. Probe revertido — `commands.txt` §5 |

**7/7.**

### A verificação que valia a pena fazer

Os critérios 3, 4 e 5 são transcrição de 16 valores hexadecimais de duas tabelas do SDD.
Revisar isso a olho é como conferir um IBAN lendo em voz alta. Um script extraiu os hex das
tabelas do SDD §2 e §3 e comparou com `constants.ts`:

- **16/16 conferem** com a fonte (11 galáxias + 5 classes estelares), mais `#52525b` do ADR.
- **Zero hex em `constants.ts` sem fonte** no SDD ou num ADR — nada foi inventado.
- `#4F5D95` (PHP) manteve as maiúsculas do SDD, para o diff contra a fonte ficar limpo.

## Decisões não óbvias

**`COLOR_CLASS`/`BRIGHTNESS_CLASS` moram em `constants.ts`, não em `classification.ts`.** O
`docs/plans` esboça essas tuplas dentro de `classification.ts`, mas o critério 5 exige
`STAR_COLORS` tipado pelas 5 `ColorClass` — o tipo tem de existir nesta task. Divergência
deliberada do esboço do plano, e é **mais restritiva** que ele: há uma fonte só para os nomes
de classe. `constants.ts` traz um comentário instruindo GU-003 a **importar**
`ColorClass`/`BrightnessClass` e nunca redeclarar. Se GU-003 redeclarar, cria a segunda fonte
de verdade — é o que o comentário existe para impedir.

**Linguagem neutra em `BlackHole`.** O SDD chama a classe V de "Conta abandonada" e o buraco
negro de "Conta inativa". `BlackHole` não usa nenhum dos dois: descreve o dado observável
("sem commit publico registrado nos ultimos 12 meses", `lastPublicCommitAt`). O universo
descreve ~30M pessoas reais e a regra inviolável #7 pede linguagem neutra sobre contas sem
atividade. Uma ausência de commit público não é evidência sobre a pessoa.

**Métrica honesta no JSDoc, não só na UI.** `commitsTotal` está documentado como "commits
publicos **desde 2011-02-12**" (início do GH Archive), somando `payload.distinct_size` — não
`size`, que infla com merges, e não "todos os commits do dev": commits anteriores a 2011 ou
em repos privados não entram. Mesmo tratamento em `followers`, que vem de `FollowEvent`
acumulado e pode subcontar o número exibido no github.com. A regra #7 exige isso na UI; pôr
no tipo faz o aviso chegar a quem escreve a UI.

**`login` nunca é chave.** `Star.devId` e `Org.orgId` são as chaves; o JSDoc de cada `login`
diz que logins são renomeáveis (armadilha registrada: `actor_login` não é chave estável).

## Campos além dos critérios

Os critérios detalham só `Star`. Para as outras cinco interfaces a derivação veio do SDD §2 e
do manifest do ADR-tiles. Registrado o que **não** sai direto dessas fontes:

| Campo | Origem | Por quê |
|---|---|---|
| `Galaxy.name: GalaxyLanguage` | decisão | Amarra ao `GALAXY_COLORS`; evita galáxia sem cor |
| `Planet.ownerDevId`, `Planet.language: string \| null` | SDD §12 (obsoleta) como referência de nome | `language` é nullable porque depende de `repo_languages`, de resolução orçada |
| `Moon.planetId` | decisão | O critério pede `Moon` como interface própria; no SDD ela vem aninhada no planeta |
| `Moon.openCount` agregado por tipo | decisão | Um objeto por issue seria cardinalidade ilimitada — repo popular tem dezenas de milhares |
| `Org.orgId`, `centralDevId`, `memberDevIds`, `totalCommits` | SDD §2 (prosa, sem schema) | `centralDevId` materializa o "nó central (owner ou dev mais ativo)" |
| `BlackHole.lastPublicCommitAt`, `formerGalaxyId` | decisão | Substituem o rótulo "inativa" por fato observável |

`Galaxy` foi mantida compatível com a entrada `galaxies[]` do manifest, porque GU-005 vai
validá-la com Zod.

## Achados registrados (não corrigidos — fora do escopo)

**1. `task.verify` desta task usa `--filter`, que o `CLAUDE.md` lista como armadilha.**

```yaml
verify:
  - pnpm --filter @gu/schema typecheck
```

O `CLAUDE.md` diz: *"`pnpm --filter` esconde quebra de contrato. Roda só um pacote e passa
verde enquanto quem depende dele quebrou. Verificação sempre com `pnpm -r`."* Numa task que
altera **o pacote de contrato**, é o pior lugar possível para usar `--filter`.

Rodei os dois. **Não divergiram** — ambos exit 0. Mas isso é sorte de estado, não solidez do
comando: `pipeline`, `universe` e `web` só têm placeholders hoje, então não há o que quebrar.
Na primeira task em que eles consumirem o schema de verdade, o `--filter` passa verde com o
contrato quebrado. Follow-up abaixo.

**2. O ADR-tiles ficou desatualizado sobre carga de detalhe.** A linha 85 do
`ADR-20260728-tiles-binarios-octree` diz que nome, avatar, planetas e orgs são carregados via
`GET /api/devs/{dev_id}` (Postgres). O `ADR-20260728-hospedagem` **substitui isso**: não há
servidor, e o detalhe do dev vira shard JSON estático (`/devs/{devId % 4096}.json`) no R2.
Quem implementar a camada de detalhe lendo só o ADR-tiles constrói uma API — violando a regra
inviolável #1. O `entities.ts` desta task já honra a emenda (o JSDoc de `Star` fala em
"carregados sob demanda", sem citar API). Não corrigi o ADR: ADR é imutável depois de
`ACCEPTED`, e a correção é uma nota de superseção no `INDEX.md`, decisão de arquitetura, não
de GU-002.

## Correção feita dentro do escopo

O comentário original de `TILE_MAGIC` dizia *"'GUNI' em ASCII, little-endian como u32"* — o
que é impreciso da forma exata que o projeto lista como armadilha. `0x47554E49` são os bytes
`47 55 4E 49` (= "GUNI") lidos do mais significativo para o menos; como **o tile é
little-endian**, os bytes gravados em disco ficam `49 4E 55 47`, e um hexdump do tile mostra
`INUG`. Confirmado:

```
bytes MSB-first:     47 55 4E 49 = GUNI
bytes em disco (LE): 49 4E 55 47 = INUG
```

Quem esperasse ver "GUNI" num hexdump concluiria que o writer está errado e "consertaria" o
endianness — inversão que o teste de round-trip **não pega**, porque encode e decode erram
juntos. Comentário reescrito com os dois byte orders explícitos e um aviso de que o teste que
protege isso precisa assertar bytes literais. Está no arquivo desta task, sobre a constante
desta task; não é refatoração oportunista.

## Follow-ups

```
- [x] FOLLOWUP prazo=GU-003 sev=ALTO — FECHADO em GU-003 (classification.ts:15); copia obsoleta marcada durante o verify de GU-004 — classification.ts deve IMPORTAR ColorClass/BrightnessClass de constants.ts, nunca redeclarar; redeclaracao cria segunda fonte de verdade dos nomes de classe (regra inviolavel #2)
- [x] FOLLOWUP prazo=GU-004 (FECHADO em GU-004; ver GU-004/verify.md §8) sev=ALTO — teste de bytes literais do header do tile assertando a ordem 49 4E 55 47 em disco; round-trip sozinho SOBREVIVE a inversao de endianness (armadilha registrada, risco R-05)
- [ ] FOLLOWUP prazo=oportuno sev=MEDIO — task.verify de GU-002 usa `pnpm --filter`, que o CLAUDE.md proibe; hoje nao divergiu de `pnpm -r` porque os consumidores sao placeholders, mas vai divergir quando consumirem o schema
- [ ] FOLLOWUP prazo=oportuno sev=MEDIO — ADR-tiles linha 85 cita `GET /api/devs/{dev_id}`, superado pelo ADR-hospedagem (shard estatico no R2); registrar a superseção no docs/adrs/INDEX.md antes de L6/L10
```

## Arquivos

```
packages/schema/src/entities.ts     (novo)
packages/schema/src/constants.ts    (novo)
packages/schema/src/index.ts        (alterado — placeholder de GU-001 substituido)
```

Nenhum outro pacote tocado. `packages/pipeline` recebeu um arquivo-probe temporário durante a
verificação do critério 7, revertido — ver `commands.txt` §5.

## Desbloqueia

GU-003 (classificação, TDD), GU-004 (codec), GU-005 (manifest Zod), GU-006 (tiles sintéticos).
