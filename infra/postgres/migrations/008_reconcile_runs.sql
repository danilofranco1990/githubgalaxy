-- Reconciliacao ClickHouse vs Postgres (GU-305, L3-05): auditoria dos runs de
-- reconciliacao e dos devs divergentes, para diagnostico.
--
-- A duplicacao ClickHouse -> Postgres e DELIBERADA (ADR-20260728-divisao-de-
-- armazenamento, consequencia negativa): ClickHouse e o dono das agregacoes e
-- o Postgres guarda a fatia curada copiada pelo sync (GU-303). A divergencia
-- silenciosa entre os dois e o risco R-08 do plano ("a UI mostra um numero e o
-- universo mostra outro"). O teste de reconciliacao (GU-305) roda ao fim de
-- cada pipeline run e persiste aqui a auditoria que o alerta promete:
--
--   * reconcile_runs: UM registro por execucao — status ('ok' | 'divergent'),
--     limiar usado, tamanho da amostra, contagens dos dois lados, divergencia
--     relativa das contagens e de cada metrica (commits_total, commits_12m),
--     quantidade de devs divergentes.
--   * reconcile_divergences: CADA (dev_id, metrica) que estourou o limiar,
--     com esperado (ClickHouse) vs atual (Postgres) e a divergencia — o que
--     permite diagnosticar exatamente quem divergiu e em quanto (aceite #5
--     "divergencia gera alerta com os dev_ids divergentes registrados").
--
-- metric 'missing_in_postgres' marca o dev que o ClickHouse tem (com login,
-- dentro do contrato do sync GU-303) e o Postgres nao — a divergencia de 100%
-- do sync parado no meio.
--
-- SEM FK para devs: a fatia e mutavel (marcados permanecem com commits_12m=0,
-- orgs entram por sync-orgs) e um dev pode sumir numa migracao futura — a
-- auditoria nao pode bloquear isso. ON DELETE CASCADE no run preserva a
-- auditoria por run sem orfaos.
--
-- SQL estrito e forward-only (runner do GU-203 aplica sozinho e registra em
-- schema_migrations): sem IF NOT EXISTS — a idempotencia e do runner, nao do SQL.
CREATE TABLE reconcile_runs (
  run_id BIGSERIAL PRIMARY KEY,
  status TEXT NOT NULL,
  threshold DOUBLE PRECISION NOT NULL,
  sample_size INT NOT NULL,
  compared_devs INT NOT NULL,
  missing_in_postgres INT NOT NULL,
  without_login INT NOT NULL,
  pg_dev_count BIGINT NOT NULL,
  ch_dev_count BIGINT NOT NULL,
  counts_divergence DOUBLE PRECISION NOT NULL,
  commits_total_divergence DOUBLE PRECISION NOT NULL,
  commits_12m_divergence DOUBLE PRECISION NOT NULL,
  divergent_rows INT NOT NULL,
  started_at TIMESTAMPTZ NOT NULL,
  finished_at TIMESTAMPTZ NOT NULL
);

CREATE TABLE reconcile_divergences (
  run_id BIGINT NOT NULL REFERENCES reconcile_runs(run_id) ON DELETE CASCADE,
  dev_id BIGINT NOT NULL,
  metric TEXT NOT NULL,
  expected BIGINT NOT NULL,
  actual BIGINT NOT NULL,
  divergence DOUBLE PRECISION NOT NULL,
  PRIMARY KEY (run_id, dev_id, metric)
);