# GU-202 — Cliente GitHub App com rate limiting

- **Agent**: `data-engineer` (declarado em `task.agent`). Executado
  diretamente pelo orquestrador (sem subagente acionado — mesmo padrao do
  GU-007).
- **Executado em**: 2026-08-05
- **Camada**: L2 — Linguagem
- **DependsOn**: GU-007 (DONE)
- **RiskNote da task**: "Estourar rate limit repetidamente pode gerar
  bloqueio da App. Piso de seguranca nao e opcional." — tratado no
  RateLimiter (parada na virada da janela quando remaining <= piso) e
  coberto por teste.

## DIVERGENCIA REGISTRADA (mesma do GU-007, agora para o cliente)

O acceptance #2 pedia "**Token bucket em Redis** compartilhado entre
replicas". O ADR-20260728-hospedagem (ACCEPTED) **eliminou o Redis** da
arquitetura: "nao ha API para limitar". Nao ha servidor, nao ha replicas —
o pipeline e um build local e o worker (GU-204) roda em processo unico. Com
decisao do owner (registrada nesta execucao), a task foi adaptada ao ADR:

**Token bucket EM PROCESSO, parametrizado pela propria resposta da API.** O
que o criterio queria dizer de verdade — "o limite e da conta, nao do
processo" — e preservado de outra forma: a capacidade do bucket e
recalibrada pelo `x-ratelimit-limit` de CADA resposta (5k ou 15k req/h
conforme a App) e o saldo pelo `x-ratelimit-remaining`/`x-ratelimit-reset`.
O bucket nunca inventa folga: o servidor e a fonte da verdade do consumo.
Se um dia existir mais de um processo consumindo a mesma App, o bucket
precisa de estado externo — decisao congelada pelo ADR ate nova ADR
(documentado no cabecalho de rate-limiter.ts).

## O que foi feito

- **`packages/pipeline/src/enrich/rate-limiter.ts`** (deliverable): token
  bucket com refill continuo, janela sincronizada com o servidor
  (observe()), piso de seguranca (default 100, nao opcional), pausa global
  por Retry-After, capacidade recalibrada por `x-ratelimit-limit`. Relogio
  injetavel (testes com relogio virtual, sem sleeps reais).
