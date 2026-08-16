# GU-602 — Fuzzing do codec binario de tile

**Status:** DONE
**Task:** `work/tasks.yaml` → GU-602 (test-engineer, L6)
**Dependencias:** GU-004 (codec) e GU-601 (octree), ambas DONE
**Data:** 2026-08-16

## O que foi feito

1. **Rejeicao de float nao finito no encode** — `packages/schema/src/tile-codec.ts`
   - Novo codigo `NOT_FINITE` em `TileEncodeErrorCode`.
   - Helper `assertFinite` aplicado ANTES de gravar qualquer byte: `bboxMin`/`bboxMax` (6
     floats) e `position`/`radius` de TODAS as estrelas.
   - Criterio de aceite do GU-602 ("NaN rejeitado") exigia essa decisao: o teste do GU-004
     registrava explicitamente que o codec nao rejeitava NaN e deixava a escolha em aberto
     ("decidir onde barrar NaN (aqui ou no spatializer) e escolha de pipeline"). A escolha
     ficou: **dois gates** — o octree (GU-601, `STAR_NOT_FINITE`) na fronteira de dados e o
     codec no formato. Justificativa: um NaN gravado decodifica como NaN — estrela que some
     da tela ou bbox que corrompe o frustum culling, sem erro em lugar nenhum (regra #6).
   - **Sem bump de `TILE_SCHEMA_VERSION`**: rejeicao e mudanca de comportamento, nao de
     layout binario (regra #3).
   - Docstring do `encodeTile` atualizado (a rejeicao de classe desconhecida deixa de ser
     "o unico caso").

2. **Fuzzing property-based** — `packages/schema/src/tile-codec.test.ts`
   - Describe `GU-602 — fuzzing do codec`: gerador `randomTile(seed)` com `mulberry32`
     local (sem dependencia externa, mesma politica do GU-004); floats em quartos de
     unidade (exatos em f32) mais especiais (-0, 0, -4096, 4096, -512); N sorteado do pool
     `[0, 1, 2, 7, 258, 1024, 4096, 8192x3]` cobrindo tile vazio, capacidade do octree e
     faixa realista; ids na faixa maxima de u32/u16.
   - `expectRoundTrip`: `decodeTile(encodeTile(t)) === t` campo a campo. Um matcher por
     estrela (objeto compacto + `toEqual`) em vez de 11 — a versao de 11 matchers custava
     ~118s e estourava o timeout padrao do vitest (5000ms).
   - 3 testes: 150 tiles aleatorios; N=8192 em 6 seeds; cross-check por leitura DIRETA do
     `DataView` com offsets literais do ADR (8 estrelas amostradas por tile, 51 tiles) —
     se encode e decode errarem juntos, e o cross-check que sobra em pe (o round-trip
     seria cego). Timeout explicito de 60s em cada.
   - Describe `GU-602 — NaN e Infinity rejeitados no encode`: `it.each` com NaN/Infinity/
     -Infinity em position; radius NaN com mensagem nomeando devId e campo; bbox NaN com
     tile vazio; rejeicao antes de gravar qualquer byte (estrela invalida nao deixa lixo
     parcial); tile vazio com bbox valida nao lanca.
   - Teste antigo do GU-004 que asserava que NaN/Infinity atravessavam **substituido** pela
     assercao de rejeicao (a semantica mudou por decisao desta task).

## Criterios de aceite

| # | Criterio | Evidencia |
|---|---|---|
| 1 | Property-based round-trip campo a campo | `expectRoundTrip` em 150 tiles aleatorios + 6 tiles N=8192 (74 testes no arquivo) |
| 2 | Fuzzing: N=0, capacidade maxima, extremos (u32 max, floats negativos), NaN rejeitado | pool de N inclui 0 e 8192; devId/`metricMass` ate u32 max; `quarter` cobre negativos; describe de rejeicao com NaN/±Infinity em position/radius/bbox |
| 3 | `byteLength === 40 + N*36` | asserido por caso dentro do laco de fuzzing + testes de GU-004 (`tileByteLength`) |
| 4 | Endianness por bytes literais (nao round-trip) | cross-check direto no `DataView` com `LITTLE_ENDIAN=true` e offsets literais + blocos de bytes literais do GU-004 |
| 5 | Rejeicao: magic invalido, versao incompativel, buffer truncado → erro nomeado | testes de GU-004 (`TileDecodeError` BAD_MAGIC / SCHEMA_VERSION_MISMATCH / BUFFER_TOO_SHORT) + novo `NOT_FINITE` no encode |
| 6 | Roda em CI a cada commit que toque `packages/schema` | CI do GU-008 (`.github/workflows/ci.yml`): `pnpm --filter ...[$base] test` em push/PR — tocar o pacote seleciona `@gu/schema` automaticamente |

## Verificacao

```bash
pnpm --filter @gu/schema test src/tile-codec.test.ts   # 74 passed, ~9s
pnpm --filter @gu/schema test                          # 327 passed (era 318)
pnpm -r test                                           # schema 327, pipeline 610 passed | 36 skipped
pnpm -r typecheck                                      # 5/5 pacotes OK
pnpm lint                                              # OK
```

## Notas de risco

- **R-05 (divergencia writer/reader)**: o fuzzing e o guarda de longa distancia — se um dia
  `encodeTile` e `decodeTile` divergirem no layout, o round-trip quebra na CI em ~9s. O
  cross-check por `DataView` cobre o caso simetrico (ambos errando juntos).
- **Custo de CI**: fuzzing inteiro custa ~9s no arquivo (74 testes). Timeouts explicitos de
  60s evitam flake em CI lenta sem enfraquecer a cobertura.
- **`NOT_FINITE` e contrato novo**: qualquer escritor que produza NaN passa a tomar excecao
  — esperado, pois o octree (GU-601) ja barra `NaN` na fronteira de dados (`STAR_NOT_FINITE`).
  Nenhum caminho atual produz NaN.
- **Sem bump de versao**: decisao tomada nesta task; se um dia o layout mudar, `TILE_SCHEMA_VERSION`
  sobe e todos os tiles sao rebuildados (regra #3).