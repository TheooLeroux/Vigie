CREATE TABLE IF NOT EXISTS project_database_links (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  workspace TEXT NOT NULL CHECK(workspace IN ('live','demo')),
  provider TEXT NOT NULL,
  label TEXT NOT NULL,
  reference TEXT,
  identity TEXT NOT NULL,
  target_id TEXT,
  FOREIGN KEY(project_id,workspace) REFERENCES projects(id,workspace) ON DELETE CASCADE,
  UNIQUE(project_id,workspace,provider,identity)
);
