import "./auth-fixture";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { UpdateTrials } from "../src/components/update-trials";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createRequire } from "node:module";
import { alignedNpm, checkedBuild, exportControls, rehearsalPlan, type Rehearsal } from "../src/lib/updates/vercel-rehearsal";
import { mount, needsArchiveCli, offlineArguments, trialReport, unchangedOffers } from "../src/lib/updates/isolated-review";
import { runCommand } from "../src/lib/updates/process";
import { hash } from "../src/lib/updates/npm-hash";

const host={scope:"Configuration Vercel",status:"passed" as const,message:""};
const commit="a".repeat(40);
const receipt="reçu de validation de Vigie";
const reason="construit le candidat avec Node";
test("Vercel distingue la branche active, le manifeste et les commandes explicitement remplacées",()=>{
  const plan=rehearsalPlan("runtime",receipt,{buildCommand:"npm run build",installCommand:"npm ci"},"24",undefined,commit,"main",host);
  assert.deepEqual(plan.modes,[{mode:"receipt",commit,ref:"main",removeBuild:true,removeInstall:true}]);
  assert.equal(plan.notes[0].status,"incomplete");
  assert.equal(rehearsalPlan("runtime",receipt,{},"24",undefined,commit,"main",{...host,status:"incomplete"}).modes.length,0);
  assert.equal(rehearsalPlan("runtime",reason,{},"24","26.13.0",commit,"main",{...host,status:"blocked"}).modes[0].mode,"aligned");
  assert.deepEqual(rehearsalPlan("custom","",{},undefined,undefined,commit,"main",host).modes.map(m=>m.ref),["vigie-preview","main"]);
  for (const ref of [null,"","bad ref"]) assert.equal(rehearsalPlan("custom","",{},undefined,undefined,commit,ref,host).modes.length,0);
});

test("L’alignement Node conserve les contraintes des dépendances et refuse un verrou contradictoire",()=>{
  const manifest=JSON.stringify({engines:{node:"26.13.0",npm:">=10"}});
  const packages={"":JSON.parse(manifest),"node_modules/other":{engines:{node:">=26"}}};
  const lock=JSON.stringify({packages});
  const copy=alignedNpm(manifest,lock,"26.13.0","24")!;
  assert.deepEqual(JSON.parse(copy.manifest).engines,{node:"24.x",npm:">=10"});
  assert.deepEqual(JSON.parse(copy.lock).packages[""],JSON.parse(copy.manifest));
  assert.deepEqual(JSON.parse(copy.lock).packages["node_modules/other"],packages["node_modules/other"]);
  assert.equal(alignedNpm(manifest,lock.replace("26.13.0","26.13.1"),"26.13.0","24"),undefined);
  assert.equal(alignedNpm(manifest,lock,"26.13.0","26"),undefined);
});

test("Un repli sur build, une suite seule et un verrou remplacé ne valident pas la commande Vercel",()=>{
  const trial={scope:"essai",status:"passed" as const,message:""};
  const run=(passed:string[],lock="x")=>checkedBuild(trial,JSON.stringify({passed,manifestHash:hash("m"),lockHash:hash(lock)}),"build:vercel","m","x",false);
  assert.equal(run(["test"]).status,"incomplete");
  assert.equal(run(["build"]).status,"incomplete");
  assert.equal(run(["build:vercel"],"changed").status,"blocked");
  assert.equal(run(["build:vercel"]).status,"passed");
  const {typeCodes,hostedFailure}=createRequire(import.meta.url)("../scripts/isolated-review.cjs");
  assert.deepEqual(typeCodes("secret.ts: error TS2322: private text\nerror TS2322: a\nerror TS7016: b"),["TS2322","TS7016"]);
  const report={node:"24.1.0",reason:"typescript",passed:[],step:"typecheck",codes:["TS2322"]};
  assert.match(trialReport("copie",JSON.stringify(report),"24").message,/TS2322/);
  assert.throws(()=>trialReport("copie",JSON.stringify({...report,codes:["secret.ts"]}),"24"));
  assert.equal(hostedFailure("npm error code ENOTCACHED"),"cache");
  assert.equal(hostedFailure("convex deploy requires CONVEX_DEPLOY_KEY"),"convex");
  assert.equal(hostedFailure("fatal: not a git repository"),"metadata");
});

