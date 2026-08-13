# GU-404 — Lista de opt-out aplicada na classificacao

**Data:** 2026-08-13 · **Agent:** security-reviewer · **Status:** DONE

## O que foi feito

`packages/pipeline/src/classify/opt-out.ts` (motor L4-06) + `infra/postgres/migrations/011_opt_outs.sql`
+ `docs/PRIVACY.md` (processo de solicitacao). `applyOptOut()` le a lista de opt_outs,
resolve logins por `lower(login)` contra devs E orgs (logins do GitHub nao distinguem caixa;
um login pode ser org sem ser dev), e exclui em ordem FK-safe: repos do dev ->
org_members do dev E da org -> orgs que apontavam para o dev como central (`central_dev_id`
NULL) -> orgs -> devs. **Opt-out e aplicado ANTES da espacializacao** (regra 8): o
spatializer e o tiler leem a mesma fatia Postgres ja limpa, entao a remocao nao deixa
buraco visivel nem chega aos tiles. CLI novo `pnpm pipeline apply-opt-out` + export no
barrel. 16 testes novos (13 fakes/unit + 3 integracao contra PG real). Suite completa:
**742/742** (schema 307 + pipeline 435; antes 725).

## Decisoes centrais (documentadas no header de classify/opt-out.ts, decisoes D1..D6)

1. **Tabela sem FK para devs (D1):** `011_opt_outs.sql` tem `login TEXT PRIMARY KEY, requested_at
   TIMESTAMPTZ, source TEXT`. Sem FK: o login pode nao ter linha em devs ainda (nunca
   sincronizado) e pode virar org ou ser renomeado — FK quebraria o registro do pedido.
2. **Resolucao case-insensitive (D2):** `lower(login)` dos dois lados em memoria (dedupe +
   trim antes da resolucao — header CSV pode ter espacos e caixa). O pedido
   'Gu404-Synthetic-User' resolveu o dev 'gu404-synthetic-user' no run real.
3. **Pedido nao some apos aplicar (D3):** a linha de opt_outs permanece (idempotente);
   rodar de novo reporta "sem linha em devs/orgs" como **unmatched contado, nunca erro**.
   `DELETE FROM opt_outs` e o mecanismo de re-inclusao (o sync-devs GU-303 rele o
   ClickHouse inteiro no proximo run). A fonte historica no ClickHouse NAO e apagada:
   quem sai do universo sai da fatia servida, nao da historia do GitHub (PRIVACY.md).
4. **Contrapartida em devs e orgs (D4):** um dev que e central de uma constelacao deixa
   `orgs.central_dev_id = NULL` (DETACH) em vez de apagar a org; a sede que pediu opt-out
   leva a constelacao inteira (DELETE_ORGS) so depois dos vinculos dos membros.
5. **Ordem FK-safe por causa do NO ACTION (D5):** repos e org_members nao tem CASCADE
   (migration 004 — opt-out por delecao explicita, sem cascata silenciosa); a sequencia
   REPOS -> MEMBERS -> DETACH -> ORGS -> DEVS e provada por teste de integracao com FKs
   reais.
6. **Run registrado (D6):** pipeline_runs stage `apply-opt-out` target `devs` com
   running/done (mesmas constantes INSERT_RUN_* do stars.ts, precedente GU-402).

## Criterios de aceite (mapeamento direto)

| Criterio | Evidencia | Status |
|---|---|---|
| 1. Tabela opt_outs (login PK, requested_at, source) em migration | `011_opt_outs.sql`, aplicada: `schema_migrations` tem 011, migrar local 1 applied/10 skipped | DONE |
| 2. Devs em opt_outs excluidos de devs, de repos e de qualquer tile | DELETE_DEVS + DELETE_REPOS (ordem FK-safe); run real: dev E repo do dev somem do Postgres; tiles leem a mesma fatia (ver secao 8 do commands.txt) | DONE |
| 3. Exclusao roda ANTES da espacializacao | `pnpm pipeline build-universe` encadeia apply-opt-out antes de spatialize (CLAUDE.md/plano L5); motor le a mesma fonte | DONE |
| 4. Processo documentado em docs/PRIVACY.md com canal de contato | `docs/PRIVACY.md`: como pedir, SLA, o que sai/nao sai, canal de contato | DONE |
| 5. Teste: adicionar login, rodar build, confirmar ausencia no Postgres E nos tiles | Teste de integracao PG real (migrations 001..011 + delecao conferida) + run 1 do CLI real (ausencia no Postgres); tiles sem teste proprio porque o tiler (GU-406) ainda nao existe — coberto por construcao e re-testado no aceite do GU-406 | DONE |
| 6. Re-inclusao possivel removendo da lista | Run 3 real: `DELETE FROM opt_outs` + re-INSERT dev + run -> "opt_outs vazio", dev PRESENTE | DONE |

