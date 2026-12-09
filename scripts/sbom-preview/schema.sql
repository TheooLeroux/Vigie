-- Apply only to the separate Neon Preview database.
DO $guard$
BEGIN
  IF current_database() <> 'vigie_sbom_preview' THEN
    RAISE EXCEPTION 'Unexpected database for the SBOM Preview';
  END IF;
END
$guard$;
CREATE SCHEMA IF NOT EXISTS sbom_preview;
CREATE TABLE IF NOT EXISTS sbom_preview.receipts (
  project_id text NOT NULL,
  deployment_id text NOT NULL,
  scope text NOT NULL CHECK (scope = 'frontend'),
  document text NOT NULL,
  digest char(64) NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (project_id, deployment_id, scope)
);