test("TS2305 ne révèle que les modules proposés et compare les deux groupes sans les promouvoir",async()=>{
  const {exportFailures}=createRequire(import.meta.url)("../scripts/isolated-review.cjs");
  const errors=[
    "private.ts: error TS2305: Module '\"@test/lib/sub\"' has no exported member 'private'.",
    "error TS2305: Module '\"@test/lib\"' has no exported member 'other'.",
    "error TS2305: Module '\"./internal\"' has no exported member 'private'.",
    "error TS2305: Module '\"secret\"' has no exported member 'private'.",
    "error TS2333: Module '\"typescript\"' has no exported member 'private'."
  ].join("\n");
  const names=["typescript","@test/lib","other"];
  const missingExports=exportFailures(errors,names);
  assert.deepEqual(missingExports,[1]);
  const raw={node:"24.1.0",reason:"typescript",passed:[],step:"typecheck",codes:["TS2305"],missingExports};
  const trial=trialReport("copie",JSON.stringify(raw),"24",undefined,names);
  assert.deepEqual(trial.missingExports,["@test/lib"]);
  assert.match(trial.message,/@test\/lib/);
  assert.doesNotMatch(JSON.stringify(trial),/private|secret|internal/);
  assert.throws(()=>trialReport("copie",JSON.stringify({...raw,missingExports:["secret"]}),"24"));
  assert.equal(trialReport("copie",JSON.stringify(raw),"24").missingExports,undefined);
  const changes=names.map(n=>n+" · 1.0.0 → 2.0.0");
  const groups:string[][]=[];
  const controls=await exportControls(changes,trial,async group=>{
    groups.push(group);
    return group[0]===changes[2] ? {status:"passed",message:"ok",scope:"copie",testedChanges:group} : trial;
  });
  assert.deepEqual(groups,[[changes[1]],[changes[0],changes[2]],[changes[2]]]);
  assert.match(controls[0].scope,/@test\/lib · 1.0.0 → 2.0.0/);
  assert.deepEqual(controls[2].testedChanges,[changes[2]]);
  assert.deepEqual(await exportControls(changes,{...trial,missingExports:["unknown"]},async()=>trial),[]);
});

test("Seule la CLI épinglée et manquante déclenche la préparation sans sources",()=>{
  const report={step:"vercel-build",reason:"cache",node:"24.1.0",passed:["git"],nested:["exec"],commands:["vercel@59.25.4 linked"]};
  assert.ok(needsArchiveCli(JSON.stringify(report)));
  for (const change of [{step:"test"},{reason:"hosting"},{commands:["vercel@59.25.5 linked"]},{commands:["other linked"]},{nested:["ci"]}])
    assert.ok(!needsArchiveCli(JSON.stringify({...report,...change})));
  const lock=(a:string,b:string)=>JSON.stringify({packages:{"node_modules/a":{version:a},"node_modules/b":{version:b}}});
  const changes=["a · 1.0.0 → 2.0.0","b · 1.0.0 → 2.0.0"];
  assert.ok(unchangedOffers(lock("1","1"),lock("2","1"),changes,[changes[0]]));
  assert.ok(!unchangedOffers(lock("1","1"),lock("2","2"),changes,[changes[0]]));
});

