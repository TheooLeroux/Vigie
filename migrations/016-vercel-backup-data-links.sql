DO $$
BEGIN
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'vigie_linked_backup_runner') THEN
    GRANT SELECT (project_id, workspace) ON project_database_links TO vigie_linked_backup_runner;
  END IF;
END $$;
