CREATE TABLE IF NOT EXISTS vercel_preview_runs (
  connection_id TEXT NOT NULL REFERENCES vercel_connections(id) ON DELETE CASCADE,
  remote_id TEXT NOT NULL,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  request_id TEXT NOT NULL,
  active INTEGER NOT NULL,
  data TEXT NOT NULL,
  PRIMARY KEY (connection_id, remote_id)
);
CREATE INDEX IF NOT EXISTS vercel_preview_by_project ON vercel_preview_runs(project_id);
