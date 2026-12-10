CREATE TABLE IF NOT EXISTS npm_publications (
  target_id TEXT NOT NULL,
  baseline TEXT NOT NULL,
  candidate TEXT NOT NULL,
  request_id TEXT NOT NULL,
  deployment_id TEXT,
  PRIMARY KEY (target_id, baseline)
);
