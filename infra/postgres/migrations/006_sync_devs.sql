-- Sync ClickHouse -> Postgres (GU-303): cursor de retomada + contagens do run.
--
-- Duas responsabilidades do sync de `devs`:
--  * sync_cursors: a retomada do sync (aceite #6 — "interrompivel e retomavel
--    por cursor"). O sync le mv_dev_totals em paginas ORDER BY actor_id; a
--    cada pagina bem-sucedida grava aqui o ultimo actor_id processado. Se o
--    processo morrer no meio (30M devs, horas de parede), o proximo run
--    retoma do cursor sem reler o que ja passou. O numero cabe em BIGINT
--    (o dominio do actor_id GitHub e u32, regra devs_dev_id_u32_check).
--    Stage abstrato: GU-304 (sync de repos/orgs) reusa a mesma tabela com
--    stage proprio, em vez de uma coluna nova por sync.
--  * pipeline_runs.lidos/inseridos/atualizados/marcados/sem_login: contagens
--    do run (aceite #5). Seguem o precedente da migration 002 (GU-109) de
--    colunas dedicadas por metrica; `rows` continua sendo a contagem primaria
--    (lidos) e a duracao deriva de started_at/finished_at.
--
-- O stage e PERSISTENTE e chaveado por scan_id, nao uma TEMP TABLE por run:
-- a temp table morre com a sessao, entao um run interrompido apos N paginas
-- perderia a fatia ja lida — o run seguinte retomaria do cursor com o stage
-- vazio e os devs da fatia anterior ficariam defasados para sempre (corte
-- silencioso, regra 6). Com o stage persistente, um scan (uuid) acumula
-- paginas de runs seguidos ate completar; so um scan COMPLETO vira upsert +
-- mark. Orfaos de scans abortados sao purgados no commit do proximo scan.
--
-- SQL estrito e forward-only (runner do GU-203 aplica sozinho e registra em
-- schema_migrations): sem IF NOT EXISTS — a idempotencia e do runner, nao do SQL.
CREATE TABLE sync_cursors (
  stage TEXT PRIMARY KEY,
  cursor_value BIGINT NOT NULL,
  scan_id UUID NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE devs_sync_stage (
  scan_id UUID NOT NULL,
  dev_id BIGINT NOT NULL,
  login TEXT NOT NULL,
  commits_total BIGINT NOT NULL,
  commits_12m BIGINT NOT NULL,
  repos_count BIGINT NOT NULL,
  stars_received BIGINT NOT NULL,
  PRIMARY KEY (scan_id, dev_id)
);

CREATE TABLE devs_sync_unresolved (
  scan_id UUID NOT NULL,
  dev_id BIGINT NOT NULL,
  PRIMARY KEY (scan_id, dev_id)
);

ALTER TABLE pipeline_runs ADD COLUMN lidos BIGINT NOT NULL DEFAULT 0;
ALTER TABLE pipeline_runs ADD COLUMN inseridos BIGINT NOT NULL DEFAULT 0;
ALTER TABLE pipeline_runs ADD COLUMN atualizados BIGINT NOT NULL DEFAULT 0;
ALTER TABLE pipeline_runs ADD COLUMN marcados BIGINT NOT NULL DEFAULT 0;
ALTER TABLE pipeline_runs ADD COLUMN sem_login BIGINT NOT NULL DEFAULT 0;