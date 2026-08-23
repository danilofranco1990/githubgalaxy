-- ============================================================================
-- GitHub Universe — events_raw.action (GU-701)
--
-- Coluna `action` em events_raw: payload.action dos eventos de issues/PR.
-- Instalacoes NOVAS ja a recebem do schema.sql canonico (que e a fonte de
-- verdade do shape). Instalacoes EXISTENTES aplicam este ALTER uma vez.
--
-- Decisoes e por que:
--  * LowCardinality(String) CODEC(ZSTD): o vocabulario de action e pequeno
--    (opened/closed/reopened/merged/labeled/assigned/... ~15 valores) — o
--    mesmo criterio de event_type (schema.sql GU-101). CODEC ZSTD por ser
--    string.
--  * Sem DEFAULT: o parser (packages/pipeline/src/ingest/parser.ts) SEMPRE
--    preenche action ('' para tipos sem action) — coluna sem default evita
--    valor inventado por INSERT fora do parser.
--  * Re-aplicavel (IF NOT EXISTS): mesmo padrao do schema.sql (GU-101).
--
-- O ALTER nao propaga para as materialized views existentes (mv_repo_moons e
-- criada apos este ALTER — ver mv_repo_moons.sql). A compensacao do reparo de
-- hora (mv.ts, REPAIRABLE_MVS) espelha o WHERE da definicao da MV.
-- ============================================================================

ALTER TABLE events_raw
    ADD COLUMN IF NOT EXISTS action LowCardinality(String) CODEC(ZSTD);