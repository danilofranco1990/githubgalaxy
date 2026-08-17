# GU-606 — CLI de inspecao de tiles

**Data:** 2026-08-17 · **Agent:** data-engineer · **Status:** DONE

## O que foi feito

`packages/pipeline/src/tile/inspect.ts` — ferramenta de debug do formato binario do tile
(ADR-20260728-tiles-binarios-octree): `pnpm pipeline inspect-tile <path|url> [--stars N]
[--manifest <path|url>]` imprime header, estatisticas do corpo, distribuicoes, metricas
min/max e anomalias de UM tile — o contraponto do risco registrado na task ("depurar um
tile corrompido em producao e as cegas": um tile binario nao abre em editor nenhum).

- **Header lido CRU com DataView antes do decode**: um tile corrompido cujo `decodeTile`
  lancaria (magic errado, versao antiga, truncado) ainda reporta magic/schemaVersion/
  depth/starCount/bbox reais — o caso de uso central da ferramenta. `HEADER_OFFSET` do
  codec nao e exportado (decisao da task: offsets literais da tabela documentada de
  `tile-codec.ts`, que GU-602 protege com assercao de bytes literais); `TILE_HEADER_BYTES`
  e o erro nomeado `TileDecodeError` sao reusados de `@gu/schema` (regra #2: nenhuma
  constante do formato reimplementada).
- **Relatorio discriminado** (`TileInspectionReport`): `unreadable-header` (buffer menor
  que o header) | `decode-failed` (header cru legivel + `decodeError` do codec) | `ok`
  (estatisticas + anomalias + secao de galaxia). NUNCA lanca para conteudo corrompido —
  o relatorio e a entrega (exit 0); so I/O ilegivel falha (exit 1).
- **Estatisticas (aceites #1/#2)**: distribuicao de `colorClass` (5 classes) e
  `brightnessClass` (6) com TODAS as classes — zeros inclusos (regra #6); min/max de
  `metricMass`/`metricRecent`/`metricImpact` (u32) e `radius` (f32); tile de 0 estrelas →
  `null` honesto, nunca 0 inventado.
- **Anomalias (aceite #4)**: `POSITION_NAN` (eixo nao finito, conta uma vez — nunca
  tambem `OUT_OF_BBOX`), `OUT_OF_BBOX` (eixo fora de `[bboxMin - tol, bboxMax + tol]` com
  `OUT_OF_BBOX_TOLERANCE = 1e-3` documentada: folga para arredondamento f32 legitimo,
  insuficiente para esconder estrela perdida) e `GALAXY_UNKNOWN` (galaxyId >=
  `manifest.galaxies.length`, validacao via `parseManifest` do schema — nunca
  reimplementada). Sem manifest: secao honesta "nao validado (sem manifest)" com os ids
  distintos — galaxia nunca adivinhada (regra #7).
- **Regra #6 no relatorio**: devIds por anomalia com teto `MAX_DEVIDS_PER_ANOMALY = 20` e o
  restante CONTADO ("... e mais N (total T)"); corte da tabela `--stars N` contado no
  cabecalho ("estrelas (N de M):").
- **Fontes (aceite #5)**: arquivo local (absoluto, ou relativo resolvido contra a RAIZ do
  monorepo — o walk do `resolveOutDir` do GU-006, porque `pnpm pipeline` roda com cwd =
  `packages/pipeline`) e URL do CDN com `content-encoding: br`/`gzip`/`identity`; encoding
  desconhecido e erro claro. **Descoberta medida (Node 22.13)**: o undici do Node 22
  descomprime `br` na resposta mas MANTEM o header — o fallback por assinatura do conteudo
  cru (tile comeca com `TILE_MAGIC`; manifest JSON comeca com `{`) distingue
  "ja descomprimido" de "brotli corrompido" sem depender da versao do Node.
- **Manifest**: flag `--manifest <path|url>` explicita; sem ela, URL de tile no padrao
  `/tiles/{version}/...` deriva `/universe/{version}/manifest.json` (layout de GU-604).
  Manifest ausente/404/JSON invalido NUNCA derruba a inspecao — vira a secao
  "galaxy: nao validado (manifest (...) indisponivel: razao)".
- **Wire**: `cli.ts` (subcomando `inspect-tile` no dispatch, re-exports,
  RangeError da lista), `index.ts` (`export * from './tile/inspect.js'`), `cli.test.ts`
  (re-export; mesmo padrao do GU-605).
- **Testes**: `src/tile/inspect.test.ts` — 40 testes (parse; resolveTilePath com raiz
  fake; header cru exato; distribuicoes somam starCount e min/max batem com as estrelas
  geradas — radius comparado apos `Math.fround`, viaja como f32; tile vazio; corrupcoes de
  magic/schemaVersion/truncado; OUT_OF_BBOX na fronteira da tolerancia (0.5e-3 dentro,
  2e-3 fora) nos dois lados da bbox; POSITION_NAN; GALAXY_UNKNOWN; truncamento "e mais N";
  servidor `node:http` local para br/gzip/404/lixo-br/encoding desconhecido;
  `deriveManifestUrl`; e2e absoluto/relativo/--manifest/URL com manifest derivado).

## Decisoes centrais (documentadas no header de inspect.ts)

1. **Header cru antes do decode** — tile corrompido ainda reporta os campos reais do
   header; `unreadable-header` so quando nem os 40 bytes existem.
2. **Exit codes**: 0 = inspecao executada (valido OU corrompido — o relatorio e a
   entrega); 1 = tile ilegivel (arquivo/URL). Manifest quebrado nunca muda o exit.
3. **Fetch com assinatura de conteudo**: brotli do undici ja descomprimido (Node 22) vs
   brotli corrompido distinguidos por `TILE_MAGIC`/`{` no corpo cru — medida em teste,
   nao suposicao.
4. **Path relativo contra a raiz do monorepo**: `./tmp/synthetic/...` do verify funciona
   com cwd = `packages/pipeline` (mesmo contrato do gen-synthetic).
5. **`decode-failed` nao e falha**: erro do codec vira a secao "erro de decode:" do
   relatorio, com exit 0 — o debug de um tile quebrado e o proposito da ferramenta.

## Mapeamento criterio → evidencia

| Criterio (tasks.yaml) | Onde | Prova |
|---|---|---|
| 1. Imprime header e stats legiveis | `formatInspection` + `formatHeaderLine` | outputs/inspect-real-valid.txt (verify 1); unit "relatorio completo" |
| 2. magic, schemaVersion, depth, starCount, bbox, distribuicoes, min/max | `readRawTileHeader` (DataView LE explicito) + `computeBodyStats` | unit "header cru exato" (magic `0x47554e49`, schema v2, bbox = `result.bounds`); unit "distribuicoes somam starCount" |
| 3. `--stars N` tabela | `formatStarTable` | outputs/inspect-real-valid.txt (verify 2: "estrelas (3 de 1000):"); unit `--stars 50 > starCount` |
| 4. Anomalias: fora da bbox, NaN, galaxy desconhecido | `scanAnomalies` + `buildGalaxySection` | outputs/inspect-real-corrupt.txt (OUT_OF_BBOX devId 1; GALAXY_UNKNOWN galaxyIds [99]); unit fronteira da tolerancia nos dois lados; unit POSITION_NAN eixo NaN conta 1x |
| 5. Arquivo local e URL do CDN | `loadTileBuffer` (resolveTilePath / fetchBytes) | outputs/inspect-real-valid.txt (relativo a raiz); outputs/inspect-url.txt (br + manifest derivado, nomes de galaxia na tabela); unit servidor http (br/gzip/raw/404/br-corrompido/encoding desconhecido) |

## Verificacao

- `pnpm -r typecheck` — 5/5 pacotes, 0 erros (outputs/typecheck-lint.txt)
- `pnpm lint` — 0 problemas (outputs/typecheck-lint.txt)
- `pnpm --filter @gu/pipeline test src/tile/inspect.test.ts` — **40/40 PASS**
  (outputs/tests-target.txt)
- `pnpm --filter @gu/pipeline test src/cli.test.ts` — **6/6 PASS** (verify oficial da task)
- `pnpm --filter @gu/pipeline test` — 37/37 arquivos, **751 passed | 2 skipped**
  (skips: MinIO sem Docker, pre-existentes)
- CLI real — verify oficial da task:
  - `pnpm --filter @gu/schema gen-synthetic --stars 1000 --out ./tmp/synthetic`
  - `pnpm pipeline inspect-tile ./tmp/synthetic/tiles/0/0/0/0.bin` (exit 0)
  - idem com `--stars 3` e `--manifest ./tmp/synthetic/manifest.json`
  - demos de corrupcao (bad-magic, truncado, out-of-bbox, unknown-galaxy) e URL brotli
    com manifest derivado (outputs/inspect-real-valid.txt, inspect-real-corrupt.txt,
    inspect-url.txt, inspect-exit-codes.txt)

## ACHADOS (para follow-up — nao desta task)

1. **Flake pre-existente em `src/ingest/loader.test.ts`** ("erro no meio do arquivo:
   checkpoint error com rows parciais e relanca"): estoura o timeout de 5000ms sob carga
   paralela (`pnpm -r test`; o teste aloca arrays de 210k linhas). Passa isolado (9/9);
   arquivo intocado por esta task (git status limpo). Mesmo achado do GU-605 — sugestao ja
   registrada: subir o timeout para 15s.
2. **Undici do Node 22 descomprime `br` mas mantem o header `content-encoding: br`** —
   comportamento MEDIDO em GU-606 (node v22.13.1) e tratado pelo fallback por assinatura;
   qualquer fetch futuro que mude isso precisa revalidar `fetchBytes`.

## Desvios e notas ambientais

- Nenhum desvio de aceite. `pnpm pipeline inspect-tile` nao exige banco — roda puro sobre
  arquivo/URL (por isso nao entrou no `runCli` com `createClient`).
- A demo de URL usou um servidor HTTP local espelhando o layout de producao
  (`/tiles/v1/...` + `content-encoding: br`); o R2 real segue o mesmo contrato (GU-603).
- O caminho relativo do verify resolve contra a raiz do monorepo — `tmp/` do repo foi
  usado como no GU-006.
