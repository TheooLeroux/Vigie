import "./auth-fixture";
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, mkdtempSync, writeFileSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { runCommand } from "../src/lib/updates/process";
import { trialDirectory } from "../src/lib/updates/isolated-review";
import { parse } from "yaml";
import { offlineArguments, publicLock, trialChanges, trialReport, trialKind } from "../src/lib/updates/isolated-review";
import { recoverySource } from "../src/lib/updates/recovery-review";
import { railwayPostgresTarget as pg } from "../src/lib/railway-postgres-monitor";
import { healthUpdates } from "./project-health-fixture";
import { repairReasons } from "../src/lib/updates/project-repair";
import { createRequire } from "node:module";
const { exercise } = createRequire(import.meta.url)("../scripts/isolated-review.cjs");

test("Un service autonome peut exécuter ses tests en conteneur sans variables de production", {skip: process.env.VIGIE_TEST_DOCKER !== "1"}, async()=>{
  const folder=mkdtempSync(join(tmpdir(),"review-docker-"));
  const source=join(folder,"source"), prepared=await trialDirectory(folder);
  try {
    mkdirSync(source,{mode:0o755});
    writeFileSync(join(source,"package.json"),JSON.stringify({scripts:{test:"node --test probe.test.mjs"}}));
    writeFileSync(join(prepared,"package.json"),readFileSync(join(source,"package.json")));
    writeFileSync(join(source,"probe.test.mjs"),'import assert from "node:assert/strict";assert.equal(process.env.DATABASE_URL,undefined)',{mode:0o644});
    const args=offlineArguments(source,prepared,{node:"24",custom:false,git:false,pnpm:false,member:""});
    const raw=await runCommand("docker",args,{timeout:240000});
    assert.equal(trialReport("Déploiement",raw,"24").status,"passed");
  }finally{rmSync(folder,{recursive:true,force:true});}
});

test("Les essais sont réservés au bilan avec sources immuables, sans réseau ni secrets", () => {
  const flow = parse(readFileSync(".github/workflows/vigie-updates.yml","utf8"));
  assert.match(flow.jobs.update.steps.at(-1).env.VIGIE_ISOLATED_REVIEWS,/inputs\.assessment/);
  const p = {git:false, member:"", node:"24", custom:true, pnpm:false};
  const args = offlineArguments("/repo","/cache",p);
  assert.ok(args.includes("--network=none") && args.includes("--read-only") && args.includes("--user=node"));
  assert.equal(args.filter(x=>x.startsWith("type=bind,") && x.endsWith(",readonly")).length,3);
  assert.ok(!args.some(x=>x.includes("TOKEN")||x.includes("DATABASE_URL")));
  assert.throws(()=>offlineArguments("/repo","/cache",{...p,node:"24;exit"}));
  assert.throws(()=>offlineArguments("/repo","/cache",{...p,member:"../app"}));
  assert.equal(trialKind({...healthUpdates().targets[0],mode:"git",unavailable:null}),undefined);
  assert.equal(trialKind({...healthUpdates().targets[0],mode:"git",provider:"vercel",unavailable:repairReasons.archive,
    sourceBlock:repairReasons.archive,sharedLock:{manager:"npm",commit:"a",deployment:"b",member:"apps/api"}}),"git");
});

