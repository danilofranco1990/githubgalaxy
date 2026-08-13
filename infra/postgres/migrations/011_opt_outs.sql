-- Lista de exclusao (opt-out) — GU-404 (L4-06).
--
-- Devs que pediram para sair do universo. Cada linha = um pedido:
--   * login         — o login COMO FOI SOLICITADO. Logins do GitHub nao
--                     distinguem caixa: a resolucao em opt-out.ts compara
--                     lower(login) dos dois lados, entao 'Torvalds' e
--                     'torvalds' resolvem o mesmo dev (remove em silencio o
--                     risco de um pedido falhar por diferenca de caixa).
--   * requested_at  — quando o pedido chegou (auditoria + SLA do PRIVACY.md).
--   * source        — canal do pedido (issue, e-mail, formulario). Livre,
--                     mesma logica de color_class (migration 004): vocabulario
--                     nao e contrato aqui, e o canal era aberto na epoca.
--
-- SEM FK para devs: o login pode nao ter linha em devs ainda (dev nunca
-- sincronizado) e um login pode virar org ou ser renomeado — FK quebraria o
-- registro do pedido. A resolucao e por lower(login) em tempo de build.
--
-- Re-inclusao: remover a linha devolve o dev ao universo no proximo sync
-- (sync-devs relê o ClickHouse inteiro; repos/orgs no sync-universe). A
-- remocao NAO apaga do ClickHouse — a fonte historica fica, quem sai do
-- universo sai da fatia servida (ver docs/PRIVACY.md).
--
-- SQL estrito e forward-only (runner do GU-203 aplica sozinho e registra em
-- schema_migrations): sem IF NOT EXISTS — a idempotencia e do runner, nao do SQL.
CREATE TABLE opt_outs (
  login TEXT PRIMARY KEY,
  requested_at TIMESTAMPTZ NOT NULL,
  source TEXT NOT NULL
);