-- ============================================================================
-- GitHub Universe — mv_repo_stars (GU-106)
--
-- Stars e forks acumulados por repo: alimentam a lente "Impacto" e o tamanho
-- dos planetas (SDD Secao 2/5). Vivem no ClickHouse como agregado derivado de
-- evento (ADR-divisao-de-armazenamento); a leitura de L3 e por repo (criterio
-- GU-106 #3) — o join com repo_languages (Postgres) da atribuicao de linguagem
-- usa o mesmo repo_id.
--
-- Decisoes e por que:
--  * Materialized view incremental sobre events_raw: cada INSERT dispara o
--    bloco agregado dos repos tocados — nada de full scan. O backfill
--    historico (GU-1203) alimenta a MV na propria ingestao, arquivo por
--    arquivo. SEM POPULATE: criar ANTES do backfill; re-aplicavel
--    (IF NOT EXISTS), mesmo padrao de schema.sql (GU-101).
--  * SummingMergeTree + ORDER BY (repo_id): criterio GU-106 #3 literal. No
--    merge, linhas do mesmo repo sao somadas; a leitura consolida com
--    sum(stars), sum(forks) + GROUP BY (ou FINAL).
--  * stars = countIf(event_type = 'WatchEvent'), forks = countIf(event_type =
--    'ForkEvent'): cada WatchEvent e um star recebido, cada ForkEvent e um
--    fork (ADR-gharchive-clickhouse: WatchEvent alimenta a lente Impacto).
--    Filtro na fonte: event_type e o prefixo da ordering key de events_raw
--    (GU-101 validou o plano).
--  * NOTA HONESTA (limite do schema atual): o GH Archive tambem emite
--    WatchEvent com payload.action = 'deactivated' (unstar). events_raw
--    (GU-101) nao tem coluna de action, entao um unstar aparece como star —
--    superestimativa local de stars, aceita no schema atual. Filtrar exigiria
--    coluna nova no parser e no schema (fora do escopo; registrado, nao
--    escondido).
--
-- INTERACAO COM O REPARO DO LOADER (GU-103) — NAO IGNORAR:
--  A MV so ve INSERTs. O reparo do loader faz ALTER TABLE events_raw DELETE da
--  hora e re-insert; as linhas parciais ja contabilizadas na MV nao saem
--  (medido no 24.8: DELETE leve nao propaga para MV). Sem compensacao, hora
--  reparada soma duas vezes. O loader chama compensateRepairedHour
--  (packages/pipeline/src/aggregate/mv.ts) apos re-inserir a hora: apaga da MV
--  os grupos repo_id afetados (a MV nao tem dimensao de mes — o grupo e o repo
--  inteiro, que soma todos os eventos da historia) e re-insere o agregado real
--  vindo de events_raw. Idempotente: recompor de novo produz o mesmo estado.
-- ============================================================================

CREATE MATERIALIZED VIEW IF NOT EXISTS mv_repo_stars
(
    repo_id UInt32,
    stars   UInt64,
    forks   UInt64
)
ENGINE = SummingMergeTree
ORDER BY (repo_id)
AS
SELECT
    repo_id,
    countIf(event_type = 'WatchEvent') AS stars,
    countIf(event_type = 'ForkEvent') AS forks
FROM events_raw
WHERE event_type IN ('WatchEvent', 'ForkEvent')
GROUP BY repo_id;
