-- Nebulosas derivadas de topics de repositorio (GU-405, L4-05).
--
-- Uma nebulosa = trending topic / framework dentro de uma galaxia, dimensionada
-- por volume de repos com a tag (SDD Secao 2). A derivacao roda em
-- packages/pipeline/src/classify/nebulas.ts sobre repo_languages.topics
-- (GU-204), com commits vindos de mv_repo_commits_monthly (ClickHouse) e
-- centroide vindo das posicoes dos devs donos dos repos (devs.pos_*).
--
-- DECISOES ESTRUTURAIS:
--
--  * id TEXT: slug deterministico `neb_<galaxia>_<topic>` — o mesmo (galaxia,
--    topic) gera o mesmo id entre builds (requisito de estabilidade do
--    manifest, mesma logica das galaxias em GU-501).
--  * tags TEXT[]: o contrato do manifest (ManifestNebulaSchema) exige lista de
--    tags com pelo menos um elemento; uma nebulosa e por construcao a
--    agregacao de UM topic, entao tags = ARRAY[topico].
--  * pos_x/y/z NULL: o centroide so existe depois da espacializacao (GU-501)
--    preencher devs.pos_*. A derivacao roda em L4, antes do L5 — em um build
--    fresco as posicoes ainda nao existem. NULL e o valor honesto (regra 7:
--    nunca fabricar posicao); quem decide o que fazer com centroide ausente e
--    o writer do manifest (GU-604), nao esta tabela.
--  * Sem CHECK de valores (raio/densidade/repo_count): os limiares e formulas
--    moram no TS (classify/nebulas.ts), uma unica fonte (regra inviolavel 2 —
--    mesmo precedente do 010/004).
--
-- Recriada a cada run: o classificador deriva tudo e substitui o conteudo em
-- transacao (DELETE + INSERT). Sem cursor — a fonte (repo_languages com
-- topics) e re-varrida por keyset e o resultado e pequeno (~4000 linhas).
CREATE TABLE nebulas (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  tags TEXT[] NOT NULL,
  galaxy_id TEXT NOT NULL,
  pos_x REAL,
  pos_y REAL,
  pos_z REAL,
  radius REAL NOT NULL,
  density REAL NOT NULL,
  repo_count BIGINT NOT NULL,
  commit_count BIGINT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Leitura por galaxia: o manifest writer (GU-604) agrupa nebulosas por
-- galaxy_id e a UI filtra por galaxia selecionada.
CREATE INDEX nebulas_galaxy_id_idx ON nebulas (galaxy_id);
