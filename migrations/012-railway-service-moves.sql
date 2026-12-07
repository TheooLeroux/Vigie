CREATE TABLE IF NOT EXISTS railway_service_moves (
  id TEXT PRIMARY KEY,
  workspace TEXT NOT NULL DEFAULT 'live' CHECK (workspace = 'live'),
  project_id TEXT NOT NULL,
  connection_id TEXT NOT NULL REFERENCES railway_connections(id) ON DELETE CASCADE,
  former_project_id TEXT NOT NULL,
  former_service_id TEXT NOT NULL,
  former_environment_id TEXT NOT NULL,
  former TEXT NOT NULL,
  captured_at TEXT NOT NULL,
  next_project_id TEXT,
  next_service_id TEXT,
  next_environment_id TEXT,
  confirmed_at TEXT,
  FOREIGN KEY(project_id, workspace) REFERENCES projects(id, workspace) ON DELETE CASCADE,
  UNIQUE(connection_id, former_project_id, former_service_id, former_environment_id),
  UNIQUE(connection_id, next_project_id, next_service_id, next_environment_id),
  CHECK ((next_project_id IS NULL AND next_service_id IS NULL AND next_environment_id IS NULL AND confirmed_at IS NULL)
    OR (next_project_id IS NOT NULL AND next_service_id IS NOT NULL AND next_environment_id IS NOT NULL AND confirmed_at IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS railway_service_moves_project ON railway_service_moves(project_id);
