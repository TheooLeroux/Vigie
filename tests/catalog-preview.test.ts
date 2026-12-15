import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { build } from "esbuild";
import { spawnSync } from "node:child_process";
import { parse } from "yaml";
import { protectedSource, previewBody, previewMatches, previewResult, replaySelection } from "../src/lib/updates/catalog-preview";
import { POST } from "../src/app/api/catalog-lock/route";
import { movedSelectors } from "../src/lib/updates/catalog-partial";

test("Une règle ne peut suivre qu’un parent unique de même branche avec le même enfant",()=>{
  const pin={parent:"lib@1.2.0",child:"demo",from:"2.1.0",to:"2.3.0"};
  const lock=(version:string,child="2.1.0")=>({hash:"a",packages:[{name:"lib",version},{name:"demo",version:child}],
    npmLock:JSON.stringify({lockfileVersion:3,packages:{"":{dependencies:{lib:version}},
      "node_modules/lib":{version,dependencies:{demo:child}},"node_modules/demo":{version:child}}})});
  assert.deepEqual(movedSelectors(lock("1.3.0"),[pin]),[{...pin,parent:"lib@1.3.0"}]);
  assert.equal(movedSelectors(lock("2.0.0"),[pin]),undefined);
  assert.equal(movedSelectors(lock("1.3.0","2.2.0"),[pin]),undefined);
  const ambiguous=lock("1.3.0");
  ambiguous.packages.push({name:"lib",version:"1.2.0"});
  assert.equal(movedSelectors(ambiguous,[pin]),undefined);
});

const commit="c".repeat(40),lockDigest="d".repeat(64),productionId="dpl_active",project="prj_123";
const plan={node:"24.24.0",commit,lockDigest,productionId,versions:{demo:"1.0.0"},overrides:{},allowances:[]};
const base={id:productionId,projectId:project,target:"production",readyState:"READY",meta:{githubCommitSha:commit},
  gitSource:{type:"github",repoId:15,sha:commit},projectSettings:{nodeVersion:"24.x"}};
const p={id:project,link:{type:"github",repoId:15},targets:{production:{id:productionId}},autoExposeSystemEnvs:true,
  ssoProtection:{deploymentType:"all_except_custom_domains"},env:[{target:["production"]}]};
test("La prévisualisation exige une protection, une production stable et des variables séparées",()=>{
  const reason=(input:unknown)=>protectedSource(input,base,project,productionId,commit,plan.node);
  assert.equal(reason(p),undefined);
  assert.match(reason({...p,ssoProtection:null})!,/Protection/);
  assert.match(reason({...p,env:[{target:["preview","production"]}]})!,/Variables/);
  assert.ok(reason({...p,env:undefined}));
  assert.ok(reason({...p,link:{type:"github",repoId:16}}));
  assert.ok(reason({...p,targets:{production:{id:"other"}}}));
});
test("Le déploiement ne vise jamais la production et n’assigne aucun domaine",async()=>{
  const body=previewBody(project,"site",15,plan,"YWJj","e".repeat(64),"request");
  assert.ok(!("target" in body));
  assert.equal(body.autoAssignCustomDomains,false);
  assert.match(body.projectSettings.installCommand,/preview/);
  assert.match(body.projectSettings.buildCommand,/preview/);
  const d={...base,id:"dpl_preview",target:null,meta:body.meta};
  assert.ok(previewMatches(d,d.id,project,plan,"request"));
  for(const other of [{...d,target:"production"},{...d,meta:{}},{...d,gitSource:{sha:"other"}}])
    assert.equal(previewMatches(other,d.id,project,plan,"request"),false);
  const flow=parse(await readFile(".github/workflows/vigie-catalog-preview.yml","utf8"));
  assert.deepEqual(Object.keys(flow.on),["workflow_dispatch"]);
  const step=flow.jobs.preview.steps.at(-1);
  assert.equal(step.env.VIGIE_UPDATE_EXPECT_PURPOSE,"assessment");
  assert.ok(!step.env.VIGIE_UPDATES_ENABLED);
});
test("Une variante ne modifie que les lignes sélectionnées dans le bilan",()=>{
  const selection={examined:2,node:plan.node,changes:["demo · 1.0.0 → 2.0.0","lib · 1.1.0 → 1.1.1"],residual:0,simulated:true,
    lock:{partial:{avoided:[],held:[],pins:[],attempts:1},manual:true,status:"review" as const,manager:"npm" as const,
      added:0,digest:lockDigest,attempts:1,requested:[],reasons:[]}};
  const before={demo:"1.0.0",lib:"1.1.0"};
  assert.deepEqual(replaySelection(selection,before,["demo"]),{demo:"1.0.0",lib:"1.1.1"});
  assert.throws(()=>replaySelection(selection,before,["unknown"]));
  assert.throws(()=>replaySelection(selection,{...before,lib:"2.0.0"},[]));
  assert.throws(()=>replaySelection({...selection,lock:{...selection.lock,added:1}},before,[]));
});
test("Un succès demande les deux empreintes concordantes et une lecture sans autorisation ne donne rien",async()=>{
  const lines=["VIGIE_PREVIEW_INSTALLED "+lockDigest,"VIGIE_PREVIEW_OK "+lockDigest+" "+commit.padEnd(64,"0")];
  assert.ok(previewResult(lines,lockDigest).manifest);
  assert.ok(previewResult(lines.slice(1),lockDigest).error);
  assert.ok(previewResult(lines,"b".repeat(64)).error);
  assert.ok(previewResult([...lines,"VIGIE_PREVIEW_STOP graph"],lockDigest).error);
  assert.equal((await POST(new Request("https://vigie.test/api/catalog-lock",{method:"POST"}))).status,404);
});
test("Le programme embarqué s’arrête en production et refuse un verrou altéré avant npm",async()=>{
  const dir=await mkdtemp(join(tmpdir(),"preview-gate-"));
  try{
    await build({entryPoints:["scripts/catalog-preview-build.ts"],bundle:true,platform:"node",outfile:join(dir,"worker.cjs")});
    await writeFile(join(dir,"package.json"),JSON.stringify({scripts:{build:"exit 2"},dependencies:{demo:"1.0.0"}}));
    await writeFile(join(dir,"stub.cjs"),'global.fetch=async()=>new Response("changed");');
    const invoke=(environment:string)=>spawnSync(process.execPath,["--require","./stub.cjs","worker.cjs","install"],{
      cwd:dir,encoding:"utf8",env:{NODE_ENV:"test",VERCEL_ENV:environment,VERCEL_GIT_COMMIT_SHA:commit,VIGIE_DELIVERY:"e".repeat(64),
        VIGIE_CANDIDATE:JSON.stringify({...plan,node:process.versions.node,lockDigest:createHash("sha256").update("verified").digest("hex")})}});
    assert.match(invoke("production").stderr,/STOP identity/);
    assert.match(invoke("preview").stderr,/STOP digest/);
    await assert.rejects(readFile(join(dir,"package-lock.json")));
  }finally{await rm(dir,{recursive:true,force:true});}
});
