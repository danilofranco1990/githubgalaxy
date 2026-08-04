-- Cobertura da metrica de commits por hora (GU-109, ADR-20260802).
--
-- O GH Archive removeu payload.distinct_size do PushEvent em ~2025-11; a metrica
-- de commits fica oficialmente INDISPONIVEL para esses eventos (nunca inventada —
-- regras 6/7). O loader conta, por hora ingerida, quantos PushEvents foram
-- parseados (pushes_total) e quantos sem contagem conhecida (pushes_without_count).
-- O manifest (meta.commit_coverage) deriva daqui a cobertura da janela.
--
-- SQL estrito e forward-only (runner do GU-203 aplica sozinho e registra em
-- schema_migrations): sem IF NOT EXISTS — a idempotencia e do runner, nao do SQL.
ALTER TABLE pipeline_runs ADD COLUMN pushes_total BIGINT NOT NULL DEFAULT 0;
ALTER TABLE pipeline_runs ADD COLUMN pushes_without_count BIGINT NOT NULL DEFAULT 0;
