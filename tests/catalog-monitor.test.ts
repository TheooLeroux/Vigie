import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { inspectReview } from "../src/lib/updates/catalog-monitor";
import { reviewIsCurrent } from "../src/lib/updates/assessment";
import { qualifyReduction,advisoryRows } from "../src/lib/updates/catalog-reduction";
import { environmentFingerprint } from "../src/lib/updates/test-environment";
import { selectionFingerprint } from "../src/lib/updates/catalog-reference";
import { unchangedTestContext } from "../src/lib/updates/browser-test-storage";
import type { AutomaticControl } from "../src/lib/automatic-control-state";
import type { CatalogPreview } from "../src/lib/updates/catalog-preview";
import type { UpdateTarget,UpdateRun } from "../src/lib/updates/types";

const now=Date.now(), checkedAt=new Date(now-3000).toISOString(), old=now-28*86400000;
const active="dpl_active", deployment="dpl_preview", commit="a".repeat(40),digest="d".repeat(64);
const target={id:"vercel:conn:prj_a",provider:"vercel",remoteId:"prj_a"} as UpdateTarget;
const project={id:target.remoteId,link:{type:"github",repoId:15},targets:{production:{id:active}},
  updatedAt:old-100,nodeVersion:"24.x",autoExposeSystemEnvs:true,ssoProtection:{deploymentType:"all_except_custom_domains"},env:[]};
const base={id:active,projectId:project.id,target:"production",readyState:"READY",meta:{githubCommitSha:commit,
  vigieRequest:"original",vigieDependencyMode:"npm"},gitSource:{type:"github",repoId:15,sha:commit},projectSettings:{nodeVersion:"24.x"}};
const inventory=[{name:"lib",version:"1.0.0"},{name:"shared",version:"1.0.0"}];
const scan=[{...inventory[0],ids:["B","C"]},{...inventory[1],ids:["A"]},{name:"lib",version:"1.0.1",ids:[]}];
const makeControl=(results=scan):AutomaticControl=>({
  checkedAt,targetId:target.id,attemptedAt:checkedAt,updates:[],warnings:[],
  identity:JSON.stringify([target.id,"p","conn","repo","",[[active,commit,"original",digest]]]),
  checks:[{tool:"OSV",phase:"before",status:"warning",checkedAt,scope:"",message:"",
    findings:advisoryRows(inventory,results).map(a=>({package:a.name,id:a.id,version:a.version,severity:"moderate",aliases:[]}))}],
  securityCoverage:{source:"vercel",scope:"dependencies",deploymentId:active,limitations:[],
    reproducedLock:{digest,entries:2},inventory:inventory.map(p=>({...p,origin:"verified"}))}});
const versions={lib:"1.0.1",shared:"1.0.0"};
const raw=JSON.stringify({lockfileVersion:3,packages:{"":{dependencies:versions},...Object.fromEntries(
  Object.entries(versions).map(([name,version])=>["node_modules/"+name,{version,integrity:"sha512-abc",resolved:"https://registry.npmjs.org/"+name+"/test.tgz"}]))}});
const lockDigest=createHash("sha256").update(raw).digest("hex");
const candidate={...base,id:deployment,target:null,meta:{vigieRequest:"test",vigieBaseline:active,
  vigieCatalogDigest:lockDigest,vigieDependencyMode:"catalog-preview"}};
const report:CatalogPreview={status:"ready",message:"",checkedAt:new Date(old).toISOString(),held:[],deployment,
  originalDigest:digest,environment:environmentFingerprint(project),homepage:{at:checkedAt,http:200,message:""},
  plan:{node:"24.24.0",lockDigest,productionId:active,commit,versions,overrides:{},allowances:[]},
  reduction:qualifyReduction(makeControl(),digest,[scan[1],scan[2]],scan)};
const provider=(p=project)=>async(path:string)=>path.endsWith(active)?base:path.endsWith(deployment)?candidate:p;
const inspect=(results=scan,p=project,control=makeControl(),r=report,allow=false)=>
  inspectReview(target,r,control,provider(p),async()=>raw,async()=>results,allow);

