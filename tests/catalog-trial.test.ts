import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";
import { ageRefusals, prepareSchemaEngine } from "../src/lib/updates/catalog-preparation";
import { browserPlan, catalogTrialReport, comparisonName, extractCatalog, installArgs, trialInputs } from "../src/lib/updates/catalog-trial";
import { runCommand } from "../src/lib/updates/process";
import { mkdtemp, rm, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readCatalogLock } from "../src/lib/updates/catalog-lock";

const node="24.24.0";
test("Le motif pnpm est limité aux versions directes vérifiées",()=>{
  const line="  @types/react@19.3.4 was published at 2026-12-14T16:42:26.724Z, within the minimumReleaseAge cutoff";
  const error="[ERR_PNPM_MINIMUM_RELEASE_AGE_VIOLATION]\n"+line+"\nprivé";
  assert.deepEqual(ageRefusals(error,{"@types/react":"19.3.4"}),[{name:"@types/react",version:"19.3.4",published:"2026-12-14T16:42:26.724Z"}]);
  assert.deepEqual(ageRefusals(error,{"@types/react":"19.3.3"}),[]);
  assert.deepEqual(ageRefusals(line,{"@types/react":"19.3.4"}),[]);
});
test("Le moteur Prisma exige la révision du verrou et une empreinte conforme",async()=>{
  const tmp=await mkdtemp(join(tmpdir(),"catalog-engine-"));
  const raw=Buffer.from([127,69,76,70,0]);
  const packages=[{name:"@prisma/engines-version",version:"8.1.0-1."+"f".repeat(40)}];
  const get=(digest:string)=>async(url:Parameters<typeof fetch>[0])=>{
    assert.ok(String(url).startsWith("https://binaries.prisma.sh/all_commits/"+"f".repeat(40)+"/"));
    return new Response(String(url).endsWith(".gz")?new Uint8Array(gzipSync(raw)):digest);
  };
  try {
    assert.equal(await prepareSchemaEngine(tmp,[],get("")),undefined);
    if(process.arch==="x64"){
      await assert.rejects(prepareSchemaEngine(tmp,packages,get("incorrect")));
      assert.equal(await prepareSchemaEngine(tmp,packages,get(createHash("sha256").update(raw).digest("hex"))),join(tmp,"schema-engine"));
    }
  } finally {await rm(tmp,{recursive:true,force:true});}
});
test("Un contre-essai cible un seul import modifié ou une seule montée majeure",()=>{
  const before={chart:"3.0.0",css:"3.0.0","@types/node":"24.0.0"};
  const after={chart:"3.1.0",css:"4.0.0","@types/node":"22.0.0"};
  assert.equal(comparisonName(before,after), "css");
  assert.equal(comparisonName(before,after,'import { Chart } from "chart";'), "chart");
  assert.equal(comparisonName(before,after,'import x from "css"; import y from "chart";'),undefined);
  assert.equal(comparisonName(before,after,'import x from "unrelated"'),undefined);
});
test("Seule la version Playwright du verrou est utilisée et les commandes gardent des noms fixes",()=>{
  const lock=(version:string)=>JSON.stringify({packages:{"node_modules/playwright-core":{version}}});
  const scripts={test:"npm run test:e2e","test:e2e":"playwright test","test:integration":"npm run extra","custom":"playwright test"};
  assert.deepEqual(browserPlan(lock("1.61.0"),scripts),{version:"1.61.0",tests:["test","test:integration"]});
  assert.equal(browserPlan(lock("latest"),scripts),undefined);
  assert.equal(browserPlan(lock("1.60.0"),{test:"node --test"}),undefined);
});
test("L’archive d’essai omet les configurations privées et refuse les chemins dangereux",async()=>{
  const tmp=await mkdtemp(join(tmpdir(),"catalog-archive-"));
  const zip=join(tmp,"input.zip"), root=join(tmp,"root");
  try {
    const pack=(name:string)=>runCommand("python3",["-c",
      "import sys,zipfile; z=zipfile.ZipFile(sys.argv[1],'w'); z.writestr('repo/package.json','{}'); z.writestr('repo/'+sys.argv[2],'ignored'); z.close()",zip,name]);
    for (const name of [".npmrc","sub/.env.local","db/server.key",".env.secret/app.js"]){
      await pack(name);
      assert.deepEqual(await extractCatalog(zip,root),{files:["package.json"],omitted:true});
      assert.deepEqual(await readdir(root),["package.json"]);
    }
    await pack("../.env");
    await assert.rejects(extractCatalog(zip,root),/Chemin non autorisé/);
  } finally {await rm(tmp,{recursive:true,force:true});}
});
test("Le contrôle de la page complète le build sans masquer des tests absents",()=>{
  const steps=[{step:"test",flag:"absent"},{step:"build"}];
  for(const [name,step] of [["next","nextPage"],["react-scripts","reactPage"],["astro","staticPage"]]){
    const report=(raw:unknown[])=>catalogTrialReport(JSON.stringify({node,steps:raw}),node,[],{[name]:"1.2.3"});
    assert.throws(()=>report(steps));
    assert.throws(()=>report([steps[0],{step:"build",flag:"exit"},{step}]));
    assert.deepEqual(report([...steps,{step}]).map(t=>t.status),["incomplete","passed","passed"]);
    assert.equal(report([...steps,{step,flag:"render"}])[2].status,"blocked");
  }
});

test("Un accueil vide et un script imitant du contenu ne constituent pas une page Astro",()=>{
  const {staticHome,diagnose}=createRequire(import.meta.url)("../scripts/catalog-trial.cjs");
  assert.ok(staticHome("<body><main>Bonjour</main></body>"));
  assert.ok(!staticHome("<body><script>'<h1>Bonjour</h1>'</script><main></main></body>"));
  assert.equal(diagnose({stderr:"trying to use tailwindcss directly as a PostCSS plugin"}).flag,"postcss");
  assert.equal(diagnose({stdout:"> prisma generate && next build",stderr:"Type error: TS2769"}).flag,"types");
  assert.equal(diagnose({stderr:"sh: 1: pnpm: not found"}).flag,"command");
  assert.equal(diagnose({stderr:"not a git repository"}).flag,"git");
  assert.equal(diagnose({stderr:"Configuration must contain projectId"}).flag,"env");
});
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