- **`packages/pipeline/src/enrich/github-client.ts`** (deliverable):
  `GitHubClient.getRepo(owner, repo)` com autenticacao GitHub App (JWT
  RS256 -> installation token, renovacao automatica com margem de 10 min),
  alimentacao do bucket pelos headers (criterio #3), piso (criterio #4),
  backoff exponencial com FULL JITTER em 403 secondary (criterio #5),
  Retry-After respeitado (criterio #6). 404/451 retornam
  resolvido-sem-linguagem SEM retry (GU-204 grava e o repo nao volta a
  fila). 403/429 esgotam MAX_RETRIES=5 e DEVOLVEM o status como resultado
  (o worker decide — criterio de GU-204: 403 gravado como resolvido).
  `githubAppConfigFromEnv` com fail-fast em credencial ausente.
- **`.env.example`**: secao "GitHub App" (GITHUB_APP_ID,
  GITHUB_APP_INSTALLATION_ID, GITHUB_APP_PRIVATE_KEY/_PATH,
  GITHUB_RATE_LIMIT_PER_HOUR=15000, GITHUB_RATE_SAFETY_FLOOR=100,
  GITHUB_API_BASE_URL) — o .env.example e contrato (riskNote de GU-007);
  credenciais nunca commitadas.
- **`index.ts`**: exports dos dois modulos (consumidos por GU-204).
- **Testes**: `github-client.test.ts` (12) + `rate-limiter.test.ts` (8) —
  20 novos; mock de API com fila de respostas (200/403/404/451/reset de
  janela, criterio #7) e relogio virtual.

## Por quê (decisoes nao obvias)

**JWT com node:crypto, zero dependencia.** Assinatura RSA PKCS#1 v1.5 e
CRUA (mesmo tamanho do modulo) — o `sign()` do Node devolve exatamente o
que o JWT espera, sem a conversao DER->raw que o ECDSA exigiria. Nao foi
adicionada lib de JWT (jose/jsonwebtoken): o projeto vive de dependencias
minimas e a parte arriscada do formato e o caso fixo RS256. O teste
VERIFICA a assinatura com chave publica (`crypto.verify`), nao so a
estrutura do token.

**Piso no LIMITER, nao no cliente.** O piso de seguranca vive no bucket:
quando a janela e conhecida e `remaining <= floor`, `acquire()` espera a
virada da janela. Nenhum caminho de request fura o piso por esquecimento —
a politica de seguranca (riskNote) e uma propriedade do bucket.

**403 e RESULTADO, nao excecao.** Apos esgotar as retentativas, o 403
volta como `{ status: 403 }` — GU-204 grava 403 como resolvido-sem-linguagem
e o repo nao re-entra na fila. Sem isso, um repo sem permissao de leitura
(privatizado / fora da install) travaria a fila para sempre.

**Full jitter em [0, base*2^n) com teto 60s.** GitHub recomenda backoff
exponencial com jitter em 403 secondary; full jitter evita a sincronizacao
de thundering herd entre requests concorrentes da mesma App.

**Margem de renovacao ESTRITA (> 10 min):** renova quando faltam <= 10 min
para expirar; no limite exato a margem vence (evita expirar durante o
request). Testado com relogio virtual (20 min restantes nao renova; 10 min
renova).

**Renovacao checada ANTES de cada request** (issueToken no inicio de
getRepo) — nao ha janela de token expirado entre chamadas.

## Criterio -> evidencia

| # | Criterio de aceite | Evidencia | Resultado |
|---|---|---|---|
| 1 | Autenticacao GitHub App (JWT -> installation token) com renovacao automatica antes do expiry | `github-client.ts` (signAppJwt RS256 + issueToken com margem 10min); testes: estrutura+assinatura verificada com chave publica; renovacao em +50min troca tok-1 por tok-2; POST access_tokens com Bearer JWT | PASS |
| 2 | Token bucket compartilhado entre replicas | DIVERGENCIA (ADR-hospedagem eliminou Redis): bucket em processo, capacidade recalibrada por x-ratelimit-limit — ver secao acima | PASS (adaptado) |
| 3 | Le x-ratelimit-remaining/reset e ajusta o ritmo dinamicamente | `observe()` por resposta; teste "200 alimenta o bucket pelos headers" + "remaining <= piso espera a virada" (janela a 1 remanescente: 2o request so sai apos o reset) | PASS |
| 4 | Nunca excede: para no piso de seguranca (default 100) | `RateLimiter.acquire` para na virada quando tokens <= floor; testes do limiter (piso) e do cliente (janela a 1) | PASS |
| 5 | Backoff exponencial com jitter em 403 secondary | testes: 403 sem Retry-After -> espera em [0, 1000) e completa; 403 persistente esgota 5 tentativas e devolve status | PASS |
| 6 | Respeita Retry-After quando presente | teste: 403 com `retry-after: 2` -> clock avanca >= 2s e o request seguinte completa | PASS |
| 7 | Teste com mock de API: 200, 403 secondary, 404 e reset de janela | MockApi (fila de respostas + tokens) + relogio virtual: todos os cenario acima | PASS |

`task.verify` (`pnpm --filter @gu/pipeline test src/enrich/github-client.test.ts`):
12/12 PASS. `pnpm -r typecheck` 5/5, `pnpm lint` limpo, `pnpm -r test` 480
verdes (schema 307 + pipeline 173 — 20 novos do GU-202) — nada quebrou.

## Nao-objetivos (escopo preservado)

- Sem Redis, sem servidor, sem replicas (ADR-hospedagem).
- Nenhuma mudanca em `packages/schema` (contrato e TILE_SCHEMA_VERSION
  intactos).
- `GU-204` (worker) nao foi tocado — consome esta API; os campos de RepoInfo
  ja sao os que o GU-204 grava em repo_languages (language, topics,
  pushed_at, http_status).
- Nenhuma lib nova no package.json (node:crypto + fetch global do Node 22).

## Arquivos

```
packages/pipeline/src/enrich/github-client.ts     (GU-202 — deliverable)
packages/pipeline/src/enrich/rate-limiter.ts      (GU-202 — deliverable)
packages/pipeline/src/enrich/github-client.test.ts (GU-202 — 12 testes)
packages/pipeline/src/enrich/rate-limiter.test.ts  (GU-202 — 8 testes)
packages/pipeline/src/index.ts                    (exports dos modulos)
.env.example                                      (secao GitHub App)
docs/progress/github-universe/GU-202/{summary.md, commands.txt}
```

## Desbloqueia

GU-204 (worker continuo de resolucao): consome `listRepoRankingPage`
(GU-201) e chama `GitHubClient.getRepo` com rate limit honesto; 404/451/403
gravados como resolvidos-sem-linguagem (repo nunca volta a fila).
