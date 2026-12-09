BEGIN;
DO $guard$
BEGIN
  IF current_database() <> 'vigie_sbom_preview' THEN
    RAISE EXCEPTION 'Unexpected database for function SBOMs';
  END IF;
END
$guard$;
CREATE TABLE IF NOT EXISTS sbom_preview.function_inputs (
  project_id text NOT NULL,
  deployment_id text NOT NULL,
  document text NOT NULL,
  digest char(64) NOT NULL,
  PRIMARY KEY (project_id, deployment_id)
);
CREATE TABLE IF NOT EXISTS sbom_preview.function_receipts (
  project_id text NOT NULL,
  deployment_id text NOT NULL,
  route text NOT NULL,
  artifact_digest char(64) NOT NULL,
  document text NOT NULL,
  digest char(64) NOT NULL,
  PRIMARY KEY (project_id, deployment_id, route),
  FOREIGN KEY (project_id, deployment_id) REFERENCES sbom_preview.function_inputs(project_id, deployment_id)
);
COMMIT;
