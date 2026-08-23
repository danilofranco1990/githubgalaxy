# GU-005 — `packages/schema`: `UniverseManifest` com validação Zod

- **Agent**: `data-engineer` (declarado em `task.agent`)
- **Executado em**: 2026-07-30
- **Camada**: L0
- **DependsOn**: GU-002 (`DONE`)

## O que foi feito

O contrato do manifest — o JSON que o cliente baixa inteiro no boot — como schema Zod, com
`parseManifest` que **nunca lança**.

| Arquivo | Papel |
|---|---|
| `src/manifest.ts` | `UniverseManifestSchema`, `UniverseManifest` (`z.infer`), `parseManifest` |
| `src/manifest.test.ts` | 132 testes |
| `src/index.ts` | `export * from './manifest.js'` |
| `package.json` | `zod ^4.4.3` como **`dependencies`** (é código de produção, não de teste) |

**272 testes em 5 arquivos, todos verdes** (140 antes + 132). Por arquivo: `classification` 48,
`constants` 7, `entities` 20, `tile-codec` 65, `manifest` 132.

## Por quê

O manifest é a **fronteira de rede** do universo: chega por HTTP, de um bucket, versionado por
diretório. Um campo faltando ou um tipo trocado não pode virar exceção no boot — vira tela
preta antes de qualquer estrela aparecer. Daí o critério de `Result` tipado em vez de `throw`.

E é onde a **regra inviolável #6** deixa de ser documentação e vira mecanismo: `GU-406` recorta
~5M orgs para as top 2000, `GU-405` recorta topics para os top 20 por galáxia. O manifest tem
que dizer quantas existem **e** quantas entraram.

## Decisões não óbvias

### `schema_version`: o ADR não define compatibilidade — esta task definiu

O ADR mostra `"schema_version": "2.0.0"` no manifest (semver string) e `schema_version 2` no
header do tile (`u16`, `TILE_SCHEMA_VERSION`). Nenhum ADR diz o que torna uma versão
"incompatível", e o critério 6 exige testar exatamente isso.

**Decisão tomada aqui:** são a **mesma versão de formato**, expressa em dois lugares — o tile só
cabe um `u16`, então guarda o major; o manifest cabe semver completo. Regra: **o major de
`schema_version` tem que ser igual a `TILE_SCHEMA_VERSION`**; minor/patch livres (forward-compat).

`TILE_SCHEMA_VERSION` é **importado** de `constants.ts` — não existe segunda constante de versão.
Semver malformado devolve `false`: "não sei" nunca vira "sim".

⚠️ **Isto é decisão de GU-005, não do ADR.** Se o owner quiser versões independentes para
manifest e tile, é aqui que se muda — e o teste-canário `expect(TILE_SCHEMA_VERSION).toBe(2)`
garante que um bump da constante não passe verde por acidente.

### A checagem de versão está *dentro* do schema, não só em `parseManifest`

Senão `GU-604` (writer do manifest) poderia gerar e publicar um manifest incompatível com os
tiles que acabou de produzir. O writer valida pelo mesmo schema que o cliente.

### `z.object` (strip), não `strictObject`

É o que torna a forward-compat de minor real: um manifest 2.1.0 com campo novo continua
carregando num cliente 2.0.0. Consequência assumida e testada: campo extra **some** do objeto
validado, não gera erro.

### `parseManifest` aceita `string` **e** `unknown`

Deixar o `JSON.parse` no chamador criaria um ponto de `throw` fora do contrato — exatamente o
que o critério proíbe. Não há ambiguidade: o topo do manifest é sempre objeto, então `string`
só pode ser texto a desserializar. `'null'`, `'[]'`, `'42'` viram `INVALID_SHAPE`, não
`MALFORMED_JSON`.

### 4º código de erro: `VALIDATION_THREW`

`safeParse` **lança** se a própria entrada explodir ao ser lida (getter hostil). Sem o
`try/catch`, existiria *uma* entrada capaz de derrubar o boot — e o critério diz "nunca".
Verificado: `{ get version() { throw } }` devolve `ok: false`, não propaga.

### Precedência `SCHEMA_VERSION_INCOMPATIBLE` > `INVALID_SHAPE`

Um manifest de outra major naturalmente tem campos desconhecidos. Reportar "campo faltando"
mandaria o operador caçar o campo errado em vez de ver a incompatibilidade. As issues de shape
continuam na lista — a causa não é engolida. Classificado por marcador em `issue.params`, não
por comparação de mensagem (mensagem é texto e muda).

### `tile_index_url` é `z.string().min(1)`, não `z.url()`

O valor canônico do ADR é path relativo (`/universe/.../tile_index.bin`), que `z.url()`
rejeitaria.

### Gate de 85% **não** aplicado no schema

O schema garante que `language_coverage_pct` existe e está em 0..100. O gate é decisão de
release (`GU-205`/`GU-605`): um cliente que já baixou um manifest de 80% deve renderizar com
aviso, não recusar boot. Transporte e política de release são coisas diferentes.

## Não-objetivos (deliberados)

| Fora de escopo | Onde entra |
|---|---|
| Writer do manifest e publicação atômica | `GU-604` |
| Forma final de `nebulas[]` | `GU-405` |
| Forma final de `constellations[]` | `GU-406` |
| `bounds.min <= bounds.max` | nenhum ADR define eixo degenerado — ver follow-up |
| Faixa de `f32` nas posições | espacialização (`GU-5xx`), não transporte |
| Conversão snake_case → camelCase | não é objetivo: `UniverseManifest` é `z.infer`, logo é o wire format |