test("Un second échec aux tests distingue le lanceur du module sans export",async()=>{
  const changes=["icons","vitest","sdk-test","react"].map(n=>n+" · 1.0.0 → 2.0.0");
  const failed={scope:"copie",status:"blocked" as const,message:"export",missingExports:["icons"]};
  const testFailure=trialReport("copie",JSON.stringify({node:"24.1.0",reason:"exit",passed:["typecheck"],step:"test"}),"24");
  assert.equal(testFailure.testFailed,true);
  const controls=await exportControls(changes,failed,async group=>{
    if (group.includes(changes[0])) return failed;
    if (group.includes(changes[1])) return testFailure;
    return {scope:"copie",status:"passed",message:"ok",testedChanges:group};
  },[changes[3]]);
  assert.equal(controls.length,4);
  assert.match(controls[2].scope,/vitest · 1.0.0 → 2.0.0/);
  assert.deepEqual(controls[3].testedChanges,changes.slice(2));
  const adapter=await exportControls(changes,failed,async group=>group.includes(changes[0]) ? failed :
    group.includes(changes[2]) ? testFailure : {scope:"copie",status:"passed",message:"ok",testedChanges:group},[changes[3]]);
  assert.deepEqual(adapter.at(-2)?.testedChanges,[changes[1],changes[3]]);
  assert.match(adapter.at(-1)!.scope,/sdk-test · 1.0.0/);
  assert.equal(adapter.at(-1)?.testFailed,true);
  assert.throws(()=>trialReport("essai",JSON.stringify({node:"24.1.0",passed:["test"],commands:["private.ts linked"]}),"24"));
});

test("La fiche distingue la compilation indépendante du blocage de la commande de production",()=>{
  const html=renderToStaticMarkup(createElement(UpdateTrials,{review:{kind:"catalog",offers:[],blocker:"hébergeur",trials:[
    {scope:"Application seule",simulation:"application",testedChanges:["react · 1 → 2"],status:"passed",message:"ok"},
    {scope:"Commande hébergée",simulation:"production",status:"incomplete",message:"Convex requis"}
  ]}}));
  assert.match(html,/essais réussis sur copie/);
  assert.match(html,/exclut la commande build:vercel/);
  assert.match(html,/react · 1 → 2/);
  assert.ok(!html.split("Versions testées")[0].includes("Commande hébergée"));
  assert.match(html,/Convex requis/);
  assert.match(html,/reçu de construction Vercel reste obligatoire/);
});

