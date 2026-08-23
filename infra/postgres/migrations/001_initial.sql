CREATE TABLE repo_languages (
  repo_id BIGINT PRIMARY KEY,
  repo_name TEXT NOT NULL,
  language TEXT,
  topics TEXT[],
  resolved_at TIMESTAMPTZ NOT NULL,
  http_status SMALLINT NOT NULL
);

CREATE UNIQUE INDEX repo_languages_repo_name_uidx ON repo_languages (repo_name);
CREATE INDEX repo_languages_resolved_at_idx ON repo_languages (resolved_at);

CREATE TABLE pipeline_runs (
  run_id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  stage TEXT NOT NULL,
  target TEXT NOT NULL,
  status TEXT NOT NULL,
  rows BIGINT NOT NULL DEFAULT 0,
  started_at TIMESTAMPTZ NOT NULL,
  finished_at TIMESTAMPTZ,
  error TEXT
);

CREATE UNIQUE INDEX pipeline_runs_stage_target_uidx ON pipeline_runs (stage, target);

CREATE TABLE tile_manifest (
  tile_id TEXT PRIMARY KEY,
  version INT NOT NULL,
  depth SMALLINT NOT NULL,
  bbox REAL[] NOT NULL,
  star_count INT NOT NULL,
  etag TEXT NOT NULL,
  s3_path TEXT NOT NULL,
  CONSTRAINT tile_manifest_bbox_arity_check CHECK (cardinality(bbox) = 6),
  CONSTRAINT tile_manifest_star_count_non_negative_check CHECK (star_count >= 0)
);

CREATE UNIQUE INDEX tile_manifest_s3_path_uidx ON tile_manifest (s3_path);
