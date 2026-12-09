import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import pg from 'pg';
import { compare, hash, installedPackages, npmManifest, previewDatabase, safeName } from './function-evidence.mjs';

const mode = process.argv[2];
assert(['collect','verify'].includes(mode));
const {project,deployment} = JSON.parse(process.env.SBOM_PREVIEW_EXPECTATION);
assert(/^prj_[A-Za-z0-9]+$/.test(project) && /^dpl_[A-Za-z0-9]+$/.test(deployment));
const expected = process.env.SBOM_PREVIEW_FUNCTION_INPUT_SHA256;
assert(/^[a-f0-9]{64}$/.test(expected));
const scanner = 'anchore/syft@sha256:e97e20b6e6d1699c60296b66ab337941724f9bd06ac279d893eda89601fc4b2a';
const db = new pg.Client({connectionString:previewDatabase(process.env.SBOM_PREVIEW_DATABASE_URL),connectionTimeoutMillis:15000});
const key = [project,deployment];

async function scan(route, manifests) {
  const temp = await mkdtemp(path.join(tmpdir(),'vigie-function-'));
  const root = path.join(temp,'scan');
  try {
    await mkdir(root, {mode:0o755});
    for (const [file,uid] of route.files.filter(([f])=>npmManifest.test(f))) {
      const target = path.join(root,safeName(file));
      await mkdir(path.dirname(target),{recursive:true});
      await writeFile(target,manifests[uid],{flag:'wx'});
    }
    const raw = execFileSync('docker',['run','--rm','--network','none','--read-only','--cap-drop=ALL',
      '--security-opt=no-new-privileges','--tmpfs','/tmp:rw,noexec,nosuid,size=64m','-e','SYFT_CHECK_FOR_APP_UPDATE=false',
      '--mount','type=bind,src='+root+',dst=/scan,readonly',scanner,
      'dir:/scan','--override-default-catalogers','javascript-package-cataloger','-q','-o','cyclonedx-json'
    ],{encoding:'utf8',timeout:90000,maxBuffer:16000000});
    const result = JSON.parse(raw);
    assert.equal(result.bomFormat,'CycloneDX');
    const packages = new Map();
    for (const c of (result.components ?? []).filter(c=>c.type==='library')) {
      assert(c.name && c.version && c.purl?.startsWith('pkg:npm/'));
      packages.set(c.purl,{type:'library',name:c.name,version:c.version,purl:c.purl});
    }
    const components = [...packages.values()].sort((a,b)=>compare(a.name,b.name)||compare(a.version,b.version));
    assert.deepEqual(components.map(c=>[c.name,c.version]),installedPackages(route,manifests),'Scanner disagrees with package metadata');
    // Keep deterministic package evidence. Scanner timestamps and temporary paths vary on retries.
    return JSON.stringify({bomFormat:'CycloneDX',specVersion:'1.6',version:1,
      metadata:{component:{type:'application',name:route.route,version:deployment},
        tools:{components:[{type:'application',name:'syft',version:'1.57.2'}]},
        properties:[{name:'vigie:artifact-sha256',value:route.artifactDigest},{name:'vigie:declared-runtime',value:route.runtime}]},components});
  } finally { await rm(temp,{recursive:true,force:true}); }
}

await db.connect();
try {
  const input = await db.query('SELECT document,digest FROM sbom_preview.function_inputs WHERE project_id=$1 AND deployment_id=$2',key);
  assert.equal(input.rowCount,1);
  assert.equal(input.rows[0].digest,expected);
  assert.equal(hash(input.rows[0].document),expected);
  const staged = JSON.parse(input.rows[0].document);
  assert(staged.version===1 && staged.project===project && staged.deployment===deployment);
  const routes = staged.functions;
  assert(routes.length>0 && new Set(routes.map(r=>r.route)).size===routes.length);
  for (const r of routes) {
    safeName(r.route);
    assert.equal(hash(JSON.stringify(r.files)),r.artifactDigest);
    for (const [name,uid] of r.files) {safeName(name);assert(/^[a-f0-9]{40}$/.test(uid));}
    installedPackages(r,staged.manifests);
  }
  if (mode==='collect') {
    execFileSync('docker',['pull',scanner],{timeout:180000,stdio:'ignore'});
    const documents = [];
    for (const r of routes) documents.push(await scan(r,staged.manifests));
    await db.query('BEGIN');
    for (const [i,r] of routes.entries()) {
      const doc = documents[i], digest = hash(doc);
      await db.query('INSERT INTO sbom_preview.function_receipts(project_id,deployment_id,route,artifact_digest,document,digest) VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT DO NOTHING',
        [...key,r.route,r.artifactDigest,doc,digest]);
      const old = await db.query('SELECT digest,document,artifact_digest FROM sbom_preview.function_receipts WHERE project_id=$1 AND deployment_id=$2 AND route=$3',[...key,r.route]);
      assert(old.rowCount===1 && old.rows[0].digest===digest && old.rows[0].document===doc && old.rows[0].artifact_digest===r.artifactDigest,'Immutable receipt conflict');
    }
    await db.query('COMMIT');
  } else {
    await db.query('BEGIN READ ONLY');
    const stored = await db.query('SELECT route,artifact_digest,document,digest FROM sbom_preview.function_receipts WHERE project_id=$1 AND deployment_id=$2',key);
    assert.equal(stored.rowCount,routes.length,'Function inventory coverage differs');
    let occurrences=0;
    for (const r of routes) {
      const row = stored.rows.find(x=>x.route===r.route);
      assert(row && row.artifact_digest===r.artifactDigest && hash(row.document)===row.digest);
      const doc=JSON.parse(row.document);
      assert.equal(doc.bomFormat,'CycloneDX');
      assert.equal(doc.metadata.component.name,r.route);
      assert.equal(doc.metadata.component.version,deployment);
      assert(doc.metadata.properties.some(p=>p.name==='vigie:artifact-sha256'&&p.value===r.artifactDigest));
      assert.deepEqual(doc.components.map(c=>[c.name,c.version]),installedPackages(r,staged.manifests));
      occurrences+=doc.components.length;
    }
    const other=await db.query('SELECT count(*)::int AS n FROM sbom_preview.function_receipts WHERE project_id=$1 AND deployment_id=$2',[project,deployment+'x']);
    assert.equal(other.rows[0].n,0);
    await db.query('COMMIT');
    console.log(`Read back ${routes.length} function SBOMs and ${occurrences} package occurrences. All deployment and artifact bindings verified.`);
  }
  if (mode==='collect') console.log(`Recorded immutable SBOMs for ${routes.length} Preview functions.`);
} finally { await db.end(); }
