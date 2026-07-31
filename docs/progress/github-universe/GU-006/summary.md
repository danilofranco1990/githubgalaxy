# GU-006 — `packages/schema`: gerador de tiles sintéticos para desenvolvimento

- **Agent**: `data-engineer` (declarado em `task.agent`)
- **Executado em**: 2026-07-31
- **Camada**: L0
- **DependsOn**: GU-004 (`DONE`), GU-003 (`DONE`)

## O que foi feito

O gerador de universo sintético: com um comando, um dev do Squad Universo tem um universo
local servível por HTTP estático com a MESMA forma dos dados de produção (codec binário e
schema do manifest reais), sem esperar o backfill do GH Archive.

| Arquivo | Papel |
|---|---|
| `src/testing/synthetic.ts` | `generateSyntheticTile`, `generateSyntheticUniverse`, PRNG mulberry32, calibração piecewise power law |
| `src/testing/synthetic.test.ts` | 22 testes novos |
| `src/testing/cli.ts` | CLI `gen-synthetic` (`--stars/--out/--seed/--help`) |
| `src/index.ts` | `export * from './testing/synthetic.js'` |
| `package.json` | script `gen-synthetic` + devDeps `tsx ^4.23.1` e `@types/node ^26.1.2` |
| `pnpm-lock.yaml` | via `pnpm --filter @gu/schema add -D tsx @types/node` |

**294 testes em 6 arquivos, todos verdes** (272 antes + 22). Por arquivo: `classification`
48, `constants` 7, `entities` 20, `tile-codec` 65, `manifest` 132, `synthetic` 22.

## Por quê

GU-006 é o desacoplamento do Squad Universo do Squad Dados (riskNote da task): L8 espera L6 e
o caminho crítico dobra sem dados para renderizar. O gerador entrega tiles + manifest com
distribuição realista (lei de potência nos commits, correlação massa↔atividade, galáxias com
a fatia `unknown`) para que `@gu/universe` e `apps/web` desenvolvam contra bytes que se
parecem com produção.

## Decisões não óbvias

### Determinismo: seed default fixa + `version` fixo

`DEFAULT_SYNTHETIC_SEED = 0x47554e49` ("GUNI", mesmo valor de `TILE_MAGIC`). Dois devs
rodando o CLI sem `--seed` geram o MESMO universo byte a byte. O `version` do manifest é
`SYNTHETIC_VERSION = '2026-01-01T00:00:00Z'` fixo (sobreponível por `opts.version`) — um
timestamp real quebraria o determinismo. `Math.random`/`Date.now` proibidos no caminho de
dados; `performance.now` só mede tempo (elapsedMs do result e do CLI).

### Lei de potência piecewise com CDF inversa

Cada faixa de `colorClass` é uma lei de potência truncada (`p(x) ~ x^exponent` com
`exponent < -1`, concentrando massa perto do limite inferior) amostrada por CDF inversa:

| faixa (commits) | classe | fração | expoente |
|---|---|---|---|
| [0, 99] | dwarf_blue | 0.70 | -1.5 |
| [100, 499] | dwarf_white | 0.17 | -2.0 |
| [500, 1999] | giant_yellow | 0.08 | -2.5 |
| [2000, 9999] | giant_orange | 0.04 | -2.5 |
| [10000, 500000] | supergiant_red | 0.01 | -2.5 |

Medido com 200k (seed default): blue 140.013 (70.0%), white 33.854, yellow 16.006, orange
8.141, red 1.986 (1.0%) — decrescente estrito, todas presentes, unknown 14.004 (7.0%).
Detalhe matemático: com `exponent < -1` a lei de potência não é normalizável a partir de 0
(integral imprópria diverge), então a faixa azul amostra de [1, 100] e subtrai 1. Guarda-corpo
no módulo: a soma dos pesos das faixas é validada === 1 na carga (fail fast em recalibração).

