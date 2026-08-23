-- ============================================================================
-- GitHub Universe — mv_dev_commits_monthly (GU-105)
--
-- Commits por dev por mes: a base da metrica "commits totais" (lente Ascensao
-- e brilho das estrelas). Vivem no ClickHouse como agregado derivado de evento
-- (ADR-divisao-de-armazenamento) e alimentam a fatia curada dev_metrics_monthly
-- no Postgres (L3-04) — duplicacao deliberada entre stores.
--
-- Decisoes e por que:
--  * Materialized view incremental sobre events_raw: cada INSERT dispara o
--    bloco agregado dos grupos (actor_id, month) tocados — nada de full scan.
--    O backfill historico (GU-1203) alimenta a MV na propria ingestao, arquivo
--    por arquivo. SEM POPULATE: criar ANTES do backfill; re-aplicavel
--    (IF NOT EXISTS), mesmo padrao de schema.sql (GU-101).
--  * SummingMergeTree + ORDER BY (actor_id, month): criterio de aceite literal
--    (GU-105 #2). No merge, linhas do mesmo grupo sao somadas; a leitura
--    consolida com sum(commits) + GROUP BY (ou FINAL).
--  * commits = sum(push_distinct_size): o ADR-gharchive-clickhouse manda usar
--    distinct_size (commits[] trunca em 20; size infla merges entre branches).
--    Filtro event_type = 'PushEvent' na fonte: event_type e o prefixo da
--    ordering key de events_raw, o filtro e barato (GU-101 validou o plano).
--  * last_login = AggregateFunction(argMax, String, DateTime): actor_login nao
--    e chave estavel — usuarios renomeiam; sempre chavear por actor_id
--    (riskNote de GU-105). argMax por created_at dentro de cada grupo guarda o
--    login mais recente do mes; leitura usa argMaxMerge(last_login).
--    MEDIDO no ClickHouse 24.8: SimpleAggregateFunction NAO suporta argMax
--    (BAD_ARGUMENTS); AggregateFunction funciona dentro de SummingMergeTree —
--    o engine mergea os estados no merge de partes.
--
-- INTERACAO COM O REPARO DO LOADER (GU-103) — NAO IGNORAR:
--  A MV so ve INSERTs. O reparo do loader faz ALTER TABLE events_raw DELETE da
--  hora e re-insert; as linhas parciais ja contabilizadas na MV nao saem
--  (medido no 24.8: DELETE leve nao propaga para MV; nao existe
--  apply_deleted_mask nesta versao). Sem compensacao, hora reparada soma
--  duas vezes. O loader chama compensateRepairedHour
--  (packages/pipeline/src/aggregate/mv.ts) apos re-inserir a hora: apaga da MV
--  os grupos (actor_id, month) afetados e re-insere o agregado real vindo de
--  events_raw. O teste de GU-105 cobre o fluxo inteiro (hora parcial -> reparo
--  -> compensacao -> MV == agregacao direta). Nova MV sobre events_raw deve
--  herdar o mesmo padrao de compensacao.
-- ============================================================================

CREATE MATERIALIZED VIEW IF NOT EXISTS mv_dev_commits_monthly
(
    actor_id UInt32,
    month UInt32,
    commits UInt64,
    last_login AggregateFunction(argMax, String, DateTime)
)
ENGINE = SummingMergeTree
ORDER BY (actor_id, month)
AS
SELECT
    actor_id,
    toYYYYMM(created_at) AS month,
    sum(push_distinct_size) AS commits,
    argMaxState(actor_login, created_at) AS last_login
FROM events_raw
WHERE event_type = 'PushEvent'
GROUP BY actor_id, month;
