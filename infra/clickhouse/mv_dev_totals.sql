-- ============================================================================
-- GitHub Universe — mv_dev_totals (GU-107)
--
-- Totais CORRENTES por dev: a fatia que alimenta o Postgres (devs, GU-303) e
-- de la a cor (commits_total), o brilho (commits_12m), o painel lateral e a
-- lente Impacto (repos_count, stars_received) (SDD Secoes 2/4/5).
--
-- POR QUE REFRESH DIARIO E NAO MV INCREMENTAL (decisao central):
--  As MVs irmais (commits, language, stars) sao disparadas por INSERT e somam
--  monotonamente. Duas das quatro metricas daqui NAO cabem nesse mecanismo:
--   * commits_12m (janela rolante): em MV incremental o mes antigo nunca sai —
--     cada bloco soma o mes do insert e o acumulado cresce sem limite. Num
--     backfill completo (2011 -> hoje), commits_12m viraria commits_total para
--     todo dev. A janela so e exata com os dados COMPLETOS em maos, a cada
--     refresh.
--   * stars_received: exige o mapa repo -> criador (CreateEvent) + join com
--     mv_repo_stars. Criacao e stars acontecem em horas distintas; o bloco de
--     um INSERT nao tem o mapa. Joins com tabelas completas por bloco
--     varreriam mv_repo_stars a cada batch — inviavel.
--  repos_count cumulativo (uniqExact de repos distintos) tambem so e exato
--  sobre o historico completo. O refresh roda na cadencia L3 (build diario,
--  GU-303 o dispara chamando refreshDevTotals em totals.ts).
--
-- DERIVACAO (criterios GU-107 #1 e #2 literais):
--  * commits_total / commits_12m: leem mv_dev_commits_monthly (a MV irma),
--    somando por actor. Janela de 12 meses ancorada no ultimo mes com push:
--    max(month) da propria mv_dev_commits_monthly. Em producao coincide com o
--    mes corrente (dezenas de milhoes de pushes/mes); mes sem NENHUM push
--    global nao existe em dados reais. MEDIDO no 24.8: toDate(numerico)
--    interpreta o valor como unix timestamp — o refresh converte o max(month)
--    para data via toString + formato '%Y%m%d' (toDate(20260701) = 1970-08-23;
--    toDate('20260701','%Y%m%d') = 2026-07-01).
--  * repos_count: uniqExact(repo_id) de mv_dev_language_monthly — repos
--    distintos com push, cumulativo (historia completa).
--  * stars_received: soma de mv_repo_stars dos repos que o dev criou. Criacao
--    = CreateEvent com ref = '' (proxy honesto de ref_type='repository': o
--    parser guarda payload.ref, que e null na criacao de repo e nao-vazio em
--    branch/tag — medida de shape real do GH Archive).
--  * Base da tabela: pushers UNION DISTINCT criadores de repo. Um dev que so
--    criou repo (sem push) TEM linha (stars_received > 0, commits 0);
--    watchers puros nao tem linha (nao sao estrelas sem atividade).
--
-- HONESTIDADE DAS METRICAS:
--  * commits_total = "commits publicos desde 2011-02-12" (risco R-03 do plano):
--    nao inclui commits privados, anteriores a 2011, nem de repos que se
--    tornaram privados. Documentado aqui; a UI deve dizer o mesmo onde o
--    numero aparece (responsabilidade das tasks de UI, GU-701+).
--  * unstar (WatchEvent payload.action='deactivated') conta como star —
--    herdado de mv_repo_stars (mesma nota honesta do GU-106; filtrar exigiria
--    coluna de action no events_raw).
--
-- POR QUE NAO ESTA EM REPAIRABLE_MVS (mv.ts):
--  A compensacao do reparo do loader (GU-103) apaga e re-insere grupos de MV
--  incremental — sem efeito aqui. O refresh recomputa do ZERO a cada run: o
--  reparo passa pela compensacao das MVs irmais ANTES do refresh, e o refresh
--  herda o estado delas (teste adversarial em totals.test.ts prova que hora
--  reparada SEM compensacao duplica, e que a compensacao + refresh restaura).
--
-- REFRESH ATOMICO:
--  Refresh = TRUNCATE stage + INSERT SELECT + EXCHANGE TABLES + TRUNCATE
--  stage (funcao refreshDevTotals em totals.ts). EXCHANGE TABLES troca os
--  nomes atomicamente: o leitor nunca ve a tabela vazia nem meio-atualizada.
--  Se o refresh falhar no meio, a tabela servida permanece a versao anterior.
-- ============================================================================

CREATE TABLE IF NOT EXISTS mv_dev_totals
(
    actor_id       UInt32,
    commits_total  UInt64,
    commits_12m    UInt64,
    repos_count    UInt64,
    stars_received UInt64
)
ENGINE = MergeTree
ORDER BY actor_id;

-- Tabua de trabalho do refresh (EXCHANGE TABLES requer a estrutura identica).
CREATE TABLE IF NOT EXISTS mv_dev_totals_stage
(
    actor_id       UInt32,
    commits_total  UInt64,
    commits_12m    UInt64,
    repos_count    UInt64,
    stars_received UInt64
)
ENGINE = MergeTree
ORDER BY actor_id;