`commits12m = round(mass · 0.6 · sqrt(u))` — correlacionado, nunca supera a massa.
`starsReceived = floor(exp(-1 + 2.5·g))` com Box-Muller sobre o PRNG, cap 1e6 — ~34% com 0
stars, como no mundo real. O Box-Muller consome EXATAMENTE 2 valores do PRNG (bug de consumo
variável foi corrigido durante a implementação — ver commands.txt §8).

### Regra inviolável #2: limiares delegados a `classification.ts`

O gerador amostra commits e chama `colorClass`/`brightnessClass`/`starRadius` — zero limiares
replicados. Teste de contrato: a classe decodificada do tile DEVE ser
`colorClass(metricMass[i])` para toda estrela (50k verificadas no teste). `encodeTile` é o
único writer (regra #4); `tile_capacity` do manifest declara o número exato gerado, sem corte
(regra #6).

### Galáxias: pesos default, posições FIXAS, índice u16 = ordem de GALAXY_COLORS

Pesos default (soma 1.0): JavaScript .22, TypeScript .15, Python .12, Java .08, Rust .06,
Go .05, C++ .05, PHP .04, Ruby .03, Swift .03, other .10, unknown .07 — sobrescrevíveis via
`opts.weights` (parcial, `unknown` nunca some por construção). Posições fixas entre snapshots
(SDD Seção 5): espiral com ângulo dourado (`radius = 400 + i·180`, `angle = i·2.39996`,
`z = (i-5.5)·20`), raio da galáxia `100 + 260·sqrt(peso)`. `bounds` do manifest derivados das
esferas (floor/ceil para fora), nada hardcoded — e o bbox do header do tile recebe os MESMOS
valores, então contém todas as posições. Estrelas dentro da esfera: `r = R·u^(1/3)` (uniforme
no volume), azimute com ângulo dourado + ruído, `z` achatado (20% do raio) — o teste verifica
cada estrela decodificada dentro da esfera da galáxia do manifest (tolerância f32 0.5).

`galaxyId` u16 = índice na ordem de inserção de `GALAXY_COLORS` (0=JavaScript, 11=unknown).
Os testes escrevem a ordem das 12 chaves como LITERAL transcrito — não `Object.keys(...)` —
porque reordenar a tupla é o modo de falha silencioso medido no verify de GU-004.

### Universo sintético diverge de produção — deliberado e registrado

- **Octree de profundidade 0**: um único tile raiz `0/0/0/0.bin`. `max_depth: 0`,
  `tile_capacity === stars` (não 8192 do ADR): o ADR descreve o octree de produção de 30M
  devs; aqui o manifest declara a verdade do universo sintético, sem corte.
- **`tile_index_url: "tile_index.bin"` aponta para um arquivo que NÃO é criado.** O formato
  do índice é contrato de GU-601; inventar um formato agora criaria segunda fonte de verdade.
  Verificado: o diretório servido por HTTP estático devolve 200 para manifest e tile, e 404
  esperado para `tile_index.bin` (universo de 1 tile não precisa do índice — `root_tile` é
  conhecido do manifest).
- **Sem repos/orgs/nebulas**: `total_repos`/`total_orgs`/`total_nebulas` = 0 e arrays
  vazios — o gerador não fabrica dados que não tem. O recorte `0 de 0` é aceito por
  `refineRecorte` do schema.
- **`language_coverage_pct` honesto**: `100 · commits não-unknown / commits totais`,
  arredondado, calculado dos commits REAIS gerados. Com 0 commits totais (0 estrelas) → 100
  (vacuamente: não existe massa fora da cobertura). Medido: 95% (100k), 93% (1M).

### `schema_version` interpolado no gerador, literal nos testes

**Micro-divergência da decisão**: o prompt pedia literal `"2.0.0"` também no gerador.
Implementei `${TILE_SCHEMA_VERSION}.0.0` no gerador e literais `'2.0.0'` em TODOS os testes.
Justificativa: GU-005 definiu que o major do manifest DEVE ser igual ao `u16` gravado no
header do tile — interpolar é a implementação da regra (uma única constante de versão, sem
segunda fonte de verdade). O teste-canário `TILE_SCHEMA_VERSION === 2` e o teste de universo
(esperado literal `'2.0.0'`) quebram juntos em qualquer bump, então nada passa verde por
acidente.

## Critério → evidência

Verificado por execução independente (`commands.txt`).

| # | Critério | Veredito | Evidência |
|---|---|---|---|
| 1 | `generateSyntheticTile` e `generateSyntheticUniverse` exportados | **PASS** | `synthetic.ts` + `index.ts` re-exporta |
| 2 | Seed determinístico → mesmos bytes | **PASS** | 2 tiles mesma seed idênticos; 2 universos em disco byte-idênticos (manifest e tile); re-run no MESMO diretório idempotente; CLI 2 runs seed 42 → SHA-256 idênticos; seed diferente → bytes diferentes; default implícito == `0x47554e49` |
| 3 | Distribuição realista (lei de potência) | **PASS** | 200k: 70.0% azuis (>60% exigido), 1.0% vermelhas (<5%), decrescente estrito, 5 classes presentes; contrato com `classification.ts` verificado estrela a estrela |
| 4 | Galáxias respeitam GALAXY_COLORS + fatia unknown | **PASS** | 12 chaves no manifest (id = chave, na ordem literal); toda estrela com galaxyId válido; contagens do tile fecham com `stats` do manifest; unknown índice 11 > 0; estrelas dentro da esfera da galáxia |
| 5 | Universo em diretório servível por HTTP estático | **PASS** | `manifest.json` + `tiles/0/0/0/0.bin`; parseManifest ok; decodeTile ok (starCount, bbox contém posições); meta.total_devs === stars; servidor HTTP real: 200/200/404(esperado) |
| 6 | 1M estrelas < 30s | **PASS** | **967 ms** medidos (CLI completo, geração + escrita) — folga de ~30x |
| 7 | CLI `gen-synthetic --stars 1000000 --out ./tmp/universe` | **PASS** | 100k em 118 ms; 1M em 941 ms (orchestrator, após fix de `--out` → grava na raiz do repo); defaults funcionam; arg inválido → usage + exit 1 |

## Mutação — os testes conseguem falhar?

Não rodei o mutante completo (verificação adversarial é do `/verify-task` em sessão
separada), mas as duas mutações que mais importam foram pensadas por construção:

| Mutação hipotética | Por que morre |
|---|---|
| Reordenar/remover chave de `GALAXY_COLORS` | teste das 12 chaves (literal à mão) e o teste de índice 11 = unknown |
| Trocar `Math.random()` no lugar do PRNG | determinismo byte-a-byte falha em pelo menos 4 testes |
| Remover `encodeTile` do caminho | round-trip/universo quebram; pior: duplicar writer passaria no round-trip mas o teste de bytes literais do codec (GU-004) é quem pega |
| Mudar pesos das faixas de commits | teste de distribuição (70%/1%/decrescente) e guarda-corpo de soma do módulo |
| `Date.now()` no `version` | teste de universo byte-idêntico entre runs falha |
| Zerar a fatia `unknown` | teste `unknown > 0` (duas verificações independentes) |

**Anti-tautologia**: ordem das galáxias, índice 11, `'2.0.0'`, `'2026-01-01T00:00:00Z'`,
`TILE_SCHEMA_VERSION === 2`, tamanho `40 + 36N` — tudo literal escrito à mão. O round-trip
não re-compara o array original: asserta propriedades (devId sequencial, faixas dos encodings,
`radius ≈ sqrt(mass)`, `recent ≤ mass`, `impact ≤ 1e6`, contenção no bbox, classe ==
`classification.ts(massa)`). Nada roda no corpo do `describe` (factories dentro do `it`).

## Tempos medidos (máquina local, Windows, Node 22)

| Cenário | Tempo |
|---|---|
| `gen-synthetic --stars 100000 --out ./tmp/synthetic` | **118 ms** (re-verificação final) |
| `gen-synthetic --stars 1000000 --out ./tmp/synthetic-1m` | **941 ms** (re-verificação final) |
| Tile 1M: 36.000.040 bytes (40 + 36×1M, sem corte) | |
| Suite completa `@gu/schema test` (294 testes) | 3.8 s |

Limite de memória: materializar `TileStarInput[]` para 1M de estrelas é o pico aceito pela
decisão 10 da task (~300–400 MB de objetos JS; o tile em si são 36 MB). O octree de produção
(GU-601) é quem precisa de streaming, e não usa este caminho.

## Não-objetivos (deliberados)

| Fora de escopo | Onde entra |
|---|---|
| `tile_index.bin` (árvore de bboxes) | `GU-601` — por isso a URL existe no manifest mas o arquivo não é criado |
| Stream/backpressure por tile | `GU-601` (octree de produção) |
| Snapshots versionados em R2 | `GU-604`/`GU-605` |
| `pnpm lint` no monorepo | **não existe** — gap conhecido, follow-up GU-008 (registrado no verify de GU-004) |
| `@types/node` no `tsconfig`/package.json de outros pacotes | fora de escopo; aqui foi necessário para o CLI (node:fs/process/Buffer) |

## Divergências da decisão (registradas)

1. **`schema_version` interpolado no gerador** (literal nos testes) — ver seção acima. A
   decisão pedia literal também no gerador; a interpolação implementa a regra de GU-005 (major
   do manifest === `TILE_SCHEMA_VERSION`) sem criar segunda constante de versão.
2. **`@types/node` adicionado** — não estava na lista de entrega do prompt, mas o CLI não
   compila sem (`node:fs`, `process`, `Buffer`); `tsx`/`vitest` não expõem os types.
3. **CLI rejeita `--stars 0`** (inteiro > 0) embora a API aceite 0 (tile vazio testado). O
   prompt dizia "inteiro positivo" para o default e erro → usage; o caso 0 fica coberto na API.
4. **`language_coverage_pct` com 0 commits totais → 100** (vacuamente) — caso degenerado não
   coberto na decisão; documentado no código e testado (0 estrelas).
5. **`tile_capacity: max(1, stars)`** — o schema exige `>= 1`; com 0 estrelas declara 1.
6. **`gaussian()` consome exatamente 2 valores do PRNG** — o primeiro rascunho consumia 2 ou
   3 dependendo do sorteio (`rand() === 0 ? EPSILON : rand()`); corrigido porque a ordem de
   consumo documentada da sequência é contrato do determinismo. Não é divergência da decisão,
   é bug pego na implementação.
7. **`--out` relativo resolve contra a RAIZ do monorepo, não contra o cwd do pacote** (ponto
   final do orchestrator). `pnpm --filter` roda o script com cwd = `packages/schema`, então o
   `--out ./tmp/universe` do aceite gravaria em `packages/schema/tmp/` — fora de onde o dev
   olha. `INIT_CWD` é **undefined** no pnpm 10.32.1 (medido), então o CLI sobe de `cwd` até
   achar `pnpm-workspace.yaml` (marcador do monorepo) e resolve o relativo contra essa raiz;
   absoluto passa direto; sem marcador cai no cwd (`resolveOutDir` em `cli.ts`). A API
   `generateSyntheticUniverse` mantém semântica de biblioteca (relativo ao cwd).

## Follow-ups abertos

```
- [ ] FOLLOWUP prazo=GU-601 sev=MEDIO — o manifest sintetico declara tile_index_url "tile_index.bin" mas o arquivo nao e criado (formato do indice e contrato de GU-601). Quando o indice existir, o gerador pode passar a emiti-lo — ou manter a divergencia documentada
- [ ] FOLLOWUP prazo=GU-008 sev=BAIXO — `pnpm lint` nao existe em nenhum package.json do monorepo (herdado, ja registrado no verify de GU-004). package.json do schema ganhou 2 devDeps (tsx, @types/node) sem lint para checar
- [ ] FOLLOWUP prazo=GU-303 sev=BAIXO — colorClass(NaN) retorna supergiant_red (GU-003): o gerador nunca produz NaN (validado na fronteira), mas um dia um consumidor do generator pode passar; o contrato continua o de GU-003
```
