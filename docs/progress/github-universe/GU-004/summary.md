# GU-004 — `packages/schema`: codec binário de tile (`encodeTile` / `decodeTile`)

- **Agent**: `data-engineer` (declarado em `task.agent`)
- **Executado em**: 2026-07-29
- **Camada**: L0
- **DependsOn**: GU-002 (`DONE`)

## O que foi feito

O codec binário do tile, em arquivo único, mais a **errata aritmética do ADR** que a task
exigiu antes de qualquer linha de código.

| Arquivo | Papel |
|---|---|
| `src/tile-codec.ts` | `encodeTile`, `decodeTile`, offsets, erros nomeados |
| `src/tile-codec.test.ts` | 65 testes: bytes literais, zero-cópia, rejeição, extremos |
| `src/index.ts` | `export * from './tile-codec.js'` |
| `docs/adrs/ADR-20260729-errata-tamanho-do-tile.md` | **novo ADR** — corrige 32+34N para 40+36N |
| `docs/adrs/INDEX.md`, `CLAUDE.md`, `README.md`, `.claude/agents/graphics-engineer.md` | propagação da errata |
| `work/tasks.yaml` | aceite de GU-004 e de GU-602 corrigidos |

**140 testes em 4 arquivos, todos verdes** (65 novos + 75 herdados de GU-003).

## Por quê — a task parou antes de começar

Os critérios de aceite de GU-004, como escritos, eram **insatisfazíveis entre si**. A soma
dos campos que os próprios critérios enumeram não fecha com os totais que eles declaram:

| | Declarado | Soma real dos campos |
|---|---|---|
| Header | 32 bytes | **40** (4+2+2+4+12+12+4) |
| Corpo por estrela | 34 bytes | **36** (12+4+2+1+1+4+4+4+4) |

O erro vinha do `ADR-20260728-tiles-binarios-octree` (linhas 57 e 79) e havia se propagado
para 6 arquivos. O critério 7 (`byteLength === 32 + N * 34`) não podia coexistir com os
critérios 2–3 (lista de campos).

