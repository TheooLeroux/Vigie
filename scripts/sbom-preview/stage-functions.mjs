// Verify deployment membership with the Vercel API and stage private scanner inputs.
import assert from 'node:assert/strict';
import pg from 'pg';
import { compare, hash, npmManifest, previewDatabase, safeName } from './function-evidence.mjs';

const {VERCEL_PROJECT_ID: project, VERCEL_DEPLOYMENT_ID: deployment, VERCEL_TEAM_ID: team, VERCEL_TOKEN: token} = process.env;
assert(/^prj_[A-Za-z0-9]+$/.test(project) && /^dpl_[A-Za-z0-9]+$/.test(deployment));
assert(/^team_[A-Za-z0-9]+$/.test(team) && token);
async function get(path) {
  const r = await fetch('https://api.vercel.com' + path + '?teamId=' + team, {headers:{Authorization:'Bearer '+token}, redirect:'error', signal:AbortSignal.timeout(30000)});
  assert(r.ok,'Vercel HTTP ' + r.status);
  return r.json();
}
const [d,p,tree] = await Promise.all([get('/v13/deployments/'+deployment),get('/v9/projects/'+project),get('/v6/deployments/'+deployment+'/files')]);
assert.equal(d.projectId,project);
assert.equal(d.id,deployment);
assert.equal(d.readyState,'READY');
assert(d.target === null || d.target === 'preview');
assert(p.id === project && p.targets?.production?.id && p.targets.production.id !== deployment);
const files = [];
function walk(nodes, parent = '') {
  for (const item of nodes) {
    assert(!item.name.includes('/'));
    const name = parent + safeName(item.name);
    if (Array.isArray(item.children)) walk(item.children, name+'/');
    else files.push({name, uid:item.uid, type:item.type});
  }
}
walk(tree);
const routes = new Map();
const prefix = 'src/.vercel/output/functions/';
for (const item of files.filter(x => x.name.startsWith(prefix))) {
  const match = /^(.+?)\.func\/(.+)$/.exec(item.name.slice(prefix.length));
  assert(match && item.type === 'file' && /^[a-f0-9]{40}$/.test(item.uid), 'Incomplete standalone artifact');
  const [,route,name] = match;
  if (!routes.has(route)) routes.set(route, []);
  routes.get(route).push([name,item.uid]);
}
assert(routes.size > 0);
const routeList = [...routes.keys()].sort(compare);
const outputApi = files.filter(x => x.name.startsWith('out/api/')).map(x => x.name.slice(4)).sort(compare);
assert.deepEqual(routeList,outputApi,'Standalone functions differ from the routes Vercel lists');
const privateInputs = new Map();
async function content(uid) {
  if (!privateInputs.has(uid)) {
    const response = await get('/v8/deployments/'+deployment+'/files/'+uid);
    const bytes = Buffer.from(response.data, 'base64');
    assert.equal(hash(bytes,'sha1'),uid);
    privateInputs.set(uid, new TextDecoder('utf-8',{fatal:true}).decode(bytes));
  }
  return privateInputs.get(uid);
}
const manifestMap = new Map();
const functions = [];
for (const route of routeList) {
  const entries = routes.get(route).sort(([a],[b]) => compare(a,b));
  assert.equal(new Set(entries.map(([f])=>f)).size,entries.length);
  const config = entries.find(([f])=>f==='.vc-config.json');
  assert(config);
  const cfg = JSON.parse(await content(config[1]));
  assert(/^nodejs\d+\.x$/.test(cfg.runtime) && entries.some(([f])=>f===cfg.handler), 'Unsupported runtime or missing handler');
  for (const [name,uid] of entries.filter(([f])=>npmManifest.test(f))) manifestMap.set(uid, await content(uid));
  functions.push({route,runtime:cfg.runtime,files:entries,artifactDigest:hash(JSON.stringify(entries))});
}
const doc=JSON.stringify({version:1,project,deployment,functions,manifests:Object.fromEntries([...manifestMap].sort(([a],[b])=>compare(a,b)))});
const digest=hash(doc);
const client=new pg.Client({connectionString:previewDatabase(process.env.SBOM_PREVIEW_DATABASE_URL),connectionTimeoutMillis:15000});
await client.connect();
try {
  await client.query('INSERT INTO sbom_preview.function_inputs(project_id,deployment_id,document,digest) VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING',[project,deployment,doc,digest]);
  const stored=await client.query('SELECT digest,document FROM sbom_preview.function_inputs WHERE project_id=$1 AND deployment_id=$2',[project,deployment]);
  assert(stored.rowCount===1 && stored.rows[0].digest===digest && stored.rows[0].document===doc,'Conflicting scanner inputs');
  console.log(JSON.stringify({digest,routes:functions.length,files:functions.reduce((n,r)=>n+r.files.length,0)}));
} finally { await client.end(); }
