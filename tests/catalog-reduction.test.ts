import test from "node:test";
import assert from "node:assert/strict";
import type { AutomaticControl } from "../src/lib/automatic-control-state";
import { advisoryRows, qualifyReduction, matchesBaseline, verifyReduction } from "../src/lib/updates/catalog-reduction";
import { approvalSchema, approvedPlan } from "../src/lib/updates/catalog-publication";
import { catalogBrowserProof, reviewedPins, type CatalogPreview } from "../src/lib/updates/catalog-preview";
import { retainCatalogLock } from "../src/lib/updates/catalog-transfer";

const digest="a".repeat(64),commit="c".repeat(40),lockDigest="d".repeat(64),manifest="b".repeat(64);
const prod="dpl_prod", deployment="dpl_trial", now=Date.now();
const current={name:"lib",version:"1.2.3"}, safe={name:"old",version:"2.0.0"};
const inventory=[current,{name:"old",version:"1.0.0"}];
const scan=[{...current,ids:["A"]},{...inventory[1],ids:["B","C"]},{...safe,ids:[]}];
const candidate=[{...current,dev:false},{...safe,dev:false}];
const findings=advisoryRows(inventory,scan).map(a=>({package:a.name,id:a.id,version:a.version,severity:"moderate" as const,aliases:[]}));
const control:AutomaticControl={attemptedAt:new Date(now).toISOString(),targetId:"vercel:1",identity:"id",updates:[],warnings:[],
  checks:[{tool:"OSV",phase:"before",status:"warning",checkedAt:"",message:"",scope:"",findings}],
  securityCoverage:{source:"vercel",scope:"dependencies",limitations:[],reproducedLock:{digest,entries:2},
    inventory:inventory.map(p=>({...p,origin:"verified"}))}};
const proof=qualifyReduction(control,digest,candidate,scan)!;
const npm=[{name:"lib",id:"A",affectedVersions:["1.2.3"],severity:"moderate",usage:"production" as const}];

test("La conservation du verrou rejette une empreinte incorrecte ou une preuve expirée",async()=>{
  await assert.rejects(retainCatalogLock("{}",digest,deployment,now));
  const hash="44136fa355b3678a1146ad16f7e8649e94fb4fc21fe77e8310c060f61caaff8a";
  await assert.rejects(retainCatalogLock("{}",hash,deployment,now-24*3600000));
  await assert.rejects(retainCatalogLock("{}",hash,"",now));
});

test("Le rejeu reprend uniquement le parent exact déjà vérifié",()=>{
  const pin={parent:"cli@1.2.0",child:"lib",from:"2.0.0",to:"2.0.1"};
  const overrides={"cli@1.3.0":{lib:"2.0.1"}};
  assert.deepEqual(reviewedPins([pin],overrides),[{...pin,parent:"cli@1.3.0"}]);
  assert.throws(()=>reviewedPins([pin],{"other@1.3.0":{lib:"2.0.1"}}));
  assert.throws(()=>reviewedPins([pin],{...overrides,"cli@1.4.0":{lib:"2.0.1"}}));
  assert.throws(()=>reviewedPins([pin],{...overrides,"cli@1.4.0":{other:"1.0.0"}}));
});

test("Une baisse stricte peut conserver un avis sur la même version, ou atteindre zéro",()=>{
  assert.equal(proof.initial,3);
  assert.equal(proof.remaining.length,1);
  assert.ok(matchesBaseline(proof,control,inventory,scan));
  verifyReduction(proof,candidate,scan,npm);
  const none=qualifyReduction(control,digest,[safe],scan)!;
  assert.equal(none.remaining.length,0);
  verifyReduction(none,[candidate[1]],scan,[]);
  assert.equal(qualifyReduction(control,digest,inventory,scan),undefined);
});

