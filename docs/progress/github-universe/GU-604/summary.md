# GU-604 — Writer do manifest e publicacao atomica de versao

**Data:** 2026-08-16 · **Agent:** data-engineer · **Status:** DONE

## O que foi feito

`packages/pipeline/src/tile/publish.ts` (L6-04) — publica uma versao atomica
do universo no S3/R2. Orquestra o fluxo completo (GU-605 chama com os tiles
ja encodados):

```
tiles/{version}/{depth}/{x}/{y}/{z}.bin   (GU-603, via uploadTiles)
universe/{version}/tile_index.bin
universe/{version}/manifest.json
universe/latest.json                       (PONTEIRO — trocado POR ULTIMO)
```

Cobertura dos 6 criterios de aceite:

1. **Manifest validado antes de publicar** (aceite #1): `buildManifest` monta o
   objeto a partir do Postgres e valida com `UniverseManifestSchema`
   (o MESMO schema que o cliente usa — um unico contrato, regra #4). Invalido
   => `PublishManifestError` com as issues, ANTES de qualquer PUT (testado com
   `putCount === 0`).
2. **Conteudo do manifest** (aceite #2): galaxies (GU-501, ordem deterministica
   `id COLLATE "C"`), nebulas (GU-405) e constelacoes top-N (GU-406), com os
   totais ao lado dos incluidos em `meta` (`total_orgs` vs
   `constellations_included`, `total_nebulas` vs `nebulas_included`) — o recorte
   e numerico, nunca silencioso (regra #6). Cor das galaxias resolvida AQUI a
   partir do id bruto (`galaxyColor`: chaves de `GALAXY_COLORS`, `unknown` com
   cor propria, `mixed` e linguagens fora da paleta caem em `other` — contrato
   de entities.ts, nunca hex solto).
3. **Publicacao atomica** (aceite #3): ordem fixa tiles -> tile_index ->
   manifest -> latest. O PUT de objeto S3 e atomico: quem le `latest.json` ve
   a versao anterior ou a nova, nunca metade.
4. **Versoes anteriores serviveis** (aceite #4): nenhuma publicacao toca em
   diretorios de outras versoes; rollback = apontar `latest.json` de volta.
5. **Retencao** (aceite #5): depois da troca do ponteiro, lista os diretorios
   de versao (`ListObjectsV2` com `Delimiter '/'`), mantem as N mais recentes
   (default 7) e apaga as demais — manifest, tile_index E tiles da versao
   expirada (`tiles/{version}/`), em lotes de 1000 (`DeleteObjects`). Falha de
   delecao e logada e NAO falha a publicacao (e manutencao, nao correcao) —
   mas nunca e silenciosa.
6. **Falha no upload nao move o ponteiro** (aceite #6): falha de tile propaga
   o `TileUploadError` do GU-603 e aborta antes de subir index/manifest/latest
   — testado com injecao de falha por key.

## Decisoes de design (por que assim)

- **Recorte honesto de centroide NULL**: migrations 012/013 deixam pos_x/y/z
  NULL quando a espacializacao (L5) ainda nao rodou num build fresco, e
  delegaram a decisao a este writer. Nebulosa sem posicao NAO entra (NULL
  nunca vira posicao inventada — regra #7); constelacao sem posicao OU sem
  `central_dev_id` (obrigatorio no contrato) tambem. As contagens ficam no
  `meta` e no `PublishResult` (`nebulasSkippedNoPosition`,
  `constellationsSkippedNoCentral`) — o recorte e relatado, nunca escondido.
- **Sem cobertura nao publica**: `language_coverage_pct` vem da ULTIMA medicao
  persistida do GU-205 (`language_coverage_history`). Historico vazio ou
  `coverage_pct NULL` (metrica indisponivel, ADR-20260802) => 
  `PublishDataUnavailableError` — nunca publicar numero inventado. Mesma regra
  para janela de ingestao vazia (`commitCoverageFromRuns` devolvendo
  `window_start ''`, contrato do manifest.ts). O gate >= 85% NAO e aqui (e do
  GU-605, manifest.ts explicita).
- **`latest.json` e um ponteiro minimo**: `{ version, schema_version }`, com
  `Cache-Control: public, max-age=300` (muda a cada publicacao; immutable
  estaria errado). Artefatos versionados usam o mesmo `max-age=31536000,
  immutable` dos tiles. Tudo brotli (`Content-Encoding: br`), inclusive o
  JSON — o CDN repassa e o fetch do navegador descomprime.
- **Retry do SDK `maxAttempts: 1` nos PUTs pequenos** (index/manifest/latest):
  reusa o cliente com a mesma disciplina do GU-603 — uma camada de retry
  visivel, sem retry fantasma. O retry dos tiles e o do writer (repassado
  `retries`/`backoff`/`concurrency` via `PublishOptions`).
- **`publishVersion` recebe `Iterable<TileToUpload>`**: o GU-605 pode iterar o
  octree em BFS sem materializar a arvore inteira (mesma decisao do GU-603).

## Bugs/ajustes pegos pelos testes (todos corrigidos antes do verde)

1. **Fake S3 precisava responder XML**: o SDK S3 parseia XML (nao JSON) — a
   primeira versao do fake devolvia JSON no LIST e quebrava o parser. Fake
   reescrito com `ListBucketResult`/`DeleteResult` XML reais; `DeleteObjects`
   e `POST /<bucket>?delete` com corpo XML (nao `DELETE` por objeto).
2. **`Vec3` e readonly, o schema do manifest quer tupla mutavel**: `toVec3`
   devolve `[number, number, number]`; `PublishManifestInput.bounds` idem.
3. **`Buffer.from(buffer: ArrayBuffer | Uint8Array)` nao compila**: o
   `compressBrotli` distingue `ArrayBuffer` de `Uint8Array` (byteOffset/length).
4. **Fake pool nao achava o SQL de commit coverage**: query multilinha do
   `commitCoverageFromRuns` — o matcher passou a normalizar whitespace.
5. **`silentLog` devolvia `void` em vez de uma funcao** (o writer.test usa o
   padrao `() => () => {}`): TS pegou — vitest nao checaria (armadilha conhecida).
6. **Seed do aceite #1 usava `orgs: '1'` com 1 constelacao incluida** — recorte
   consistente, nao disparava o `refineRecorte`. Corrigido para `orgs: '0'`.

## Cobertura de teste (publish.test.ts — 17 unit + 1 integracao MinIO)

- `galaxyColor`: paleta por chave, `unknown` proprio, `mixed`/fora-da-paleta
  -> `other`.
- `buildManifest`: montagem completa (galaxies/nebulas/constellations/totais/
  coverage/commit_coverage/octree/tile_index_url); aceite pelo MESMO
  `UniverseManifestSchema`; galaxy_id NULL omitido (nao emitido); sem cobertura
  medida, coverage NULL e janela vazia abortam com `PublishDataUnavailableError`;
  recorte inconsistente aborta com `PublishManifestError` + issues.
- `publishVersion`: ordem tiles->index->manifest->latest; conteudos brotli
  verificados byte a byte; headers (versionados immutable, latest
  `max-age=300`, index `Content-Encoding: br`); **aceite #6** (falha no tile
  do meio: latest/manifest/index nao existem, tile bom subiu — progresso);
  **aceite #1** (manifest invalido: `putCount === 0`); **aceite #5** (retencao
  3 apaga a mais velha, manifest E tiles; default 7; latest jamais tocado;
  versoes mantidas continuam serviveis); versao insegura rejeitada sem I/O.
- Integracao MinIO real (compose, porta 9010): publica, valida manifest brotli
  via SDK, HEAD do index, ponteiro correto, retencao com delecao real
  (`NotFound` na versao expirada, `200` na mantida).

## Fora de escopo (GU-605+)

- Orquestracao `build-universe` (reconcile -> classify -> spatialize -> octree
  -> tiles -> publish) com gates e pipeline_runs — GU-605.
- CLI de inspecao de tiles — GU-606.
- Leitor do manifest no cliente (boot) — GU-8xx.