-- ============================================================================
-- GitHub Universe — repos.issues_open / repos.prs_open (GU-701)
--
-- "Luas" dos planetas (issues/PRs abertos): o painel de detalhe abre sem
-- segundo request. A fonte e a MV mv_repo_moons (ClickHouse) — contagens
-- BRUTAS por (event_type, action); o DELTA de abertos e computado no TS do
-- sync-moons (packages/pipeline/src/aggregate/sync-moons.ts), regra
-- inviolavel #2: formula de negocio nunca vive no SQL como fonte unica.
--
-- Decisoes e por que:
--  * INT NOT NULL DEFAULT 0: repos sem eventos de issues/PR na MV ficam com 0
--    (luas zero e honesto; NULL exigiria coalesce no cliente). Sem CHECK de
--    valor de negocio — o dominio e validado no TS do sync-moons (mesmo
--    padrao das demais colunas de metrica do schema).
--  * NOTA HONESTA (limitacao documentada no relatorio do build): o delta so
--    vale para a janela ingerida do GH Archive (inicio 2011-02-12) — issues/
--    PRs abertos antes disso nao tem 'opened' na fonte (subestimativa). Com
--    janela local parcial, 'closed'/'merged' podem superar 'opened': o
--    sync-moons faz clamp em 0 com log ALTO e contagem — nunca silencioso.
-- ============================================================================

ALTER TABLE repos
    ADD COLUMN issues_open INT NOT NULL DEFAULT 0,
    ADD COLUMN prs_open INT NOT NULL DEFAULT 0;