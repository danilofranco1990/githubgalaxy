-- ============================================================================
-- GitHub Universe — mv_dev_language_monthly (GU-106)
--
-- Commits por (actor_id, repo_id, mes): a materia-prima da atribuicao de
-- galaxia (lente Linguagem). Esta MV entrega os pesos por repo; a RESOLUCAO
-- para linguagem acontece em L4, via join com repo_languages (Postgres).
--
-- POR QUE CHAVEAR POR repo_id E NAO POR language (criterio GU-106 #5):
--  A linguagem NAO e conhecida no momento da ingestao — o GH Archive nao
--  carrega linguagem em PushEvent (ADR-atribuicao-de-linguagem). Ela so
--  existe em GET /repos/{owner}/{repo}, resolvida por um worker top-down com
--  orcamento de requests (~10,8M repos/mes), gravada em repo_languages.
--  Agregar por (actor_id, repo_id, month) e o que permite o join em L4 entre
--  o peso de commits do dev por repo e a linguagem resolvida do repo. Devs
--  cujos repos ainda nao foram resolvidos caem na galaxia 'unknown' (cinza,
--  honesta) — nunca numa linguagem adivinhada.
--
-- Decisoes e por que:
--  * Materialized view incremental sobre events_raw: cada INSERT dispara o
--    bloco agregado dos grupos tocados — nada de full scan. SEM POPULATE:
--    criar ANTES do backfill; re-aplicavel (IF NOT EXISTS), mesmo padrao de
--    schema.sql (GU-101).
--  * SummingMergeTree + ORDER BY (actor_id, repo_id, month): criterio GU-106
--    #4 literal — a leitura de L4 e por dev, agrupando os repos dele.
--  * commits = sum(push_distinct_size): distinct_size e a regra do
--    ADR-gharchive-clickhouse (commits[] trunca em 20; size infla merges).
--    Filtro event_type = 'PushEvent' na fonte (prefixo da ordering key).
--  * Mesma estrutura de mv_dev_commits_monthly (GU-105) + a coluna repo_id:
--    a compensacao do reparo do loader (GU-103) usa o mesmo padrao — grupos
--    (actor_id, repo_id, month) afetados apagados e re-inseridos do agregado
--    real de events_raw (DELETE leve nao propaga para MV, medido no 24.8).
-- ============================================================================

CREATE MATERIALIZED VIEW IF NOT EXISTS mv_dev_language_monthly
(
    actor_id UInt32,
    repo_id  UInt32,
    month    UInt32,
    commits  UInt64
)
ENGINE = SummingMergeTree
ORDER BY (actor_id, repo_id, month)
AS
SELECT
    actor_id,
    repo_id,
    toYYYYMM(created_at) AS month,
    sum(push_distinct_size) AS commits
FROM events_raw
WHERE event_type = 'PushEvent'
GROUP BY actor_id, repo_id, month;