test("Un essai de quatre semaines est réutilisable uniquement après contrôle des deux inventaires",async()=>{
  const verification=await inspect();
  assert.equal(verification.state,"verified");
  const valid={...report,verification};
  assert.ok(reviewIsCurrent(valid,makeControl()));
  assert.ok(!reviewIsCurrent(valid,{...makeControl(),error:"échec"}));
  assert.ok(!reviewIsCurrent(valid,{...makeControl(),checkedAt:new Date().toISOString()}));
  assert.ok(!reviewIsCurrent(valid,makeControl(),now+3600000));
  assert.ok(!reviewIsCurrent(report,makeControl()));
  await assert.rejects(inspect(scan.slice(0,2)),/incomplète/);
  await assert.rejects(inspect(scan,project,{...makeControl(),error:"échec"}));
});
test("Un avis propre au candidat ou un changement du verrou actif suspend la publication",async()=>{
  assert.equal((await inspect([scan[0],scan[1],{...scan[2],ids:["X"]}])).state,"changed");
  const alerts=[{...scan[0],ids:["C","D"]},...scan.slice(1)];
  assert.equal((await inspect(alerts,project,makeControl(alerts))).state,"changed");
  assert.equal((await inspect(scan,project,makeControl(),{...report,plan:{...report.plan!,lockDigest:digest}})).state,"changed");
  assert.equal((await inspect(scan,{...project,updatedAt:now})).state,"changed");
  assert.equal((await inspect(scan,{...project,nodeVersion:"26.x"})).state,"changed");
  assert.equal((await inspect(scan,{...project,targets:{production:{id:"dpl_other"}}})).state,"changed");
  assert.equal((await inspect(scan,{...project,updatedAt:now},makeControl(),{...report,environment:undefined})).state,"changed");
});
test("Un retrait d’avis est réévalué par la collecte sans modifier une publication en cours",async()=>{
  const monitoredAlerts=(await inspect()).alerts;
  const withdrawn=[{...scan[0],ids:["B"]},...scan.slice(1)];
  const current={...report,monitoredAlerts};
  assert.equal((await inspect(withdrawn,project,makeControl(withdrawn),current)).state,"changed");
  const next=await inspect(withdrawn,project,makeControl(withdrawn),current,true);
  assert.equal(next.state,"verified");
  assert.equal(next.updatedReduction?.initial,2);
  const added=[{...scan[0],ids:["D"]},...scan.slice(1)];
  assert.equal((await inspect(added,project,makeControl(added),current,true)).state,"changed");
});
test("Les révisions des variables sont surveillées sans conserver de valeur",()=>{
  const env=["a","b"].map(key=>({key,id:key,target:["preview"],updatedAt:old}));
  const hash=environmentFingerprint({...project,env});
  assert.ok(hash);
  assert.equal(hash,environmentFingerprint({...project,env:[...env].reverse()}));
  assert.notEqual(hash,environmentFingerprint({...project,env:[env[0],{...env[1],updatedAt:now}]}));
  assert.equal(environmentFingerprint({...project,env:[{...env[0],updatedAt:undefined}]}),undefined);
  const context={environment:hash,source:"app",alerts:["active:x","candidate:y"]};
  assert.ok(unchangedTestContext(context,{...context,alerts:["active:x"]}));
  for (const change of [{source:"other"},{environment:"other"},{alerts:["candidate:x"]}])
    assert.ok(!unchangedTestContext(context,{...context,...change}));
});
test("Un autre bilan peut retrouver la preuve uniquement pour la même sélection et la même source",()=>{
  const run={id:"1",projectId:"p",assessmentSources:{[target.id]:"source"},results:[{targetId:target.id,
    preflightOnly:true,previousDeploymentId:active,catalogSelection:{simulated:true,node:"24.24.0",examined:2,changes:["a"],
    lock:{partial:{pins:[],held:[]},status:"review",added:0,manager:"npm",digest,manual:true}}}]} as unknown as UpdateRun;
  const key=selectionFingerprint(run,target.id);
  assert.ok(key);
  assert.equal(key,selectionFingerprint({...run,id:"2"},target.id));
  assert.notEqual(key,selectionFingerprint({...run,projectId:"other"},target.id));
  assert.notEqual(key,selectionFingerprint({...run,assessmentSources:{[target.id]:"other"}},target.id));
  const checked=selectionFingerprint(run,target.id,report);
  run.results[0].catalogSelection!.lock!.digest=lockDigest;
  assert.notEqual(key,selectionFingerprint(run,target.id));
  assert.equal(checked,selectionFingerprint(run,target.id));
  run.results[0].catalogSelection!.changes=["b"];
  assert.notEqual(checked,selectionFingerprint(run,target.id));
});
