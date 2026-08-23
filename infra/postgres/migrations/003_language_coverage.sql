-- Historico da cobertura de linguagem (GU-205, ADR-atribuicao-de-linguagem).
--
-- A metrica language_coverage_pct = commits em repos com language resolvida /
-- commits totais na janela de 24 meses e persistida aqui a cada execucao do
-- `pnpm pipeline coverage` (ou do gate de build-universe, GU-605), para
-- acompanhar a evolucao da cobertura ao longo dos meses — o worker de resolucao
-- (GU-204) preenche repo_languages continuamente e a cobertura sobe.
--
-- SQL estrito e forward-only (runner do GU-203 aplica sozinho e registra em
-- schema_migrations): sem IF NOT EXISTS — a idempotencia e do runner, nao do SQL.
--
-- * coverage_pct NULL quando a metrica de commits esta indisponivel na janela
--   (commits_total = 0, formato novo do GH Archive — ADR-20260802). Gravar NULL
--   e honesto: um registro com coverage_pct 0 pareceria cobertura medida.
-- * commit_metric_status espelha o GU-109 ('complete'|'partial'|'unavailable').
-- * by_language e JSONB: o breakdown por linguagem candidata, nao-normalizado
--   de proposito (devia cambiar a cada execucao e nao e consultado em join).
CREATE TABLE language_coverage_history (
    id BIGSERIAL PRIMARY KEY,
    measured_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    window_start DATE NOT NULL,
    window_end DATE NOT NULL,
    window_months INT NOT NULL,
    commit_metric_status TEXT NOT NULL,
    commits_total BIGINT NOT NULL,
    commits_resolved BIGINT NOT NULL,
    coverage_pct DOUBLE PRECISION,
    pushes_total BIGINT NOT NULL,
    pushes_resolved BIGINT NOT NULL,
    repos_resolved_with_language BIGINT NOT NULL,
    by_language JSONB NOT NULL
);