test("Le repli conserve les versions compatibles sans rétrograder, inventer ou déplacer de paquet", () => {
  const pkg = {dependencies:{a:"^1.0.0",b:"~2.2.0",c:"3.0.0"}};
  const changes = ["a · 1.0.0 → 2.0.0","b · 2.2.0 → 2.2.9","c · 3.0.0 → 2.0.0","absent · 1.0.0 → 1.1.0"];
  assert.deepEqual(trialChanges(structuredClone(pkg),changes,false),changes.slice(0,2));
  assert.deepEqual(trialChanges(pkg,changes,true),[changes[1]]);
  assert.deepEqual(pkg.dependencies,{a:"^1.0.0",b:"2.2.9",c:"3.0.0"});
});
test("Un verrou externe ou local n’entre pas dans la préparation npm",()=>{
  const lock=(resolved:string)=>JSON.stringify({lockfileVersion:3,packages:{a:{resolved}}});
  assert.equal(publicLock(lock("https://registry.npmjs.org/a/-/a-1.0.0.tgz")),true);
  for (const uri of ["file:../../app","git+ssh://example.org/a","https://example.org/a","https://registry.npmjs.org@bad.invalid/x"])
    assert.equal(publicLock(lock(uri)),false);
});
test("La lecture pnpm distingue un nom finissant en file des sources locales et des archives externes",()=>{
  const yaml = "lockfileVersion: '9.0'\nimporters:\n  .:\n    dependencies:\n      write-file:\n        version: 1.0.0\npackages:\n  write-file@1.0.0:\n    resolution: {integrity: sha512-YWJj}\n";
  assert.equal(publicLock(yaml),true);
  assert.equal(publicLock(yaml.replace("version: 1.0.0","version: file:foo")),false);
  assert.equal(publicLock(yaml.replace("integrity:","tarball: 'https://other.invalid/b.tgz', integrity:")),false);
  assert.equal(publicLock(yaml.replace("integrity:","directory: foo, integrity:")),false);
});
test("Un échec de l’hébergeur reste distinct d’une erreur de compilation",()=>{
  const report=(reason:string)=>trialReport("essai",JSON.stringify({node:"24.1.0",passed:["git"],step:"vercel-build",reason}),"24");
  assert.equal(report("hosting").status,"incomplete");
  assert.equal(report("typescript").status,"blocked");
  assert.throws(()=>report("private logs"));
  assert.throws(()=>trialReport("essai",'{"node":"26.0.0","passed":["test"]}',"24"));
  assert.equal(trialReport("essai",'{"node":"24.1.0","passed":["syntax"]}',"24").status,"incomplete");
});
test("Chaque export PostgreSQL est limité au service et à l’environnement sauvegardés",()=>{
  const t = {provider:"railway",mode:"image",remoteId:pg.serviceId,projectId:pg.projectId,environmentId:pg.environmentId} as const;
  assert.equal(recoverySource(t),"project:"+pg.projectId);
  assert.equal(recoverySource({...t,remoteId:"second-db"}),undefined);
  assert.equal(recoverySource({...t,environmentId:"preview"}),undefined);
  const workflow = parse(readFileSync(".github/workflows/vigie-recovery-trial.yml","utf8"));
  assert.equal(workflow.jobs.record.needs,"check");
  assert.equal(workflow.jobs.record.environment,"vigie-maintenance");
  assert.deepEqual(Object.keys(workflow.on),["workflow_call","workflow_dispatch"]);
  const after = parse(readFileSync(".github/workflows/vigie-recovery-after-backup.yml","utf8"));
  assert.deepEqual(after.on.workflow_run.types,["completed"]);
  assert.match(after.jobs.plan.if,/head_repository.full_name == github.repository/);
  assert.match(after.jobs.plan.if,/head_branch == github.event.repository.default_branch/);
  assert.equal(after.jobs.restore.uses,"./.github/workflows/vigie-recovery-trial.yml");
  assert.equal(after.jobs.restore.secrets,"inherit");
  assert.match(workflow.jobs.check.environment,/vigie-backups.*vigie-nes-backups/);
  assert.match(workflow.jobs.check.if,/github.event.repository.default_branch/);
});
test("Une archive Git locale contient bien le verrou candidat et ne touche pas aux sources",{skip:process.platform==="win32"},()=>{
  const base=mkdtempSync(join(tmpdir(),"review-test-"));
  const src=join(base,"src"),prep=join(base,"prepared");
  let copy="";
  try {
    for(const dir of [src,prep]){
      mkdirSync(join(dir,"apps/api"),{recursive:true});
      writeFileSync(join(dir,"package-lock.json"),dir===src?"old":"candidate");
      writeFileSync(join(dir,"apps/api/package.json"),JSON.stringify({scripts:{"vercel-build":"git show HEAD:package-lock.json | grep candidate"}}));
    }
    const result=exercise({member:"apps/api",git:true},src,prep,(cmd:string,args:string[],options:{cwd:string;env:NodeJS.ProcessEnv})=>{
      if(!copy)copy=options.cwd;
      assert.equal(options.env.DATABASE_URL,undefined);
      return spawnSync(cmd,args,{...options,env:{...options.env,HOME:base,PATH:process.env.PATH}});
    });
    assert.deepEqual(result.passed,["git","vercel-build"]);
    assert.equal(readFileSync(join(src,"package-lock.json"),"utf8"),"old");
  } finally {
    if(copy.startsWith(join(tmpdir(),"trial-")))rmSync(copy,{recursive:true,force:true});
    rmSync(base,{recursive:true,force:true});
  }
});
