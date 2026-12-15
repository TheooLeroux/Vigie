import test from "node:test";
import assert from "node:assert/strict";
import { catalogTrialReport, installArgs, trialInputs } from "../src/lib/updates/catalog-trial";
import { readCatalogLock } from "../src/lib/updates/catalog-lock";

const node="24.24.0";
test("Le verrou et les versions doivent correspondre à la proposition testée",()=>{
  const versions={lib:"1.0.0"};
  const raw=JSON.stringify({lockfileVersion:3,packages:{"":{dependencies:versions},"node_modules/lib":{
    version:"1.0.0",resolved:"https://registry.npmjs.org/lib/-/lib.tgz",integrity:"sha512-YQ=="}}});
  const lock=readCatalogLock(raw,"npm",versions);
  assert.ok("hash" in lock);
  const plan={node,lock,manager:"npm" as const,versions,pins:[]};
  assert.equal(trialInputs(plan).raw,raw);
  assert.throws(()=>trialInputs({...plan,versions:{lib:"1.1.0"}}));
  assert.throws(()=>trialInputs({...plan,lock:{...lock,hash:"b".repeat(64)}}));
  assert.throws(()=>trialInputs({...plan,manager:"pnpm"}));
});

test("Préparation en ligne limitée au verrou public, sans hooks ni sources",()=>{
  for(const manager of ["npm","pnpm"] as const){
    const args=installArgs("/tmp/prêt",manager,"sha256:example");
    assert.equal(args.filter(x=>x.startsWith("type=bind")).length,1);
    assert.ok(args.includes("--read-only"));
    assert.doesNotMatch(args.join(" "),/TOKEN|DATABASE_URL|\/source/);
    assert.match(args.at(-1)!,/--ignore-scripts/);
    assert.match(args.at(-1)!,manager==="pnpm"?/--frozen-lockfile/:/npm ci/);
  }
});

test("Les contrôles distinguent tests absents et échec de compilation sans publier les sorties",()=>{
  const steps=[{step:"test",flag:"empty"},{step:"build",flag:"types",code:"TS2345",file:"src/app.ts",line:33,stderr:"confidentiel"}];
  const result=catalogTrialReport(JSON.stringify({node,steps}),node,["src/app.ts"],{});
  assert.deepEqual(result.map(r=>r.status),["incomplete","blocked"]);
  assert.match(result[1].message,/TS2345.*app.ts.*33/);
  assert.doesNotMatch(JSON.stringify(result),/confidentiel/);
  assert.doesNotMatch(JSON.stringify(catalogTrialReport(JSON.stringify({node,steps}),node,[],{})),/app.ts/);
  assert.throws(()=>catalogTrialReport(JSON.stringify({node,steps}),"22.0.0",[],{}));
  assert.throws(()=>catalogTrialReport(JSON.stringify({node,steps:steps.slice(1)}),node,[],{}));
});