test("Même avec un gain net, les substitutions d’avis, de paquet et de version sont bloquées",()=>{
  for (const extra of [{...safe,ids:["D"]},{...safe,ids:["B"]},{...safe,ids:["A"]}]){
    const changed=[...scan.slice(0,2),extra];
    assert.equal(qualifyReduction(control,digest,candidate,changed),undefined);
    assert.throws(()=>verifyReduction(proof,candidate,changed,npm));
  }
  assert.equal(qualifyReduction(control,"0".repeat(64),candidate,scan),undefined);
  assert.throws(()=>qualifyReduction(control,digest,candidate,scan.slice(1)));
  assert.equal(qualifyReduction({...control,error:"collecte"},digest,candidate,scan),undefined);
  assert.ok(!matchesBaseline(proof,control,inventory,[scan[0],{...scan[1],ids:["B","X"]}]));
  assert.throws(()=>verifyReduction({...proof,initial:1},candidate,scan,npm));
});

test("npm reste indépendant et refuse un avis supplémentaire, une gravité différente ou une exposition accrue",()=>{
  for (const diff of [{name:"other"},{id:"D"},{severity:"high"},{affectedVersions:["1.2.3","1.2.4"]},{affectedVersions:[]}])
    assert.throws(()=>verifyReduction(proof,candidate,scan,[...npm,{...npm[0],...diff}]));
  const build={...proof,remaining:proof.remaining.map(a=>({...a,usage:"build" as const}))};
  assert.throws(()=>verifyReduction(build,candidate,scan,npm));
  assert.throws(()=>verifyReduction(build,candidate.map(p=>({...p,dev:true})),scan,npm));
});

const id="07444aa1-1b9c-45db-bffa-1a9e0db7b51e";
const approval={confirmed:true as const,projectId:id,requestId:id,assessment:id,targetId:"vercel:1",deployment,lockDigest};
const plan={node:"24.24.0",commit,lockDigest,productionId:prod,versions:{lib:"1.2.3"},overrides:{},allowances:[]};
const report:CatalogPreview={status:"ready",message:"",checkedAt:new Date(now).toISOString(),originalDigest:digest,held:[],
  plan,deployment,manifest,reduction:proof,initial:3,findings:1,homepage:{at:"",http:200,message:""},
  trials:[{scope:"Compilation",status:"passed",message:""}],
  browser:{manifest,commit,lock:lockDigest,production:prod,node:plan.node,checkedAt:now}};

test("La confirmation vise un seul essai, sans exception transmise par le navigateur",()=>{
  assert.ok(approvalSchema.safeParse(approval).success);
  for (const diff of [{confirmed:false},{confirmed:undefined},{versions:{}},{allowances:npm},{reduction:proof}])
    assert.ok(!approvalSchema.safeParse({...approval,...diff}).success);
  const selected=approvedPlan(report,approval,commit,prod)!;
  assert.deepEqual(selected.allowances,[]);
  assert.deepEqual(selected.catalog.reduction,proof);
  for (const diff of [{initial:1},{findings:3},{trials:[]},{reduction:undefined},{homepage:undefined},
    {homepage:{http:500,at:"",message:""}},{deployment:"dpl_other"},{plan:{...plan,lockDigest:digest}}])
    assert.equal(approvedPlan({...report,...diff},approval,commit,prod),undefined);
  assert.equal(approvedPlan(report,approval,commit,"dpl_other"),undefined);
  assert.equal(approvedPlan(report,{...approval,lockDigest:digest},commit,prod),undefined);
});

test("Playwright reste lié au manifeste et au verrou, indépendamment de l’âge du test",()=>{
  assert.ok(catalogBrowserProof(report,now));
  assert.ok(catalogBrowserProof(report,now+30*24*3600000));
  for (const diff of [{browser:undefined},{manifest:digest},{plan:{...plan,node:"24.23.0"}},{plan:{...plan,lockDigest:digest}}])
    assert.ok(!catalogBrowserProof({...report,...diff},now));
});
