CREATE TABLE IF NOT EXISTS npm_release_sources (
  target_id TEXT PRIMARY KEY,
  deployment_id TEXT NOT NULL,
  source_cipher TEXT NOT NULL
);
