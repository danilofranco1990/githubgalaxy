-- Constelacoes derivadas de organizacoes (GU-406, L4-06).
--
-- Uma constelacao = organizacao, dimensionada por numero de membros e
-- intersecao de commits (SDD Secao 2). A agregacao roda em
-- packages/pipeline/src/classify/constellations.ts sobre org_members +
-- devs.commits_total (ranking do pass 1), com o no central calculado a partir
-- de mv_dev_language_monthly (ClickHouse) e o centroide das posicoes dos
-- membros (devs.pos_*). Apenas as top N orgs por soma de commits (default
-- 2000) sao persistidas aqui; as demais continuam em orgs/org_members e sao
-- carregadas sob demanda. O total de orgs vs as incluidas viaja no manifest
-- (meta.total_orgs vs meta.constellations_included, validado no schema) —
-- recorte explicito, nunca silencioso (regra inviolavel #6).
--
-- DECISOES ESTRUTURAIS:
--
--  * id TEXT: 'con_<org_id>' — estavel entre builds (org_id e a chave
--    estavel; login renomeia — CLAUDE.md). org_id UNIQUE: 1 linha por org.
--  * galaxy_id NULL honesto: galaxia do no central; NULL quando o central
--    nao existe ou nao tem galaxia — "melhor omitir do que adivinhar"
--    (contrato do manifest: campo OPCIONAL de proposito, regra 7).
--  * pos_x/y/z NULL: o centroide so existe depois da espacializacao (GU-501)
--    preencher devs.pos_*. A derivacao roda em L4, antes do L5 — mesmo
--    precedente da 012 (nebulas). NULL e o valor honesto; quem decide o que
--    fazer com centroide ausente e o writer do manifest (GU-604).
--  * SEM FK (nem org_id nem central_dev_id): tabela e cache derivado,
--    substituida a cada run; FK criaria risco de ordem de exclusao com o
--    opt-out (GU-404 exclui devs/orgs em ordem). SEM CHECK de valores: os
--    limiares moram no TS (classify/constellations.ts), uma unica fonte
--    (regra inviolavel 2 — mesmo precedente do 010/012).
--  * Sem IF NOT EXISTS: a idempotencia e do runner, nao do SQL.
--
-- Recriada a cada run: o classificador deriva tudo e substitui o conteudo em
-- transacao (DELETE + INSERT), na ordem do ranking (deterministico).
CREATE TABLE constellations (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  org_id BIGINT NOT NULL UNIQUE,
  galaxy_id TEXT,
  pos_x REAL,
  pos_y REAL,
  pos_z REAL,
  member_count BIGINT NOT NULL,
  total_commits BIGINT NOT NULL,
  central_dev_id BIGINT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Leitura por galaxia: a lente Constelacao (GU-1004) agrupa/filtra
-- constelacoes pela galaxia dominante selecionada.
CREATE INDEX constellations_galaxy_id_idx ON constellations (galaxy_id);