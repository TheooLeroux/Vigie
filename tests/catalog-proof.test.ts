import test from "node:test";
import assert from "node:assert/strict";
import { homepageEvidence } from "../src/lib/updates/catalog-traffic";
import { matchesCatalogProof,type CatalogPreview } from "../src/lib/updates/catalog-preview";

const project="prj_1",deployment="dpl_trial",stamp="2026-12-15T20:10:50Z";
const data={projectId:project,deploymentId:deployment,environment:"preview",requestMethod:"GET",requestPath:"/",timestamp:stamp,httpStatus:200,requestId:"req_1"};
const get={type:"request",data};
test("La preuve HTTP concerne uniquement l'accueil de ce candidat, hors connexion Vercel",()=>{
  for(const other of [{projectId:"abc"},{deploymentId:"dpl_other"},{environment:"production"},{requestMethod:"HEAD"},
    {requestPath:"/login"},{timestamp:""},{httpStatus:307},{httpStatus:401}]){
    assert.equal(homepageEvidence([{...get,data:{...data,...other}}],[],project,deployment),undefined);
  }
  assert.equal(homepageEvidence([{...get,type:"log"}],[],project,deployment),undefined);
  assert.equal(homepageEvidence([get],[],project,deployment)?.http,200);
});

test("Une erreur serveur reste prioritaire et seul le journal de la même requête peut l'expliquer",()=>{
  const rows=[get,{...get,data:{...data,httpStatus:500,timestamp:"2026-12-15T20:09:10Z"}}];
  const message="URL and Key are required to create a Supabase client. private text";
  const log={type:"log",data:{...data,message}};
  const failure=homepageEvidence(rows,[log],project,deployment)!;
  assert.equal(failure.http,500);
  assert.match(failure.message,/Supabase/);
  assert.doesNotMatch(JSON.stringify(failure),/private text|req_1/);
  for(const other of [{requestId:"other"},{deploymentId:"other"},{environment:"production"}])
    assert.doesNotMatch(homepageEvidence(rows,[{...log,data:{...log.data,...other}}],project,deployment)!.message,/Supabase/);
});

test("Le plan figé exige la même source, les mêmes règles et une prévisualisation fonctionnelle",()=>{
  const commit="a".repeat(40),productionId="dpl_prod",manifest="f".repeat(64);
  const plan={commit,productionId,node:"24.24.0",lockDigest:"b".repeat(64),versions:{lib:"1.2.3"},overrides:{"lib@1.2.3":{peer:"2.0.0"}},allowances:[]};
  const homepage={at:stamp,http:200,message:"OK"};
  const report:CatalogPreview={status:"ready",checkedAt:stamp,message:"",held:[],deployment,manifest,plan,homepage,originalDigest:"c".repeat(64)};
  const fixed={...plan,catalog:{assessment:"review",deployment,manifest}};
  assert.ok(matchesCatalogProof(fixed,report,commit,productionId));
  assert.ok(!matchesCatalogProof(fixed,undefined,commit,productionId));
  for (const change of [{homepage:undefined},{homepage:{...homepage,http:500}},{manifest:"a".repeat(64)},{deployment:"other"},{status:"blocked" as const}])
    assert.ok(!matchesCatalogProof(fixed,{...report,...change},commit,productionId));
  for (const change of [{versions:{lib:"1.2.4"}},{overrides:{}},{node:"24.23.0"},{lockDigest:"c".repeat(64)},
    {allowances:[{name:"lib",id:"1",usage:"production",severity:"high"}]}])
    assert.ok(!matchesCatalogProof({...fixed,...change},report,commit,productionId));
  assert.ok(!matchesCatalogProof(fixed,report,"other",productionId));
  assert.ok(!matchesCatalogProof(fixed,report,commit,"dpl_other"));
});
