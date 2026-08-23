-- Tabelas centrais do universo (GU-301): devs (estrelas), repos (planetas),
-- orgs + org_members (constelacoes). Modelagem da SDD Secoes 2-4; o contrato de
-- entidades compartilhado vive em packages/schema/src/entities.ts.
--
-- DESVIO DE NOME REGISTRADO: o acceptance pedia "002_core_entities.sql", mas
-- 002_commit_coverage.sql (GU-109) e 003_language_coverage.sql (GU-205) ja
-- existem e o runner (packages/pipeline/src/db/migrate.ts, GU-203) aplica os
-- arquivos em ordem lexica — esta migration e a 004 para manter a sequencia.
--
-- SQL estrito e forward-only (runner aplica sozinho e registra em
-- schema_migrations): sem IF NOT EXISTS — a idempotencia e do runner, nao do SQL.
--
-- Decisoes de design (evidencia completa em docs/progress/github-universe/GU-301):
-- * dev_id BIGINT com CHECK de dominio u32 (devs_dev_id_u32_check). O aceite diz
--   "dev_id INT", mas o mesmo aceite exige CHECK <= 4294967295 e que 4294967295
--   seja armazenavel (o tile grava dev_id em u32, ADR-tiles-binarios-octree);
--   INT (max 2^31-1) nao comporta o dominio u32 que o proprio CHECK declara.
--   Mesma logica de org_id (BIGINT "seguro", como sugerido na task).
-- * color_class/brightness_class sao TEXT sem CHECK de valores: o vocabulario de
--   classes vive em packages/schema/src/constants.ts e os limiares em
--   classification.ts (GU-003/GU-401) — um CHECK aqui seria uma segunda fonte de
--   verdade que diverge em silencio (regra inviolavel 2).
-- * Nao ha tabela de galaxias: galaxy_id TEXT em devs e o nome da linguagem/stack
--   (sentinela 'unknown' no universo publicado, regra 7).
-- * pos_x/y/z NULL ate o spatializer (L5) posicionar; galaxy_id/color_class/
--   brightness_class NULL ate a classificacao (L4, GU-401); name/avatar_url NULL
--   ate a API REST resolver (mesma limitacao estrutural de repo_languages).
-- * FKs sem ON DELETE CASCADE — NO ACTION (default do Postgres): o pipeline aplica
--   opt-out por delecao explicita, em ordem (regra 8), sem cascata silenciosa.
-- * Metricas de dev (commits_total, commits_12m, repos_count, stars_received,
--   followers) em BIGINT: somas agregadas de eventos, espaco de valores sem teto
--   pratico e consistencia com pipeline_runs.rows e language_coverage_history
--   (todas as contagens do schema sao BIGINT).
-- * stars/forks em INT: contagem pontual por repo, teto pratico ~10^6
--   (o maior repo do GitHub tem ~4e5 stars) — 2x4 bytes por linha em ~50M repos
--   economizam ~400MB frente a BIGINT.
-- * repos.name guarda o nome completo "owner/repo" do GH Archive, igual a
--   repo_languages.repo_name (join direto). Nome de repo nao e unico sem o owner,
--   por isso nao ha indice unico aqui.
-- * repos.owner_dev_id NOT NULL: repositorios de organizacao tem o id da org
--   (orgs sao "usuarios" no modelo do GitHub); a sync (GU-304) garante que todo
--   owner existe em devs, senao os maiores planetas (repos de org) ficariam sem
--   estrela dona.
-- * orgs.central_dev_id e o no para onde as linhas da constelacao apontam: owner
--   do org ou dev mais ativo (SDD Secao 2); NULL ate a agregacao (GU-406).
CREATE TABLE devs (
  dev_id BIGINT PRIMARY KEY,
  login TEXT NOT NULL,
  name TEXT,
  avatar_url TEXT,
  galaxy_id TEXT,
  color_class TEXT,
  brightness_class TEXT,
  pos_x REAL,
  pos_y REAL,
  pos_z REAL,
  commits_total BIGINT NOT NULL DEFAULT 0,
  commits_12m BIGINT NOT NULL DEFAULT 0,
  repos_count BIGINT NOT NULL DEFAULT 0,
  stars_received BIGINT NOT NULL DEFAULT 0,
  followers BIGINT NOT NULL DEFAULT 0,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT devs_dev_id_u32_check CHECK (dev_id > 0 AND dev_id <= 4294967295)
);

CREATE UNIQUE INDEX devs_login_uidx ON devs (login);
CREATE INDEX devs_galaxy_id_idx ON devs (galaxy_id);

CREATE TABLE repos (
  repo_id BIGINT PRIMARY KEY,
  name TEXT NOT NULL,
  owner_dev_id BIGINT NOT NULL REFERENCES devs (dev_id),
  language TEXT,
  stars INT NOT NULL DEFAULT 0,
  forks INT NOT NULL DEFAULT 0,
  orbit_radius REAL NOT NULL,
  orbit_speed REAL NOT NULL,
  orbit_eccentricity REAL NOT NULL
);

CREATE INDEX repos_owner_dev_id_idx ON repos (owner_dev_id);

CREATE TABLE orgs (
  org_id BIGINT PRIMARY KEY,
  login TEXT NOT NULL,
  name TEXT,
  central_dev_id BIGINT REFERENCES devs (dev_id)
);

-- Org logins tambem sao unicos no GitHub (mesma logica de devs_login_uidx).
CREATE UNIQUE INDEX orgs_login_uidx ON orgs (login);

CREATE TABLE org_members (
  org_id BIGINT NOT NULL REFERENCES orgs (org_id),
  dev_id BIGINT NOT NULL REFERENCES devs (dev_id),
  PRIMARY KEY (org_id, dev_id)
);

-- Acelera a checagem de FK na delecao de um dev (opt-out: sem indice, cada
-- DELETE de dev varreria org_members inteira) e a consulta "orgs de um dev"
-- usada na atribuicao constelacional (L4, GU-406).
CREATE INDEX org_members_dev_id_idx ON org_members (dev_id);