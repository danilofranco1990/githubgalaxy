-- Sync de repos, orgs e metricas mensais (GU-304): stage persistente do sync
-- de repos + contagens genericas de nao-resolvidos no pipeline_runs.
--
-- O sync de devs (GU-303) criou sync_cursors + devs_sync_stage chaveados por
-- scan_id (migration 006). O sync de REPOS herda o mesmo padrao — 50M repos,
-- horas de parede, e o upsert final so pode ser atomico se as paginas
-- acumularem num stage persistente antes do commit:
--   * repos_sync_stage: linhas prontas para upsert (owner ja resolvido).
--   * repos_sync_unresolved: repos lidos da fonte mas SEM owner resolvido
--     (owner login ausente de devs — org ainda nao sincronizado, ou dev sem
--     registro). Nao sao inseridos (repos.owner_dev_id e NOT NULL); ficam
--     auditaveis aqui, nunca descartados em silencio (regra 6).
--
-- O sync de ORGS nao usa stage: todas as escritas sao upserts/inserts por
-- linha idempotentes (nada e deletado), entao um run interrompido converge por
-- re-execucao — o mesmo argumento do sync de metricas (sync-metrics.ts).
--
-- pipeline_runs.unresolved: contagem generica de linhas lidas sem resolucao
-- (owner de repo, membro de org fora de devs). Reusa o padrao de colunas
-- dedicadas da migration 006; o sync de devs continua usando sem_login.
--
-- SQL estrito e forward-only (runner do GU-203 aplica sozinho e registra em
-- schema_migrations): sem IF NOT EXISTS — a idempotencia e do runner, nao do SQL.
CREATE TABLE repos_sync_stage (
  scan_id UUID NOT NULL,
  repo_id BIGINT NOT NULL,
  name TEXT NOT NULL,
  owner_dev_id BIGINT NOT NULL,
  language TEXT,
  stars INT NOT NULL,
  forks INT NOT NULL,
  orbit_radius REAL NOT NULL,
  orbit_speed REAL NOT NULL,
  orbit_eccentricity REAL NOT NULL,
  PRIMARY KEY (scan_id, repo_id)
);

CREATE TABLE repos_sync_unresolved (
  scan_id UUID NOT NULL,
  repo_id BIGINT NOT NULL,
  name TEXT NOT NULL,
  reason TEXT NOT NULL,
  PRIMARY KEY (scan_id, repo_id)
);

ALTER TABLE pipeline_runs ADD COLUMN unresolved BIGINT NOT NULL DEFAULT 0;
