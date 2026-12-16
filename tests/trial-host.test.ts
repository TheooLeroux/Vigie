import assert from "node:assert/strict";
import test from "node:test";
import { comparePlan, prepareRailpack, projectNode, vercelProfile } from "../src/lib/updates/trial-host";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

test("Le constructeur Railpack génère un plan inspectable sans lancer la commande de démarrage",
  {skip:process.env.VIGIE_TEST_DOCKER!=="1"},async()=>{
  const dir=await mkdtemp(join(tmpdir(),"plan-test-"));
  try {
    const build={builder:"NIXPACKS",buildCommand:"pnpm install && pnpm build"};
    const deploy={startCommand:"npx serve dist -s -l $PORT"};
    const reports=await prepareRailpack(dir,{build,deploy},JSON.stringify({packageManager:"pnpm@10.15.0",engines:{node:"24"}}),
      "lockfileVersion: '9.0'\nimporters:\n  .: {}\n");
    const plan=JSON.parse(await readFile(join(dir,"plan/railpack-plan.json"),"utf8"));
    // This fixture contains no client inputs.
    const details=JSON.stringify([plan.steps.map((s:{name:string})=>s.name),plan.steps.find((s:{name:string})=>s.name==="build")?.commands,plan.deploy.startCommand]);
    assert.equal(reports.at(-1)?.status,"passed",details);
  } finally { await rm(dir,{recursive:true,force:true}); }
});

test("Le manifeste, la production et les réglages Vercel doivent concorder",()=>{
  const base={nodeVersion:"24.x",buildCommand:"npm run build"};
  assert.equal(vercelProfile([base],"","build","24","^24").status,"passed");
  assert.equal(vercelProfile([base],"","build","26.13.0","26.13.0").status,"blocked");
  assert.equal(vercelProfile([base,{installCommand:"other"}],"","build","24").status,"incomplete");
  assert.equal(vercelProfile([{nodeVersion:"24.x",installCommand:"npm ci --prefix ../.."}],"apps/api","vercel-build","24").status,"passed");
});
test("Le plan Railpack doit reprendre la construction et le démarrage sans l’exécuter",()=>{
  const build={builder:"NIXPACKS",buildCommand:"pnpm install && pnpm build"};
  const deploy={startCommand:"npx serve dist -s -l $PORT"};
  const plan={steps:[{name:"build",commands:[{cmd:build.buildCommand}]}],deploy};
  assert.equal(comparePlan(plan,{build,deploy}).status,"passed");
  const wrapped=(cmd:string)=>({...plan,steps:[{name:"build",commands:[{cmd}]}]});
  assert.equal(comparePlan(wrapped("sh -c '"+build.buildCommand+"'"),{build,deploy}).status,"passed");
  assert.equal(comparePlan(wrapped(build.buildCommand+" && other"),{build,deploy}).status,"blocked");
  assert.equal(comparePlan({...plan,steps:[{name:"build",commands:[{cmd:build.buildCommand},{cmd:"other"}]}]},{build,deploy}).status,"blocked");
  assert.equal(comparePlan({...plan,steps:[]},{build,deploy}).status,"blocked");
  assert.equal(comparePlan({...plan,deploy:{startCommand:"other"}},{build,deploy}).status,"blocked");
  assert.throws(()=>comparePlan(plan,{build,deploy:{startCommand:"other"}}));
});


test("Railpack ne transmet que la version numérique de Node, jamais les commandes des fichiers locaux",async()=>{
  const dir=await mkdtemp(join(tmpdir(),"node-selection-"));
  try {
    assert.deepEqual(await projectNode(dir),{files:[],version:undefined});
    await writeFile(join(dir,".nvmrc")," v22.23.5\n");
    assert.deepEqual(await projectNode(dir),{files:[".nvmrc"],version:"22.23.5"});
    await writeFile(join(dir,".node-version"),"24");
    assert.equal((await projectNode(dir)).version,undefined);
    await writeFile(join(dir,".node-version"),"22.23.5");
    await writeFile(join(dir,".tool-versions"),"python 3.11\nnodejs 22.23.5\n");
    assert.equal((await projectNode(dir)).version,"22.23.5");
    await writeFile(join(dir,".nvmrc"),"22.23.5\nprivate");
    const result=await projectNode(dir);
    assert.equal(result.version,undefined);
    assert.doesNotMatch(JSON.stringify(result),/private/);
  } finally { await rm(dir,{recursive:true,force:true}); }
});
