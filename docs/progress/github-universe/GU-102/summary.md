# GU-102 — Downloader de arquivos horarios do GH Archive

- **Agent**: `data-engineer` (declarado em `task.agent`; nao ha agent em `.claude/agents/` — usado o subagent `data-engineer` do ambiente, registrado aqui conforme a regra do skill)
- **Executado em**: 2026-07-31
- **Camada**: L1 — Ingestao
- **DependsOn**: GU-001 (DONE)

## O que foi feito

`packages/pipeline/src/ingest/downloader.ts` — downloader com retomada do
backfill de ~130.000 horas do GH Archive (`https://data.gharchive.org/
YYYY-MM-DD-H.json.gz`, ADR-gharchive-clickhouse):

- **`GhArchiveDownloader`** (concorrencia default 8; retries default 5; backoff
  exponencial base 1s, cap 30s — tudo configuravel). Resultado por arquivo e um
  union discriminado `DownloadResult = DownloadedResult | GapResult |
  DownloadErrorResult` — a distincao `downloaded` vs `gap` (404) e explicita,
  como pede o acceptance.
- **Integridade**: depois de gravar, o arquivo e re-streamed por
  `zlib.createGunzip()` (CRC/truncamento/header). Falhou -> arquivo apagado e
  resultado `GZIP_INTEGRITY` — nunca sobra corrompido para retomada futura.
- **Retomada**: se o arquivo parcial existe em disco, envia
  `Range: bytes=<size>-`; 206 -> append; 200 -> recomeca do zero; erro de rede
  no meio do corpo -> faz flush gracioso do que ja recebeu e retenta do novo
  offset.
- **Mirror S3**: `S3Mirror` (interface) + `S3MirrorClient`
  (`@aws-sdk/client-s3`, endpoint/forcePathStyle configuraveis — MinIO local,
  R2 em prod, ADR-divisao-de-armazenamento). Best-effort: falha do mirror NAO
  falha o download, mas aparece no resultado (`mirror: 'failed'` +
  `mirrorError`) e no log — nada de falha silenciosa.
- **`formatHourUrl(date, hour)`**: helper publico que monta a URL horaria
  usando componentes UTC (o arquivo e horario UTC).

`src/index.ts` agora exporta `./ingest/downloader.js` (barrel) alem de
`PACKAGE_NAME`.

## Por quê

O pipeline ingere ~9B eventos de ~130.000 arquivos horarios. O GH Archive tem
lacunas horarias conhecidas (404 esperado) e arquivos de ~200MB onde
recomecar do zero apos uma conexao cair custa minutos. O mirror no S3 e a
fonte de reprocessamento sem re-download definida no
ADR-divisao-de-armazenamento.

## Criterio → evidencia

| # | Criterio de aceite | Evidencia | Resultado |
|---|---|---|---|
| 1 | Baixa `https://data.gharchive.org/YYYY-MM-DD-H.json.gz` | `formatHourUrl` produz a URL exata; teste "downloads a valid gzip with HTTP 200" | PASS |
| 2 | Concorrencia configuravel (default 8) + backoff exponencial em 5xx/429 | `concurrency: 3` no teste de pool (10 arquivos): `maxActive <= 3`; teste 429: 2a tentativa apos `>= backoffBaseMs`; teste 500: falha definitiva apos esgotar retries (`attempts === retries + 1`) | PASS |
| 3 | 404 = lacuna conhecida, loga e segue; distingue `downloaded` de `gap` | teste "reports a gap on HTTP 404" — `status: 'gap'`, log contem "gap", partial removido | PASS |
| 4 | Grava em disco + espelha opcionalmente no S3 | `S3MirrorClient` contra servidor S3 fake (PUT path-style em `/universe/gharchive/raw/file.json.gz`); downloader com endpoint inalcancavel: download OK + `mirror: 'failed'` + `mirrorError` | PASS |
| 5 | Verifica integridade do gzip; falha apaga o arquivo | testes: corpo corrompido (byte flip) e trailer truncado e arquivo vazio — todos `GZIP_INTEGRITY` + arquivo removido | PASS |
| 6 | Retoma parcial com Range; 206 append; 200 recomeca | teste "sends Range and appends on HTTP 206" (`Range: bytes=128-`, arquivo final identico + gunzip valido); teste "restarts from zero" (server ignora Range, conteudo stale substituido); teste de reset no meio do corpo (1a conexao destruida apos 50 bytes, 2a retoma com `bytes=50-`) | PASS |
| 7 | Testes com servidor HTTP local (200, 404, 429, 500, corrompido, retomada, concorrencia) | 20 testes em `src/ingest/downloader.test.ts` via `node:http` | PASS |

`task.verify` (`pnpm --filter @gu/pipeline test src/ingest/downloader.test.ts`):
20/20 PASS — `commands.txt` §1.

## Decisoes nao obvias

