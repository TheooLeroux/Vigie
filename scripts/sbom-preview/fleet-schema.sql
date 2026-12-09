CREATE TABLE IF NOT EXISTS sbom_preview.fleet_inputs (
  digest text PRIMARY KEY CHECK (digest ~ '^[0-9a-f]{64}$'),
  document text NOT NULL
);
CREATE TABLE IF NOT EXISTS sbom_preview.fleet_results (
  batch text NOT NULL REFERENCES sbom_preview.fleet_inputs(digest),
  project_id text NOT NULL,
  production_id text NOT NULL,
  document text NOT NULL,
  PRIMARY KEY(batch, project_id)
);
GRANT SELECT ON sbom_preview.fleet_inputs, sbom_preview.fleet_results TO vigie_sbom_preview_reader, vigie_sbom_preview_collector;
GRANT INSERT ON sbom_preview.fleet_results TO vigie_sbom_preview_collector;
