import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import pg from 'pg';
import { hash, previewDatabase } from './function-evidence.mjs';

const mode = process.argv[2];
assert(['collect', 'verify'].includes(mode));
const batch = process.env.SBOM_PREVIEW_FLEET_SHA256;
assert(/^[a-f0-9]{64}$/.test(batch));
const client = new pg.Client({connectionString: previewDatabase(process.env.SBOM_PREVIEW_DATABASE_URL)});
await client.connect();
try {
  const input = await client.query('SELECT document FROM sbom_preview.fleet_inputs WHERE digest=$1', [batch]);
  assert.equal(input.rowCount, 1);
  assert.equal(hash(input.rows[0].document), batch);
  const {projects, expectedProjects} = JSON.parse(input.rows[0].document);
  assert(expectedProjects > 0 && projects.length === expectedProjects);
  assert.equal(new Set(projects.map(p => p.project)).size, expectedProjects);
  for (const project of projects) {
    assert(/^prj_[A-Za-z0-9]+$/.test(project.project) && /^dpl_[A-Za-z0-9]+$/.test(project.production));
    if (project.preview) assert(/^dpl_[A-Za-z0-9]+$/.test(project.preview) && project.preview !== project.production);
    if (project.functionsInput) {
      assert(project.preview);
      execFileSync(process.execPath, ['scripts/sbom-preview/process-functions.mjs', mode], {
        env: {...process.env, SBOM_PREVIEW_EXPECTATION: JSON.stringify({project:project.project, deployment:project.preview}),
          SBOM_PREVIEW_FUNCTION_INPUT_SHA256:project.functionsInput}, stdio:'inherit'
      });
    }
    const key = [batch, project.project, project.production];
    const raw = JSON.stringify(project);
    if (mode === 'collect') {
      await client.query('INSERT INTO sbom_preview.fleet_results(batch,project_id,production_id,document) VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING', [...key,raw]);
    }
    const receipt = await client.query('SELECT document FROM sbom_preview.fleet_results WHERE batch=$1 AND project_id=$2 AND production_id=$3', key);
    assert.equal(receipt.rowCount, 1);
    assert.equal(hash(receipt.rows[0].document), hash(raw));
  }
  const count = await client.query('SELECT count(*)::int AS n FROM sbom_preview.fleet_results WHERE batch=$1', [batch]);
  assert.equal(count.rows[0].n, expectedProjects);
  console.log('Verified deployment-bound coverage records for %d projects.', expectedProjects);
} finally {
  await client.end();
}