**Resultado com `status` union em vez de exceptions para os 3 desfechos
esperados (downloaded/gap/error).** 404, retries esgotados e gzip corrompido
sao resultados normais de um backfill de 130k arquivos, nao excecoes: GU-103
vai querer contabiliza-los e seguir. So erros de programacao (URL invalida,
opcoes invalidas) lanca `RangeError`/`TypeError`. Erros internos de
transferencia sao classificados com `TaggedError` (http/io/integrity) para o
resultado final reportar `HTTP`, `IO` ou `GZIP_INTEGRITY` com precisao — IO
(disco cheio, por exemplo) nao faz retry inutil.

**Flush gracioso no erro de rede, nao `destroy()` do stream de escrita.**
`writable.destroy()` descarta bytes ainda no buffer interno do fs stream — o
arquivo parcial perdia os ultimos bytes recebidos e a retomada recomecava de
um offset menor. No erro HTTP, o stream de escrita recebe `end()` e a
rejeicao espera `close` (dados ja recebidos sao flushados para disco) — a
retomada continua exatamente do offset onde a conexao caiu. Provado pelo
teste de reset: 1a conexao entrega 50 bytes e cai, 2a conexao chega com
`Range: bytes=50-`.

**`gunzip.resume()` antes de escutar `end` na verificacao.** Um Transform so
emite `end` quando o lado readable e consumido; sem `resume()`, a verificacao
de integridade pendurava silenciosamente (pego pelos testes — 10 timeouts na
1a rodada).

**`@aws-sdk/client-s3` como `dependency`, nao `devDependency`.** E usado em
runtime pelo pipeline de build (nao apenas em testes): o mirror roda na
maquina local quando o backfill e executado. A convencao do repo segue a
mesma logica — `zod` e dependency do schema (usado em runtime), `vitest`/`tsx`
sao devDependencies (so testes/ferramentas). O S3MirrorClient e lazy: so e
instanciado se `options.s3` for passado; testes sem mirror nunca tocam o SDK.

**Sem tratamento de redirect (3xx) e sem timeout de socket.** `data.gharchive.
org` serve os arquivos direto, sem redirect; 3xx vira `HTTP` error nao
retentado (logado, contabilizado). Timeout de request nao faz parte do
acceptance e so seria defensavel com politica de retry explicita — fica para
GU-103 se a medicao de GU-108 mostrar necessidade.

**404 apaga o partial local.** Se a hora virou lacuna conhecida, um partial
de uma tentativa anterior nunca sera completado; deixa-lo seria armadilha
para o loader (GU-103) que nao consulta o manifest de gaps.

**Key do mirror = `prefix` (normalizado sem barra final) + basename do
arquivo.** Ex.: `gharchive/raw/2026-07-31-14.json.gz` — reconstituivel
1:1 pelo nome da hora.

## Notas honestas (sem corte silencioso)

- **Concorrencia validada por contagem de conexoes ativas no servidor de
  teste** (`maxActive`), nao por `Promise.all` — o teste observa o efeito real
  no peer, nao a intencao do codigo.
- **Nao medido em producao**: throughput real do download a 8 concorrentes
  contra `data.gharchive.org` (resposta varia por regiao/hora); a medicao de
  tempo/disco do backfill e o gate GU-108.
- **Backoff sem jitter** (permitido pelo acceptance). Contra um unico host,
  jitter reduziria sincronia de thundering herd entre workers — anotado para
  a passada historica se o 429 aparecer em rajada.
- **Testes contra `data.gharchive.org` real nao rodam** (rede/CI): o servidor
  HTTP local cobre todos os status; a URL real e coberta pelo `formatHourUrl`.
- **SDK do mirror com `maxAttempts` default (3 retries internos)** — um
  endpoint inalcancavel adiciona ~300ms ao caminho de falha, aceitavel.

## Arquivos criados

```
packages/pipeline/src/ingest/downloader.ts          (GU-102 — deliverable)
packages/pipeline/src/ingest/downloader.test.ts     (20 testes)
packages/pipeline/vitest.config.ts                  (convencao do monorepo)
docs/progress/github-universe/GU-102/{summary.md, commands.txt}
```

Arquivos alterados:

```
packages/pipeline/package.json    (+ script test, vitest/@types/node devDeps,
                                   @aws-sdk/client-s3 dependency, exports)
packages/pipeline/src/index.ts    (barrel exporta ./ingest/downloader.js)
work/tasks.yaml                   (GU-102 DONE)
work/progress.md                  (entrada GU-102, contador L1 2/8)
pnpm-lock.yaml                    (pnpm install)
```

## Desbloqueia

GU-103 (parser/loader com checkpoint — consome `DownloadResult` para decidir
gap vs arquivo valido), GU-104..GU-108, e o backfill historico completo
(GU-1203) que depende do mirror para reprocessamento sem re-download.
