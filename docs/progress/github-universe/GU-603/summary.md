# GU-603 — Writer de tiles para S3 com upload paralelo

**Data:** 2026-08-16 · **Agent:** data-engineer · **Status:** DONE

## O que foi feito

`packages/pipeline/src/tile/writer.ts` (L6-03) — o writer que sobe os tiles do
octree (GU-601) para o S3. Recebe os tiles **ja encodados** (buffers do
`encodeTile` de @gu/schema — o mapeamento index→registro e do GU-604). Cobre os
7 criterios de aceite:

1. **Keys** (aceite #1): `tiles/{version}/{depth}/{x}/{y}/{z}.bin`, via
   `tileKey(version, tile)`. `assertValidVersion` rejeita segmento inseguro
   (separadores `/` `\`, espacos, `..`/`.` puros, `#`) com `RangeError` antes
   de qualquer I/O — versao nao pode virar path traversal.
2. **Brotli** (aceite #2): corpo comprimido com `zlib.brotliCompressSync`
   (quality default 5, configuravel), `Content-Encoding: br`,
   `Content-Type: application/octet-stream`. Testes verificam que o corpo
   armazenado **e** brotli de verdade (decompila e compara byte a byte com o
   original) e que comprime (menos bytes que o cru).
3. **Cache-Control** (aceite #3): `public, max-age=31536000, immutable` — o
   path e versionado, nunca invalida.
4. **Paralelismo + retry** (aceite #4): pool de workers com `concurrency`
   configuravel (default 16). Retry proprio e explicito em 429/5xx/erro de rede
   com backoff exponencial + jitter ±20% (base 1000ms, teto 30000ms, 3 retries);
   **4xx != 429 nao retenta** (falha imediata). `maxAttempts: 1` no S3Client —
   retry do SDK ficaria invisivel para o log e o teste; uma so camada.
5. **Retomada** (aceite #5): `HEAD` por tile antes do PUT; 200 → skip,
   404 → sobe. Stateless: o S3 e a fonte de verdade, nao ha estado local de
   build para manter. HEAD indisponivel (rede) → PUT decide (idempotente: mesma
   versao = mesmos bytes, GU-601).
6. **MinIO/S3/R2** (aceite #6): `TileWriterS3Options` (bucket/endpoint/
   region/forcePathStyle/credenciais) passado pelo chamador ou resolvido do
   env via `tileWriterConfigFromEnv` (`S3_BUCKET`, `S3_ENDPOINT`,
   `S3_REGION`, `S3_FORCE_PATH_STYLE`, `S3_ACCESS_KEY_ID`,
   `S3_SECRET_ACCESS_KEY`) — sem caminho de codigo diferente para dev/prod.
7. **Integracao MinIO** (aceite #7): teste de integracao contra o MinIO do
   compose (`infra/docker`, porta host 9010) — sobe um tile, rele com o SDK e
   compara byte a byte; bucket efemero `universe-test-writer-<pid>`, cleanup no
   afterAll. `describe.skipIf` quando o MinIO nao responde no health check.

## Decisoes de design (por que assim)

- **Falha honesta (regra inviolavel #6)**: o run CONTINUA em tiles que falham,
  acumula `failed[]` e lanca `TileUploadError` com as keys no fim — o tile bom
  sobe mesmo com o vizinho falhando (progresso util para a retomada) e o
  truncamento nunca e silencioso. Erro de validacao de tile/iterador (fonte
  quebrada do chamador) falha alto imediatamente — nao e retryavel.
- **Entrada `Iterable<TileToUpload>`**: aceita array ou generator — o GU-604
  podera iterar `result.nodes` (BFS) sem materializar a arvore inteira na
  memoria (~2.2 GB no pior caso real, ver GU-601). Total conhecido (array) so
  alimenta a mensagem de log.
- **Pool de workers com indice atomico** (`nextIndex`): iteracao sincrona do
  `next()` num ponto unico — sem lock, sem corrida (documentado no codigo).
- **Brotli no writer, nao no octree**: o tile e o contrato binario (GU-601);
  comprimir na hora do upload mantem o octree puro e o `Content-Encoding: br`
  e o que o R2/CDN entrega (o CDN nem descomprime: so repassa o header).
- **`putHeaders` capturados no fake** para assercao de headers por KEY (a
  ordem de chegada dos PUTs nao e garantida sob paralelismo — ver bugs #3).

## Bugs encontrados pelos testes (todos corrigidos antes do verde)

1. **Buffer Node vs `Uint8Array` do SDK**: `brotliCompressSync` devolve
   `Buffer`; o `PutObjectCommand` exige `Uint8Array` — copia explicita
   (`copyBufferToUint8Array`) antes do PUT. Erro de tipagem do @aws-sdk com
   Buffer do Node 22 (o aws-sdk-node 3.x tipa `Body` como `Uint8Array`).
2. **`BrotliInput` nao existe no @types/node local**: o wrapper de brotli usa
   `InputType` (zlib) — compila e comporta identico.
3. **Fake S3: SDK anexa `?x-id=<Operacao>` na URL** (probe: `PUT
   /universe/tiles/...bin?x-id=PutObject`): a normalizacao de key nao podia
   incluir o query string — HEAD (`?x-id=HeadObject`) nunca encontrava o PUT,
   e a retomada re-subia tudo. Fix: `req.url.split('?')[0]` antes de normalizar
   (removendo o segmento do bucket do path-style).
4. **Teste de retry reutilizava a mesma coordenada `0/0/0/0`**: o 2o tile dava
   HEAD 200 (ja existia do run 1) e pularia sem PUT — o 429 nunca era
   consumido. Tiles de teste com coordenadas distintas por run.
5. **Teste de headers indexava `putHeaders` por posicao**: com concurrency 16
   a ordem de chegada nao e garantida; passou a asserar por KEY.
6. **Regex de versao aceitava `..`**: `[A-Za-z0-9._:-]+` casava `..` puro —
   agora `assertValidVersion` tambem rejeita `.` e `..` explicitos.

## Cobertura de teste (writer.test.ts — 12 unit + 1 integracao)

- Keys: formato exato; versao insegura (`''`, `a/b`, `a\b`, `..`, `a b`, `a#b`)
  rejeitada ANTES de qualquer I/O (putCount 0).
- Upload: 3 tiles paralelos sobem com brotli de verdade (decompila == original,
  comprime < cru), `Content-Encoding: br`, `Cache-Control: public,
  max-age=31536000, immutable`, `Content-Type: application/octet-stream`; total
  `bytesRaw`/`bytesCompressed` corretos.
- Retomada: 2 tiles presentes → skipped 2, uploaded 0, zero PUTs novos; versao
  diferente NAO pula (path versionado = imutavel por versao).
- Retry: 500×2 → 200 (3 PUTs); 429 retenta; 403 NAO retenta (falha imediata,
  contabilizada no `TileUploadError`); contagens totais de PUT por cenario.
- Falha honesta (regra #6): tile do meio falha (exaustao de retries) e os
  outros dois sobem mesmo assim; `failed` lista exatamente a key do tile mau.
- HEAD indisponivel: PUT decide e o objeto existe ao final; sem trava.
- Generator como entrada; erros de validacao de tile (depth fora do range,
  posicao nao finita no encode do schema) falham alto e NOMEADO.
- `tileWriterConfigFromEnv`: defaults (bucket obrigatorio falha com RangeError),
  override por env, `forcePathStyle` parseado como booleano.
- Integracao MinIO (compose): round-trip real de 3 tiles, corpo byte a byte,
  HEAD retomada no objeto ja existente.

## Fora de escopo (GU-604+)

- CLI que orquestra octree → encode → writer (inclui mapeamento
  index→registro) — GU-604.
- Publicacao atomica `/universe/latest.json` e politica de retencao — GU-604.
- Leitor dos tiles no cliente (streaming por viewport) — GU-803.