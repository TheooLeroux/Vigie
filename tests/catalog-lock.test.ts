import test from "node:test";
import assert from "node:assert/strict";
import { inspectCatalog } from "../src/lib/updates/catalog-plan";
import { verifyPins } from "../src/lib/updates/catalog-partial";
import { catalogConflict, catalogManifest, readCatalogLock, resolveCatalogLock, type Versions } from "../src/lib/updates/catalog-lock";
import { assessCatalog } from "../src/lib/updates/dependency-assessment";
import { assessmentResultIsSafe } from "../src/lib/updates/assessment";
import { CompatibilitySelectionError } from "../src/lib/updates/versions";
import type { UpdateResult } from "../src/lib/updates/types";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { CatalogResolution } from "../src/components/catalog-resolution";
import { exerciseCatalog } from "../src/lib/updates/catalog-trial";
import { mkdtemp, mkdir, writeFile, rm, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const before = { eslint:"9.39.5", app:"1.0.0" };
const proposed = { eslint:"10.17.0", app:"2.0.0" };
const fallback = { ...proposed, eslint:before.eslint };
const node = "24.24.0";
const pairs = (versions:Versions) => Object.entries(versions).map(([name,version])=>({name,version}));
const alert = async (packages: ReturnType<typeof pairs>) => packages.map(p=>({...p,ids:p.name==="indirect"?["GHSA-a"]:[]}));
const fake = (versions: Versions) => ({ packages:pairs(versions), hash:"a".repeat(64),npmLock:"test" });
const refusal = 'npm error code ERESOLVE\nnpm error   peer eslint@">=9.0.0" from eslint-config-next@16.5.1\nnpm error   peer eslint@"^8 || ^9" from eslint-plugin-import@2.32.0\n';
const input = {manager:"npm" as const, before, proposed, node, limits:{}, replan: async (_:Versions)=>fallback};
const defaults = {resolve:async()=>fake(proposed),scan:alert,repair:async()=>undefined};
const result = ():UpdateResult=>({name:"service",targetId:"id",message:"",stage:"checking",warnings:[]});

test("Catalogue · Docker confirme les verrous npm et pnpm et refuse un conflit réel sans installer le projet",
  {skip: process.env.VIGIE_TEST_DOCKER !== "1", timeout:420_000}, async()=>{
    for (const manager of ["npm","pnpm"] as const) {
      const checked=await resolveCatalogLock(manager,node,{"is-odd":"3.0.1"});
      assert.ok("packages" in checked);
      assert.ok(checked.packages.some(p=>p.name==="is-number"));
      const debug={debug:"4.3.4"};
      const rules=[{parent:"debug@4.3.4",child:"ms",from:"2.1.2",to:"2.1.3"}];
      const original=await resolveCatalogLock(manager,node,debug);
      const patched=await resolveCatalogLock(manager,node,debug,undefined,undefined,rules);
      assert.ok("packages" in original && "packages" in patched);
      assert.ok(verifyPins(original,patched,rules));
      const work=await mkdtemp(join(tmpdir(),"catalog-trial-"));
      try {
        const root=join(work,"src");
        await mkdir(root);
        const pkg=JSON.stringify({name:"original",private:true,dependencies:{debug:"4.0.0"},
          scripts:{postinstall:"exit 2",test:"node verify.cjs",build:manager==="pnpm"?"pnpm --version && node build.cjs":"node build.cjs"}});
        await writeFile(join(root,"package.json"),pkg);
        await writeFile(join(root,"verify.cjs"),'require("debug");if(require("./package.json").dependencies.debug!=="4.3.4" || process.env.DATABASE_URL)process.exit(1);');
        await writeFile(join(root,"build.cjs"),'const fs=require("fs");fs.mkdirSync("dist");fs.writeFileSync("dist/index.html","ok");');
        const steps=await exerciseCatalog(work,root,[],{manager,node,versions:debug,lock:patched,pins:rules});
        assert.deepEqual(steps.map(t=>t.status),["passed","passed","passed"],JSON.stringify(steps));
        assert.equal(await readFile(join(root,"package.json"),"utf8"),pkg);
        await assert.rejects(readFile(join(root,"dist/index.html")));
      } finally {await rm(work,{recursive:true,force:true});}
      const blocked=await resolveCatalogLock(manager,node,{react:"18.3.1","react-dom":"19.2.0"});
      assert.ok("reason" in blocked);
      if (manager==="npm") {
        const seeded = await resolveCatalogLock(manager,node,{"react-dom":"18.3.1"},undefined,{react:"18.3.1"});
        assert.ok("packages" in seeded && seeded.npmLock);
        assert.deepEqual(JSON.parse(seeded.npmLock).packages[""].dependencies,{"react-dom":"18.3.1"});
        assert.ok(seeded.packages.some(p=>p.name==="react" && p.version==="18.3.1"));
      }
      assert.ok(blocked.conflicts.some(c=>c.name==="react"));
    }
  });

test("Catalogue isolé · le verrou doit confirmer chaque version directe et la provenance des indirectes",()=>{
  function artifact(version:string) {return {version,resolved:"https://registry.npmjs.org/pkg/-/pkg-1.tgz",integrity:"sha512-YQ=="}}
  const lock=JSON.stringify({lockfileVersion:3,packages:{"":{dependencies:proposed},"node_modules/eslint":artifact(proposed.eslint),"node_modules/app":artifact(proposed.app),"node_modules/app/node_modules/indirect":artifact("1.0.1")}});
  const npm=readCatalogLock(lock,"npm",proposed);
  assert.ok("packages" in npm); assert.equal(npm.packages.length,3);
  assert.throws(()=>readCatalogLock(lock,"npm",before));
  assert.throws(()=>readCatalogLock(lock.replaceAll("registry.npmjs.org","invalid.test"),"npm",proposed));
  assert.throws(()=>catalogManifest({"../test":"1.0.0"}));
  assert.throws(()=>catalogManifest({pkg:"https://invalid.test"}));
  const pnpm="lockfileVersion: '9.0'\nimporters:\n  .:\n    dependencies:\n      app: {specifier: 2.0.0, version: 2.0.0}\npackages:\n  app@2.0.0:\n    resolution: {integrity: sha512-YQ==}\n";
  const parsed=readCatalogLock(pnpm,"pnpm",{app:"2.0.0"});
  assert.ok("packages" in parsed);assert.equal(parsed.packages.length,1);
  assert.throws(()=>readCatalogLock(pnpm.replace("app@2","app@1"),"pnpm",{app:"2.0.0"}));
});

test("Catalogue · conteneur sans montage ni jeton, diagnostics npm et pnpm réduits aux contraintes",async()=>{
  for(const manager of ["npm","pnpm"] as const){
    const conflict=await resolveCatalogLock(manager,node,proposed, async (command,args,options)=>{
      assert.equal(command,"docker");
      assert.ok(args.includes("--read-only") && !args.includes("--mount"));
      assert.match(args.at(-1)!,/--ignore-scripts/);
      assert.match(args.at(-1)!,/--strict-peer/);
      assert.deepEqual(JSON.parse(options!.input!).dependencies,proposed);
      const log=manager==="npm"?refusal:"[ERR_PNPM_PEER_DEP_ISSUES] Unmet peer dependencies\n✕ unmet peer eslint";
      options!.failureDiagnostic!((log+"\nprivate-value").split("\n").reverse(),"");
      throw Error("private-value");
    });
    assert.ok("reason" in conflict);assert.equal(conflict.conflicts.length,1);
    assert.equal(conflict.conflicts[0].name,"eslint");
    assert.doesNotMatch(JSON.stringify(conflict),/private-value/);
  }
  assert.equal(catalogConflict("network error",before),undefined);
});

test("Catalogue · la résolution stricte coordonne le repli et maintient les autres mises à jour",async()=>{
  const plan=await inspectCatalog({...input,replan:async limits=>{
    assert.deepEqual(limits,{eslint:"^8 || ^9"});return fallback;
  }},{...defaults,resolve:async(_,__,v)=>v===proposed?catalogConflict(refusal,v)!:fake(v)});
  assert.equal(plan.report.attempts,2);
  assert.equal(plan.report.status,"review");
  assert.equal(plan.report.manual,true);
  assert.deepEqual(plan.versions,fallback);
  assert.equal(plan.report.findings,0);
  assert.match(plan.report.reasons.join(" "),/eslint-plugin-import/);
  assert.match(renderToStaticMarkup(createElement(CatalogResolution,{selection:{node,examined:2,changes:["app · 1.0.0 → 2.0.0"],residual:0,simulated:true,lock:plan.report}})),/écartées/);
});

test("Catalogue · un pair indirect observé sans ambiguïté peut amorcer un verrou npm, sans modifier les versions directes", async()=>{
  const conflict = catalogConflict('npm error code ERESOLVE\nnpm error peer react@"^18" from form@1.2.3',proposed)!;
  assert.deepEqual(conflict.implicit,["react"]);
  const inventory = pairs({...before,react:"18.3.1"});
  const plan = await inspectCatalog({...input,inventory},{...defaults,resolve:async(_,__,roots,___,seed)=>{
    assert.deepEqual(roots,proposed);
    if (!seed) return conflict;
    assert.deepEqual(seed,{react:"18.3.1"});
    return fake({...roots,...seed});
  }});
  assert.deepEqual(plan.versions,proposed);
  assert.equal(plan.report.status,"review");
  assert.equal(plan.report.attempts,2);
  assert.match(plan.report.reasons.join(" "),/react@18.3.1/);
  for(const list of [undefined,inventory.slice(1),[...inventory,{name:"react",version:"19.0.0"}]]){
    const skipped = await inspectCatalog({...input,inventory:list},{...defaults,resolve:async()=>conflict});
    assert.equal(skipped.report.attempts,1);
    assert.equal(skipped.versions,undefined);
  }
  await assert.rejects(resolveCatalogLock("npm",node,proposed,undefined,{app:"1.0.0"}),/invalide/);
});

test("Catalogue · une chaîne de consommateurs facultatifs ne masque pas le conflit sur le pair réutilisé",async()=>{
  const raw = 'npm error code ERESOLVE\nnpm error   peer react@"^19.3.0" from react-native@0.89.0\n'+
    'npm error   peerOptional react-native@"*" from use-context-selector@1.4.4';
  const blocked = await resolveCatalogLock("npm",node,proposed,async (_,__,options)=>{
    options!.failureDiagnostic!(raw.split("\n").reverse(),"");
    throw Error("conflit");
  },{react:"18.3.1"});
  assert.ok("reason" in blocked);
  assert.equal(blocked.reason,"react-native 0.89.0 exige react ^19.3.0.");
  assert.equal(catalogConflict(raw,proposed)?.reason,blocked.reason);
  assert.doesNotMatch(catalogConflict('ERESOLVE\npeerOptional lib@"*" from other@1.0.0',proposed)!.reason,/exige/);
});

test("Catalogue · un conflit sans piste, une répétition et un scan incomplet ne valident rien",async()=>{
  for(const mode of ["conflict","same","scan","network"]){
    const checked=await inspectCatalog({...input,replan:async()=>proposed},{...defaults,
      resolve:async()=>{if(mode==="network")throw Error("private");return mode==="scan"?fake(proposed):mode==="same"?catalogConflict(refusal,proposed)!:{reason:"Conflit",conflicts:[]}},
      scan:async()=>[]});
    assert.equal(checked.versions,undefined);
    assert.equal(checked.report.attempts,1);
    assert.equal(checked.report.status,mode==="network"||mode==="scan"?"incomplete":"blocked");
    assert.doesNotMatch(JSON.stringify(checked.report),/private/);
  }
});

test("Catalogue · alerte indirecte découverte, repli retenu uniquement si les alertes diminuent",async()=>{
  for (const exchange of [false,true]) {
    const next={eslint:"10.17.0",app:"1.9.0"};
    const checked=await inspectCatalog({...input,inventory:pairs(before),replan:async()=>next},{...defaults,
      resolve:async(_,__,v)=>fake(v===proposed?{...v,indirect:"1.0.0"}:exchange?{...v,other:"1.2.0"}:v),
      repair:async()=>({app:"1.9.0"}),
      scan:async items=>items.map(p=>({...p,ids:["indirect","other"].includes(p.name)?["GHSA-test"]:[]}))});
    assert.equal(checked.report.attempts,2);
    assert.equal(checked.report.previousFindings,0);
    assert.equal(checked.report.added,exchange?1:0);
    assert.deepEqual(checked.versions,exchange?undefined:next);
    assert.equal(checked.report.status,exchange?"regression":"resolved");
    if (exchange) assert.match(checked.report.reasons.join(" "),/indirect GHSA-test/);
  }
});

test("Catalogue · même avec moins d’alertes au total, une nouvelle alerte écarte la combinaison",async()=>{
  const plan=await inspectCatalog({...input,inventory:pairs({...before,old:"1.0.0"})},{...defaults,
    resolve:async()=>fake({...proposed,indirect:"1.0.0"}),
    scan:async items=>items.map(p=>({...p,ids:p.name==="indirect"?["GHSA-a"]:p.name==="old"?["GHSA-a","GHSA-b"]:[]}))});
  assert.equal(plan.report.previousFindings,2);
  assert.equal(plan.report.findings,1);
  assert.equal(plan.report.added,1);
  assert.equal(plan.report.status,"regression");
  assert.equal(plan.versions,undefined);
  assert.match(plan.report.reasons.join(" "),/indirect GHSA-a/);
});

test("Catalogue · un refus reste préliminaire, sans version proposée ni autorisation de publier",async()=>{
  const r=result();
  const propose=async()=>({before,proposed,changed:2,status:"test",currentAlerts:[],proposedAlerts:[],failureEvidence:[],warnings:[],
    metrics:{npmRequests:0,osvRequests:0,solverCalls:1,reusedDecisions:0,osvPairsChecked:2,elapsedMs:1}});
  await assessCatalog(r,before,node,"id",true,propose,{}, {manager:"npm"},async data=>inspectCatalog(data,{...defaults,resolve:async()=>({reason:"Conflit",conflicts:[]})}));
  assert.equal(r.preflightOnly,true);assert.equal(assessmentResultIsSafe(r),false);
  assert.deepEqual(r.catalogSelection?.changes,[]);assert.equal(r.catalogSelection?.lock?.requested.length,2);
  assert.equal(r.catalogSelection?.lock?.status,"blocked");
  const typed=result();
  await assessCatalog(typed,{"@types/node":"26.0.1"},node,"id",false,async versions=>{
    if(versions["@types/node"]==="26.0.1")throw new CompatibilitySelectionError("Aucune version admissible pour @types/node.");
    return {...await propose(),before:versions,proposed:{"@types/node":"24.19.5"}};
  },{}, {manager:"npm"},async data=>inspectCatalog(data,{...defaults,resolve:async(_,__,v)=>fake(v)}));
  assert.equal(typed.catalogSelection?.lock?.manual,true);
  assert.deepEqual(typed.catalogSelection?.changes,["@types/node · 26.0.1 → 24.19.5"]);
  assert.equal(assessmentResultIsSafe(typed),false);
});
