-- ============================================================================
-- GitHub Universe — mv_repo_moons (GU-701)
--
-- Contagens brutas de issues/PRs por repo, por (event_type, action): a
-- materia-prima das "luas" do painel de detalhe (issues_open/prs_open em
-- repos, migration 015). O DELTA de abertos (opened + reopened - closed
-- [- merged]) e computado NO TS do sync-moons — regra inviolavel #2: o SQL so
-- agrega contagens brutas countIf por tipo/action; formula de negocio nunca
-- vive no SQL como fonte unica.
--
-- Decisoes e por que:
--  * Materialized view incremental sobre events_raw (mesmo padrao das demais
--    MVs de L3): cada INSERT dispara o bloco agregado dos repos tocados. SEM
--    POPULATE: criar ANTES do backfill; re-aplicavel (IF NOT EXISTS).
--  * SummingMergeTree + ORDER BY (repo_id): mesma mecanica de mv_repo_stars.
--    No merge, linhas do mesmo repo sao somadas; a leitura consolida com
--    sum + GROUP BY.
--  * countIf por (event_type, action): o parser (GU-701) so carrega action
--    em IssuesEvent/PullRequestEvent; o WHERE da fonte filtra so os pares
--    que o sync-moons consome — a MV nunca tem linha com action irrelevante.
--    Vocabulario medido em amostra real (2026-08-03-00): IssuesEvent
--    assigned/closed/labeled/opened/unlabeled + reopened (raro); PullRequestEvent
--    assigned/closed/labeled/merged/opened/reopened/unlabeled. As 7 colunas
--    abaixo sao os pares que entram na formula do delta de abertos.
--  * NOTA HONESTA (limitacao da fonte, vai para o relatorio do build): o
--    delta so vale para a janela ingerida do GH Archive (que comeca em
--    2011-02-12). Issues/PRs abertos ANTES do inicio do archive nao tem
--    evento 'opened' aqui — subestimativa estrutural. E a janela de ingestao
--    local e parcial (GU-108 bloqueia o backfill completo): 'closed'/'merged'
--    podem superar 'opened' na janela -> delta negativo -> clamp no TS com
--    log ALTO (nunca silencioso).
--  * PR merged NAO emite 'closed' (medido: 48 merged vs 8 closed numa hora) —
--    por isso a formula de PRs tem '- merged' alem de '- closed'.
--
-- INTERACAO COM O REPARO DO LOADER (GU-103) — NAO IGNORAR:
--  A MV so ve INSERTs. O reparo do loader faz ALTER TABLE events_raw DELETE da
--  hora e re-insert; as linhas parciais ja contabilizadas na MV nao saem
--  (medido no 24.8: DELETE leve nao propaga para MV). Sem compensacao, hora
--  reparada soma duas vezes. O loader chama compensateRepairedHour
--  (packages/pipeline/src/aggregate/mv.ts) apos re-inserir a hora: a MV nova
--  deve entrar em REPAIRABLE_MVS com case proprio em compensateOneMv — sem
--  dimensao de mes (o grupo e o repo inteiro, como mv_repo_stars).
-- ============================================================================

CREATE MATERIALIZED VIEW IF NOT EXISTS mv_repo_moons
(
    repo_id          UInt32,
    issues_opened    UInt64,
    issues_reopened  UInt64,
    issues_closed    UInt64,
    prs_opened       UInt64,
    prs_reopened     UInt64,
    prs_closed       UInt64,
    prs_merged       UInt64
)
ENGINE = SummingMergeTree
ORDER BY (repo_id)
AS
SELECT
    repo_id,
    countIf(event_type = 'IssuesEvent' AND action = 'opened') AS issues_opened,
    countIf(event_type = 'IssuesEvent' AND action = 'reopened') AS issues_reopened,
    countIf(event_type = 'IssuesEvent' AND action = 'closed') AS issues_closed,
    countIf(event_type = 'PullRequestEvent' AND action = 'opened') AS prs_opened,
    countIf(event_type = 'PullRequestEvent' AND action = 'reopened') AS prs_reopened,
    countIf(event_type = 'PullRequestEvent' AND action = 'closed') AS prs_closed,
    countIf(event_type = 'PullRequestEvent' AND action = 'merged') AS prs_merged
FROM events_raw
WHERE (event_type = 'IssuesEvent' AND action IN ('opened', 'reopened', 'closed'))
   OR (event_type = 'PullRequestEvent' AND action IN ('opened', 'reopened', 'closed', 'merged'))
GROUP BY repo_id;