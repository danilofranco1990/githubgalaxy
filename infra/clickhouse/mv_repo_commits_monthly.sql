-- ============================================================================
-- GitHub Universe — mv_repo_commits_monthly (GU-201)
--
-- Commits por repo por mes: a fila de enriquecimento de linguagem (GU-201) e
-- a "Fase 1 — ranquear repos por peso de evento" do ADR-atribuicao-de-linguagem.
-- O worker top-down (GU-204) consome esse ranking em ordem decrescente de peso
-- e resolve linguagem via GET /repos/{owner}/{repo}, gravando o cache permanente
-- em repo_languages (Postgres).
--
-- Por que uma MV e NAO a varredura de events_raw: MEDIDO no ClickHouse 24.8
-- local (dados reais, 30d, ~110M push events): a query direta
-- GROUP BY repo_id ORDER BY sum(distinct_size) DESC levou ~9.2s; escalada para a
-- base completa (~1.5B+ PushEvents na janela de 24m) da ~2min+ — estouraria o
-- criterio GU-201 #4 (< 60s na base completa). A MV pre-agregada mensal deixa a
-- leitura do ranking em ~milhoes de linhas (24 meses x repos ativos), nao
-- bilhoes de eventos. Mesmo padrao de GU-105/GU-106.
--
-- Decisoes e por que:
--  * Materialized view incremental sobre events_raw, SEM POPULATE: criar ANTES
--    do backfill; o backfill (GU-1203) alimenta a MV na propria ingestao,
--    arquivo por arquivo. IF NOT EXISTS, re-aplicavel.
--  * SummingMergeTree + ORDER BY (repo_id, month): grupo = (repo_id, month).
--    No merge, linhas do mesmo grupo sao somadas; a leitura consolida com
--    sum(commits)/sum(pushes) + GROUP BY / HAVING (ou FINAL).
--  * commits = sum(push_distinct_size): ADR-gharchive-clickhouse — size infla
--    merges entre branches e commits[] trunca em 20; distinct_size e a fonte.
--    Filtro event_type = 'PushEvent' na fonte (prefixo da ordering key).
--  * repo_name_state = AggregateFunction(argMax, String, DateTime): repos podem
--    ser renomeados — a mesma regra do actor_login (riskNote de GU-105) vale
--    para repo_name: sempre chavear por repo_id, guardando o nome mais recente
--    via argMax por created_at; leitura usa argMaxMerge(repo_name_state).
--  * JANELA DE 24 MESES E MENSAL (aproximacao documentada): a MV so tem
--    dimensao mensal. O ranking filtra `month >= toYYYYMM(now() - INTERVAL 24
--    MONTH)`; isso inclui o mes de fronteira INTEIRO (bias limitado ao mes
--    limite, irrelevante para ordem de prioridade da fila). O mesmo recorte de
--    janela e usado por GU-205 (cobertura) para manter a razao coerente.
--  * NOTA HONESTA (ADR-20260802-re-sourcing-commits): PushEvents do formato
--    novo (>= ~2025-11) NAO carregam payload.distinct_size — push_distinct_size
--    fica 0 e commits soma 0 na janela recente. O ranking ordena pelo peso
--    DISPONIVEL; a cobertura da metrica e reportada pelo GU-109/commit_coverage.
--    Nunca inventar numero (regras 6/7).
--
-- INTERACAO COM O REPARO DO LOADER (GU-103) — NAO IGNORAR:
--  A MV so ve INSERTs. O reparo de hora apaga de events_raw e re-insere; sem
--  compensacao a hora reparada soma duas vezes (padrao de GU-105/106). A MV
--  herda o mesmo contrato: compensateRepairedHour apaga os grupos
--  (repo_id, month) afetados e re-insere o agregado real do MES INTEIRO vindo
--  de events_raw. O re-INSERT espelha o WHERE event_type='PushEvent' da
--  definicao — sem isso, um repo tocado pela hora mas sem PushEvent no mes
--  ganharia linha falsa commits=0 (adversarial pego em GU-106).
-- ============================================================================

CREATE MATERIALIZED VIEW IF NOT EXISTS mv_repo_commits_monthly
(
    repo_id UInt32,
    month UInt32,
    commits UInt64,
    pushes UInt64,
    repo_name_state AggregateFunction(argMax, String, DateTime)
)
ENGINE = SummingMergeTree
ORDER BY (repo_id, month)
AS
SELECT
    repo_id,
    toYYYYMM(created_at) AS month,
    sum(push_distinct_size) AS commits,
    count() AS pushes,
    argMaxState(repo_name, created_at) AS repo_name_state
FROM events_raw
WHERE event_type = 'PushEvent'
GROUP BY repo_id, month;