## Critério → evidência

Verificado por execução independente da suíte do agent (`commands.txt` §4).

| # | Critério | Veredito | Evidência |
|---|---|---|---|
| 1 | `UniverseManifestSchema` com a estrutura do ADR-tiles | **PASS** | `manifest.ts`; manifest canônico do ADR (§30-48) parseia `ok: true` |
| 2 | Campos validados (lista completa) | **PASS** | remover `tile_index_url` → `INVALID_SHAPE`; renomear o campo mata **39 testes** |
| 3 | `meta` traz `total_orgs`/`total_nebulas` ao lado de `constellations_included`/`nebulas_included` | **PASS** | os 4 campos existem **e** as 4 invariantes de recorte rejeitam (§"Recorte" abaixo) |
| 4 | Tipo inferido por `z.infer`, não declarado à mão | **PASS** | `UniverseManifest = z.infer<typeof UniverseManifestSchema>`; renomear campo do schema quebra o typecheck dos consumidores |
| 5 | `parseManifest` devolve `Result`, não lança | **PASS** | 11 entradas hostis medidas, incluindo getter que lança — nenhuma propaga (§4 do commands.txt) |
| 6 | Teste com válido / campo faltando / `schema_version` incompatível | **PASS** | os 3 existem; major 3 e major 1 → `SCHEMA_VERSION_INCOMPATIBLE`, `2.9.13` aceito |

### Recorte — critério 3 é mecânico, não documental

As quatro mentiras possíveis sobre o próprio recorte são **rejeitadas**, cada uma com o `path`
do campo culpado:

```
constellations_included > total_orgs           -> rejeitado
nebulas_included        > total_nebulas        -> rejeitado
constellations.length  != constellations_included -> rejeitado
nebulas.length         != nebulas_included        -> rejeitado
```

Um manifest que afirma incluir mais orgs do que existem, ou que diz "2000 incluídas" e entrega
um array de 3, não passa na validação. É estritamente mais restritivo que o critério — o
critério pedia os campos, isto garante que eles não mintam.

## Mutação — os testes conseguem falhar?

O agent reportou 13/13 mortas. Reproduzi as duas que mais importam, por conta própria:

| Mutação | Resultado |
|---|---|
| desativar a guarda `constellations_included > total_orgs` | **MORTA — 2 testes** |
| renomear `tile_index_url` → `tileIndexUrl` (quebra o wire format) | **MORTA — 39 testes** |

A segunda é a que protege o contrato de rede: o manifest é snake_case porque é JSON de outra
máquina, e renomear em silêncio é o modo de falha real.

**Anti-tautologia** (lição do verify de `GU-004`, onde `it.each(COLOR_CLASS.map(...))` comparou
a tupla com ela mesma): nomes de campo nos testes são **literais escritos à mão**, nunca
`Object.keys(Schema.shape)`. `schema_version` das fixtures é `'2.0.0'` literal, com teste-canário
sobre `TILE_SCHEMA_VERSION`. Entradas hostis montadas por thunk — nada roda no corpo do
`describe`.

## Achado fora do escopo — registrado, não corrigido

🔴 **`entities.ts:104` tipa `Galaxy.name` como `GalaxyLanguage`** — as 12 chaves de
`GALAXY_COLORS`. Mas o ADR-tiles diz que o manifest tem **~200 galáxias**, e `GU-405` assume
"200 galaxias x 20 topics". São inconsistentes: 12 ≠ 200.

No manifest, `name` é string não-vazia (fiel ao ADR), com teste explícito de que
`'Emacs Lisp'` é aceito. **`entities.ts` não foi tocado** — é deliverable de `GU-002` e mexer
nele seria refatoração oportunista. Precisa de decisão: ou `Galaxy.name: string`, ou um ADR
que reduza o universo a 12 galáxias. Follow-up abaixo.

## Follow-ups abertos

```
- [ ] FOLLOWUP prazo=GU-501 sev=ALTO — entities.ts:104 tipa Galaxy.name como GalaxyLanguage (12 chaves de GALAXY_COLORS), mas o ADR-tiles diz ~200 galaxias e GU-405 assume "200 galaxias x 20 topics". O manifest (GU-005) aceita qualquer string, fiel ao ADR. Decidir: Galaxy.name: string, ou ADR que reduza o universo a 12 galaxias. Enquanto divergirem, o tipo de dominio e o contrato de rede discordam
- [ ] FOLLOWUP prazo=GU-604 sev=MEDIO — validar bounds.min <= bounds.max por eixo. Nenhum ADR define comportamento para eixo degenerado (min == max) ou invertido; inventar o limiar em GU-005 criaria regra sem dono. O writer do manifest e quem tem contexto para decidir
- [ ] FOLLOWUP prazo=GU-405 sev=BAIXO — a forma de nebulas[] foi derivada dos criterios de aceite de GU-405, nao de um ADR. `density` esta validado so como nao-negativo porque a unidade nao esta definida em lugar nenhum
- [ ] FOLLOWUP prazo=GU-406 sev=BAIXO — constellations[].galaxy_id e opcional porque uma org pode cruzar galaxias e adivinhar violaria a regra inviolavel #7. member_dev_ids NAO viaja no manifest: 2000 orgs x milhares de membros estouraria os ~2 MB do ADR
- [ ] FOLLOWUP prazo=GU-008 sev=BAIXO — `pnpm lint` nao existe em nenhum package.json do monorepo (herdado, ja registrado no verify de GU-004)
```