**Parada e escalada ao usuário**, conforme a regra do `/execute-task` para aceite ambíguo —
`packages/schema` é contrato de três pacotes (regra inviolável #3) e escolher errado
custaria bump de `TILE_SCHEMA_VERSION` e rebuild de todos os tiles. Decisão do owner:
**a lista de campos é a fonte de verdade; os totais estavam errados**.

O argumento decisivo foi o alinhamento. Com header de 40 bytes, todo array do corpo cai num
offset naturalmente alinhado ao seu elemento, **para todo N, sem padding** — que é o
requisito do critério 6 (views sem cópia). Um layout desenhado para 34 não teria essa
propriedade de graça. Ver a tabela de alinhamento no ADR da errata.

## Não-objetivos (deliberados)

| Fora de escopo | Onde entra |
|---|---|
| Property-based/fuzzing do round-trip | GU-602 |
| CLI `inspect-tile` | GU-006 |
| Mapeamento `galaxyId` string -> u16 | pipeline (GU-005+) — o codec não conhece o manifest |
| Rejeição de `NaN` no encode | ver §"Follow-ups" |
| Validação de faixa (`galaxyId` > 65535) | ver §"Follow-ups" |

## Critério → evidência

| # | Critério | Veredito | Evidência |
|---|---|---|---|
| 1 | `src/tile-codec.ts` implementa o layout do ADR | **PASS** | `tile-codec.ts:78-135`; offsets conferidos contra a tabela do ADR em execução independente (`commands.txt` §4) |
| 2 | Header de 40 bytes (errata) | **PASS** | `tile-codec.ts:88-97`; bytes lidos em disco: magic `49 4E 55 47`, schemaVersion `02 00`, starCount `04 00 00 00`, reserved `00 00 00 00` |
| 3 | Corpo em SoA na ordem do ADR | **PASS** | `byteOffset` medido de cada uma das 9 views bate com a aritmética do ADR (N=4: 40, 88, 104, 112, 116, 120, 136, …) |
| 4 | Little-endian explícito em todo DataView | **PASS** | `LITTLE_ENDIAN` é constante nomeada passada em **todos** os `get*`/`set*`; nenhum acesso omite o flag. Mutação A abaixo prova que o teste pega a inversão |
| 5 | Erro nomeado para magic/schemaVersion | **PASS** | `TileDecodeError` com `code`: `BAD_MAGIC`, `SCHEMA_VERSION_MISMATCH`, `BUFFER_LENGTH_MISMATCH`, `BUFFER_TOO_SHORT`. Verificado fora da suíte (`commands.txt` §4) |
| 6 | Views sem cópia sobre o buffer original | **PASS** | `d[k].buffer === buf` por identidade (`toBe`) nas 9 views, + `byteOffset` esperado. Um teste só de valores não pegaria cópia |
| 7 | `byteLength === 40 + N * 36` (errata) | **PASS** | N ∈ {0, 1, 7, 8192} -> 40, 76, 292, 294952. Todos exatos |

## Mutação — os testes conseguem falhar?

A armadilha registrada do projeto é que *"round-trip de codec é simetricamente cego"*:
encode e decode erram juntos e o teste passa. Medido de fato, não presumido:

| Mutação | Resultado |
|---|---|
| `LITTLE_ENDIAN = true` -> `false` | **morta — 16 testes falham** |
| offset `galaxyId` `16*n` -> `17*n` | **morta — 21 testes falham** |
| `COLOR_CLASS.indexOf` -> mapa privado, mesma ordem | **sobrevive** (equivalente enquanto ninguém reordena) |
| mapa privado + `COLOR_CLASS` reordenada | **morta — 3 testes falham** |

A terceira linha é honesta e esperada: um mapa privado com a mesma ordem *é* equivalente.
O que importa é a quarta — é ela que fecha o follow-up ALTO herdado de GU-002. Com
`indexOf` sobre a tupla compartilhada, a divergência é estruturalmente impossível; se
alguém trocar por enum próprio, a primeira reordenação de `COLOR_CLASS` derruba a suíte.

Mutações aplicadas e revertidas; árvore conferida limpa depois (`commands.txt` §5).

## Follow-ups abertos

```
- [ ] FOLLOWUP prazo=GU-602 sev=MEDIO — NaN nao e rejeitado no encode. Position NaN some da
      tela sem erro nenhum. O aceite de GU-602 pede "NaN rejeitado"; o de GU-004 nao pede, e
      decidir onde barrar (codec vs. spatializer) e escolha de pipeline. Hoje o
      comportamento esta testado e documentado como MEDIDO, nao como contrato
- [ ] FOLLOWUP prazo=GU-601 sev=MEDIO — faixa numerica e truncada em silencio pelo DataView
      (galaxyId 65536 -> 0; devId > u32 faz wrap). Um id fora de faixa vira OUTRO dev, nao
      um erro. O produtor dos tiles precisa assertar faixa antes de chamar encodeTile
- [ ] FOLLOWUP prazo=GU-802 sev=BAIXO — decodeTile so aceita ArrayBuffer inteiro (nao
      ArrayBufferView nem byteOffset), porque a zero-copia exige que .buffer seja o buffer
      de rede. Se o loader fatiar um buffer maior, precisa passar o slice
- [ ] FOLLOWUP prazo=GU-006 sev=BAIXO — as views do decode leem em endianness da PLATAFORMA
      (TypedArray nao aceita flag). O header, que passa por DataView, e imune. Num host
      big-endian o corpo sairia trocado; ha teste que assere que a plataforma de teste e LE,
      mas nenhum CI big-endian existe. WebGL2 e o alvo unico e nao ha alvo BE previsto
```

Herdados de GU-002 com `prazo=GU-004`: **ambos fechados**.

- `encodeTile` consome `COLOR_CLASS`/`BRIGHTNESS_CLASS` por `indexOf` na tupla compartilhada
  (`tile-codec.ts:339,347`) — fechado, com mutação que prova.
- Teste de bytes literais do header assertando `49 4E 55 47` em disco — fechado, e
  confirmado fora da suíte por leitura direta do `Uint8Array`.

## Medição

Node 22.13.1, Windows 11. Bench temporário, não versionado:

- **encode**: 12,43 M estrelas/s (32,7M estrelas em 2,64 s), 427 MiB/s
- **decode**: 2,0 µs/tile de 8.192 estrelas — só cria as 9 views, não há parse
- tile de 8.192 estrelas = 294.952 bytes = 40 + 8192·36
- extrapolação a 30M estrelas: **1,01 GiB** de corpo de tile (era ~1,02 GiB anunciado a
  34 B/estrela; a errata custa 5,9% de tamanho)
