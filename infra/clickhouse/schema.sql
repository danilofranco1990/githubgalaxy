-- ============================================================================
-- GitHub Universe — Schema ClickHouse
--
-- events_raw: evento bruto do GH Archive, append-only (ADR-divisao-de-
-- armazenamento). Toda agregacao deriva daqui via materialized views (L3).
--
-- Decisoes e por que:
--  * MergeTree + PARTITION BY toYYYYMM(created_at): backfill historico e
--    retomavel por particao; DROP PARTITION permite esquecer janelas.
--  * ORDER BY (event_type, repo_name, created_at): fixado pelo ADR e validado
--    contra as queries de L3 — todas filtram event_type por igualdade antes
--    de agrupar (PushEvent para commits, WatchEvent para stars); repo_name
--    como 2a chave serve o GROUP BY repo_name da atribuicao de linguagem
--    (ADR-atribuicao-de-linguagem) e created_at fecha o range temporal.
--  * event_type LowCardinality(String): ~20 valores distintos em 9B linhas
--    (referencia: dataset github_events da ClickHouse).
--  * Codecs por coluna: ZSTD para strings, DoubleDelta para created_at
--    (monotono dentro da chave de ordenacao).
--  * Sem TTL: dado historico nao expira (GU-101).
-- ============================================================================

CREATE TABLE IF NOT EXISTS events_raw
(
    event_id           UInt64,
    event_type         LowCardinality(String) CODEC(ZSTD),
    actor_id           UInt32,
    actor_login        String CODEC(ZSTD),
    repo_id            UInt32,
    repo_name          String CODEC(ZSTD),
    org_id             Nullable(UInt32),
    created_at         DateTime CODEC(DoubleDelta, ZSTD),
    push_distinct_size UInt16,
    push_size          UInt16,
    ref                String CODEC(ZSTD),
    action             LowCardinality(String) CODEC(ZSTD)
)
ENGINE = MergeTree
PARTITION BY toYYYYMM(created_at)
ORDER BY (event_type, repo_name, created_at)
SETTINGS index_granularity = 8192;