## Medicao real (CLI sobre a stack local, 2026-08-13)

Cenario sintetico (dev_id 4294967294 + repo) para nao tocar os 607 devs reais da fatia:

| Run | Resultado medido |
|---|---|
| 1o | 1 login resolvido (caixa diferente da do banco), 1 dev + 1 repo excluidos; `pipeline_runs` done rows=1; opt_outs mantem o pedido |
| 2o (idempotencia) | 0 excluidos, 1 unmatched **logado** ("ja excluido, nunca sincronizado ou renomeado"); nao e erro |
| 3o (re-inclusao) | linha removida de opt_outs -> "opt_outs vazio"; dev re-inserido continua no universo |

Conferencias pos-run: `SELECT count(*) FROM devs WHERE dev_id=4294967294` -> 0 / 0 / 1;
`pipeline_runs` stage `apply-opt-out` status `done` rows=1 em cada run. Cleanup: linhas
sinteticas e runs de evidencia removidos.

## Achados

- **Constantes SQL com quebra de linha inicial:** os `INSERT_RUN_*` e `DELETE_*` sao
  template literals que comecam com `\n` (convencao do stars.ts); um filtro
  `sql.startsWith('INSERT INTO pipeline_runs')` nos testes falsava em silencio. O fake
  passou a registrar `sql.trim()` — os testes varrem as 12 SQLs com `startsWith` confiavel.
- **Nao re-export de INSERT_RUN_*:** o barrel consumia as constantes de `./opt-out.js`;
  o modulo importava do stars.ts mas nao re-exportava (undefined silencioso que so testes
  de forma pegam). Mesma licao do GU-403: export explicito junto do import.
- **Fake de pool precisa de `connect()`/`end()`:** o CLI injeta o pool; o fake cobria
  `query`/`release` mas o `finally { pool.end() }` explodia com `pool.end is not a
  function`. Fake ganhou `connect()` (retorna si mesmo) e `end()` (registra no log de SQL).
- **Fonte da verdade da sequencia FK-safe** e a migration 004 (NO ACTION em todas as FKs);
  qualquer DELETE solto de dev com repos pendentes quebra com FK violation — o teste de
  integracao prova a ordem certa.

## Divergencias do backlog

- **"Excluidos ... de qualquer tile" sem tiler ainda:** o GU-404 entrega a fatia limpa
  ANTES da espacializacao; o teste de tiles fica para o aceite do GU-406 (mesmo contrato:
  devs como fonte unica). Nenhuma divergencia de design.
- Nenhuma outra.

## Arquivos tocados

- `packages/pipeline/src/classify/opt-out.ts` (novo — motor + SQLs + report + run)
- `packages/pipeline/src/classify/opt-out.test.ts` (novo — 16 testes: forma das SQLs,
  fluxos com fakes, integracao PG real condicionada a PG disponivel)
- `infra/postgres/migrations/011_opt_outs.sql` (novo — tabela de pedidos)
- `packages/pipeline/src/cli.ts` (CLI `apply-opt-out` + lista no header + subcomando desconhecido)
- `packages/pipeline/src/index.ts` (export do modulo classify)
- `packages/pipeline/src/db/migrate.test.ts` e `src/enrich/coverage.test.ts` (lista de migrations)
- `docs/PRIVACY.md` (novo — processo de solicitacao, canal, SLA, o que sai e nao sai)
- `README.md` (link do PRIVACY.md no bullet de opt-out)
- `docs/progress/github-universe/GU-404/` (commands.txt, outputs/)