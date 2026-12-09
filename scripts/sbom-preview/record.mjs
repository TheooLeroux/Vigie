// Record a browser SBOM only after the Preview deployment is READY.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import pg from 'pg';

const { VERCEL_TOKEN: token, VERCEL_TEAM_ID: team, VERCEL_PROJECT_ID: project,
  VERCEL_DEPLOYMENT_ID: deployment, SBOM_PREVIEW_DATABASE_URL: dbUrl } = process.env;
assert(token && /^team_[A-Za-z0-9]+$/.test(team));
assert(/^prj_[A-Za-z0-9]+$/.test(project) && /^dpl_[A-Za-z0-9]+$/.test(deployment));
const url = new URL(dbUrl);
assert(url.protocol === 'postgresql:' && url.hostname.endsWith('.neon.tech') && url.pathname === '/vigie_sbom_preview');
const raw = await readFile(process.argv[2], 'utf8');
const bom = JSON.parse(raw);
assert.equal(bom.bomFormat, 'CycloneDX');
assert(bom.components?.length > 0 && bom.components.every(c => c.name && c.version));
const digest = createHash('sha256').update(raw).digest('hex');
async function get(path) {
  const response = await fetch('https://api.vercel.com' + path + '?teamId=' + team, {
    headers: {Authorization:'Bearer ' + token}, redirect:'error', signal:AbortSignal.timeout(15000)
  });
  assert(response.ok, 'Vercel lookup failed with HTTP ' + response.status);
  return response.json();
}
const [d, p] = await Promise.all([get('/v13/deployments/' + deployment), get('/v9/projects/' + project)]);
assert.equal(d.id, deployment);
assert.equal(d.projectId, project);
assert.equal(p.id, project);
assert.equal(d.readyState, 'READY');
assert(d.target === null || d.target === 'preview');
assert(p.targets?.production?.id && p.targets.production.id !== deployment);
assert.equal(d.meta?.vigieSbomFrontendSha256, digest);
const client = new pg.Client({connectionString:url.href, connectionTimeoutMillis:15000});
await client.connect();
try {
  await client.query('BEGIN');
  const key = [project, deployment, 'frontend'];
  const sql = 'INSERT INTO sbom_preview.receipts(project_id, deployment_id, scope, document, digest) VALUES($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING';
  await client.query(sql, [...key, raw, digest]);
  const row = await client.query('SELECT document, digest FROM sbom_preview.receipts WHERE project_id=$1 AND deployment_id=$2 AND scope=$3', key);
  assert(row.rowCount === 1 && row.rows[0].digest === digest && row.rows[0].document === raw, 'Conflicting inventory for this deployment');
  await client.query('COMMIT');
} finally { await client.end(); }
console.log('Private Preview inventory recorded and verified.');
