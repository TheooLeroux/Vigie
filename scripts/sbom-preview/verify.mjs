import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import pg from 'pg';

const db = new URL(process.env.SBOM_PREVIEW_DATABASE_URL);
assert.equal(db.protocol, 'postgresql:');
assert.equal(db.pathname, '/vigie_sbom_preview');
assert(db.hostname.endsWith('.neon.tech'));
const expected = JSON.parse(process.env.SBOM_PREVIEW_EXPECTATION);
assert(/^prj_[A-Za-z0-9]+$/.test(expected.project));
assert(/^dpl_[A-Za-z0-9]+$/.test(expected.deployment));
assert(/^[a-f0-9]{64}$/.test(expected.digest));
const client = new pg.Client({connectionString: db.href, connectionTimeoutMillis:15000});
await client.connect();
try {
  await client.query('BEGIN READ ONLY');
  const sql = 'SELECT document FROM sbom_preview.receipts WHERE project_id = $1 AND deployment_id = $2 AND scope = $3';
  const params = [expected.project, expected.deployment, 'frontend'];
  const hit = await client.query(sql, params);
  assert.equal(hit.rowCount, 1, 'Expected one Preview inventory');
  const raw = hit.rows[0].document;
  assert.equal(createHash('sha256').update(raw).digest('hex'), expected.digest, 'Inventory digest differs from Vercel metadata');
  const bom = JSON.parse(raw);
  assert.equal(bom.bomFormat, 'CycloneDX');
  assert(Array.isArray(bom.components) && bom.components.length > 0);
  assert(bom.components.every(c => typeof c.name === 'string' && typeof c.version === 'string' && c.version.length > 0));
  const other = await client.query(sql, [expected.project, expected.deployment + 'x', 'frontend']);
  assert.equal(other.rowCount, 0, 'Another deployment matched');
  await client.query('COMMIT');
  console.log(`Verified private frontend SBOM: ${bom.components.length} top-level components, CycloneDX ${bom.specVersion}. Deployment binding and SHA-256 verified.`);
} finally { await client.end(); }