test("Docker isole le changement Vercel, les deux branches, les empreintes et le contenu de HEAD",
  {skip:process.env.VIGIE_TEST_DOCKER!=="1"},async()=>{
  const dir=mkdtempSync(join(tmpdir(),"vigie-vercel-"));
  const source=join(dir,"source"),prepared=join(dir,"prepared");
  const config=JSON.stringify({buildCommand:"npm run build",headers:[]});
  try {
    for (const root of [source,prepared]) mkdirSync(join(root,"apps/api"),{recursive:true,mode:0o755});
    writeFileSync(join(source,"vercel.json"),config);
    writeFileSync(join(source,"package-lock.json"),"original");
    writeFileSync(join(prepared,"package-lock.json"),"candidate");
    async function run(rehearsal:Rehearsal,cmd:string) {
      const git=rehearsal.mode==="workspace",custom=["preview","production"].includes(rehearsal.mode);
      const member=git?"apps/api":"";
      const command=git?"vercel-build":custom?"build:vercel":"build";
      const manifest=JSON.stringify({scripts:{[command]:cmd}});
      for(const root of [source,prepared]) writeFileSync(join(root,member,"package.json"),manifest);
      const args=offlineArguments(source,prepared,{git,member,custom,node:"24",pnpm:false,requireBuild:true,rehearsal});
      const raw=await runCommand("docker",args,{timeout:210000});
      const result=checkedBuild(trialReport("copie",raw,"24"),raw,command,manifest,"candidate",git);
      return result;
    }
    const base={commit,ref:"main"};
    for (const mode of ["preview","production"] as const) {
      const ref=mode==="preview"?"vigie-preview":"main";
      const trial=await run({mode,commit,ref},'test "$VERCEL_ENV" = '+mode+' && test "$VERCEL_GIT_COMMIT_REF" = '+ref+' && test -z "$DATABASE_URL"');
      assert.equal(trial.status,"passed",trial.message);
    }
    const receipt={...base,mode:"receipt" as const,removeBuild:true};
    const result=await run(receipt,"grep headers vercel.json && ! grep buildCommand vercel.json");
    assert.equal(result.status,"passed",result.message);
    assert.equal((await run(receipt,"echo bad > package-lock.json")).status,"blocked");
    const git=await run({...base,mode:"workspace"},"git show HEAD:package-lock.json | grep candidate");
    assert.equal(git.status,"passed",git.message);
    const cache=join(dir,"cache");
    mkdirSync(join(cache,"_cacache"),{recursive:true});
    const nested=async (command:string,cli?:string)=>{
      const pkg=JSON.stringify({name:"api",version:"1.0.0",scripts:{"vercel-build":command}});
      for(const root of [source,prepared]) writeFileSync(join(root,"apps/api/package.json"),pkg);
      const args=offlineArguments(source,prepared,{git:true,member:"apps/api",custom:false,node:"24",pnpm:false,
        requireBuild:true,rehearsal:{mode:"workspace",commit,ref:"main"}});
      args.splice(1,0,...mount(cache,"/npm-cache"),...(cli?mount(cli,"/cli"):[]));
      return JSON.parse(await runCommand("docker",args,{timeout:210000}));
    };
    const exportApp="mkdir /tmp/copy && git -C ../.. archive HEAD:apps/api | tar -xf - -C /tmp/copy && cd /tmp/copy && ";
    const ok=await nested(exportApp+'npm install --cache=/tmp/other --offline=false --ignore-scripts && test -f package-lock.json');
    assert.deepEqual(ok.passed,["git","vercel-build"],JSON.stringify(ok));
    assert.deepEqual(ok.nested,["install"]);
    const miss=await nested(exportApp+"npm install --cache=/tmp/other --offline=false --ignore-scripts missing-package-for-test");
    assert.equal(miss.reason,"cache");
    assert.deepEqual(miss.passed,["git"]);
    assert.deepEqual(miss.nested,["install"]);
    if (process.env.VIGIE_TEST_VERCEL_TOOLS) {
      const cli=await nested(exportApp+"npx --yes vercel@59.25.4 --version | grep -F 59.25.4",process.env.VIGIE_TEST_VERCEL_TOOLS);
      assert.deepEqual(cli.passed,["git","vercel-build"],JSON.stringify(cli));
      assert.deepEqual(cli.commands,["vercel@59.25.4 unlocked"]);
    }
    const tools=join(prepared,"node_modules/.bin");
    mkdirSync(tools,{recursive:true});
    writeFileSync(join(tools,"esbuild"),"#!/bin/sh\ntest \"$1\" = --version && echo built > proof\n",{mode:0o755});
    const runTool="chmod +x ../../node_modules/.bin/esbuild && "+exportApp;
    const same=await nested(runTool+"echo -n candidate > package-lock.json && npx esbuild --version && test -s proof");
    assert.deepEqual(same.commands,["esbuild linked"],JSON.stringify(same));
    assert.deepEqual(same.passed,["git","vercel-build"],JSON.stringify(same));
    const partial=await nested(runTool+"npm exec -- esbuild --version && test -s proof");
    assert.deepEqual(partial.commands,["esbuild unlocked"]);
    assert.deepEqual(partial.passed,["git","vercel-build"],JSON.stringify(partial));
    const wrong=await nested(runTool+"echo '{}' > package-lock.json && npx esbuild --version");
    assert.deepEqual(wrong.commands,["esbuild different"]);
    assert.deepEqual(wrong.passed,["git"]);
    assert.equal(wrong.reason,"cache");
    const baseProfile={git:false,member:"",custom:true,node:"24",pnpm:false,requireBuild:true,standalone:true,
      rehearsal:{mode:"production" as const,commit,ref:"main"}};
    const ordinary=JSON.stringify({scripts:{build:"test -z \"$DATABASE_URL\"","build:vercel":"exit 1"}});
    for (const root of [source,prepared]) writeFileSync(join(root,"package.json"),ordinary);
    const plain=await runCommand("docker",offlineArguments(source,prepared,baseProfile),{timeout:210000});
    assert.equal(checkedBuild(trialReport("copie",plain,"24"),plain,"build",ordinary,"candidate",false).status,"passed");
    assert.equal(checkedBuild(trialReport("copie",plain,"24"),plain,"build:vercel",ordinary,"candidate",false).status,"incomplete");

    const lock=JSON.stringify({packages:{"apps/api":{},"packages/shared":{}}});
    const api=JSON.stringify({name:"api",dependencies:{shared:"*"},scripts:{build:"test ! -d ../../.git && test -f ../../packages/shared/compiled","vercel-build":"exit 1"}});
    for(const root of [source,prepared]) {
      mkdirSync(join(root,"packages/shared"),{recursive:true});
      writeFileSync(join(root,"packages/shared/package.json"),JSON.stringify({name:"shared",scripts:{build:"touch compiled"}}));
      writeFileSync(join(root,"apps/api/package.json"),api);
    }
    writeFileSync(join(prepared,"package-lock.json"),lock);
    const exported=await runCommand("docker",offlineArguments(source,prepared,{...baseProfile,custom:false,git:true,member:"apps/api",
      rehearsal:{mode:"workspace",commit,ref:"main"}}),{timeout:210000});
    const separate=checkedBuild(trialReport("copie",exported,"24"),exported,"build",api,lock,true);
    assert.equal(separate.status,"passed",separate.message);
    assert.equal(checkedBuild(trialReport("copie",exported,"24"),exported,"vercel-build",api,lock,true).status,"incomplete");
    // A type-only workspace can report JS emission independently of vercel-build.
    const lean=JSON.stringify({name:"api",scripts:{test:"test ! -d ../../.git","vercel-build":"exit 1"}});
    for(const root of [source,prepared]) writeFileSync(join(root,"apps/api/package.json"),lean);
    writeFileSync(join(source,"apps/api/tsconfig.json"),"{}");
    const bin=join(prepared,"node_modules/typescript/bin");
    mkdirSync(bin,{recursive:true});
    const compiler=join(bin,"tsc");
    const emit=()=>runCommand("docker",offlineArguments(source,prepared,{...baseProfile,custom:false,git:true,member:"apps/api",
      rehearsal:{mode:"workspace",commit,ref:"main"}}),{timeout:210000});
    writeFileSync(compiler,"process.exit(0)");
    const noJs=await emit();
    assert.equal(trialReport("export",noJs,"24").status,"incomplete");
    assert.equal(JSON.parse(noJs).reason,"empty");
    writeFileSync(compiler,'if(!process.argv.includes("--rewriteRelativeImportExtensions")){console.error("error TS5096: private");process.exit(1)}'+
      'if(!process.argv.includes("--rootDir")){console.error("error TS6059: private");process.exit(1)}'+
      'require("node:fs").writeFileSync(process.argv[process.argv.indexOf("--outDir")+1]+"/api.js","export default 1;")');
    const js=await emit();
    assert.deepEqual(JSON.parse(js).passed,["git","test","emit"]);
    assert.deepEqual(JSON.parse(js).adjusted,["TS5096","TS6059"]);
    assert.ok(!js.includes("private"));
    assert.equal(checkedBuild(trialReport("export",js,"24"),js,"emit",lean,lock,true).status,"passed");
    assert.equal(checkedBuild(trialReport("export",js,"24"),js,"vercel-build",lean,lock,true).status,"incomplete");
    assert.equal(readFileSync(join(source,"vercel.json"),"utf8"),config);
    assert.equal(readFileSync(join(source,"package-lock.json"),"utf8"),"original");
  } finally {rmSync(dir,{recursive:true,force:true});}
});
