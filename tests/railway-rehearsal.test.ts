import "./auth-fixture";
import test from "node:test";
import { createRequire } from "node:module";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { UpdateTrials } from "../src/components/update-trials";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkedRailway, withTrialPostgres } from "../src/lib/updates/railway-rehearsal";
import { railwayRecipe } from "../src/lib/updates/trial-host";
import { hardening, mount, offlineArguments, trialReport } from "../src/lib/updates/isolated-review";
import { runCommand } from "../src/lib/updates/process";

test("Railway · un plan ou un démarrage partiel ne qualifie pas la migration",()=>{
  const ready={status:"passed" as const,scope:"Plan Railpack",message:"ok"};
  const manifest={build:{builder:"NIXPACKS",buildCommand:"pnpm install && pnpm build"},deploy:{startCommand:"npx serve dist -s -l $PORT"}};
  assert.equal(railwayRecipe(manifest,[ready]),"static");
  assert.equal(railwayRecipe(manifest,[]),undefined);
  manifest.deploy.startCommand="cd build && node ace migration:run --force && node bin/server.js";
  assert.equal(railwayRecipe(manifest,[ready]),undefined);
  manifest.build.buildCommand="NODE_ENV=development pnpm install && pnpm build && cd build && pnpm install --prod";
  assert.equal(railwayRecipe(manifest,[ready]),"adonis");
  assert.equal(railwayRecipe(manifest,[{...ready,status:"blocked"}]),undefined);
  const api=(passed:string[],http?:number)=>checkedRailway(ready,JSON.stringify({passed,http,migrations:1}),"adonis");
  const steps=["build","production-deps","migration","http","restart"];
  assert.equal(api(steps,200).status,"passed");
  assert.equal(checkedRailway(ready,JSON.stringify({passed:steps,http:200,migrations:0}),"adonis").status,"incomplete");
  for (const step of steps) assert.equal(api(steps.filter(s=>s!==step),200).status,"incomplete");
  for (const http of [undefined,500,0]) assert.equal(api(steps,http).status,"incomplete");
  assert.equal(checkedRailway(ready,JSON.stringify({passed:steps,http:404}),"static").status,"incomplete");
});

test("Une erreur métier reste bloquante après le démarrage et ne restitue pas de journal privé",()=>{
  const {testReason}=createRequire(import.meta.url)("../scripts/railway-rehearsal.cjs");
  assert.equal(testReason("error 42P01 private"),"schema");
  assert.equal(testReason("violates unique constraint private"),"constraint");
  assert.equal(testReason("Error: listen EADDRINUSE: address already in use"),"port");
  assert.equal(testReason("No tests to run"),"no-tests");
  assert.equal(testReason("10 tests executed · 0 failed"),undefined);
  const raw=JSON.stringify({passed:["test-db","build","production-deps","migration","http","restart"],migrations:3,http:200,
    node:"24.1.0",step:"test",testFailed:true,reason:testReason("AssertionError: private")});
  const result=checkedRailway(trialReport("copie",raw,"24"),raw,"adonis");
  assert.equal(result.status,"blocked");
  assert.equal(result.testFailed,true);
  assert.match(result.message,/3 migration/);
  assert.match(result.message,/HTTP 200/);
  assert.doesNotMatch(result.message,/private/);
});

test("La fiche sépare le démarrage Railway du basculement du constructeur",()=>{
  const html=renderToStaticMarkup(createElement(UpdateTrials,{review:{kind:"catalog",blocker:"Nixpacks",offers:[],trials:[
    {scope:"Démarrage Railway",message:"Validation humaine nécessaire.",status:"blocked"},
    {scope:"Candidat",message:"PostgreSQL 17 vierge.",status:"passed",railway:"adonis"}
  ]}}));
  assert.match(html,/Railway · démarrage vérifié sur copie/);
  assert.match(html,/Validation humaine nécessaire/);
  assert.doesNotMatch(html,/Vercel/);
});

test("Railway · espace réseau temporaire détruit aussi après un échec",async()=>{
  const calls:string[][]=[];
  const id="a".repeat(64);
  const run=async (_cmd:string,args:string[])=>{
    calls.push(args);
    if (args.includes("--detach")) return id;
    if (args[0]==="exec") return "1";
    if (args[0]==="rm") return "";
    throw Error("arrêt");
  };
  await assert.rejects(withTrialPostgres(["run","--network=host"],run));
  assert.equal(calls.length,0);
  await assert.rejects(withTrialPostgres(["run","--network=none"],run),/arrêt/);
  assert.ok(calls[0].includes("--network=none"));
  assert.deepEqual(calls[2],["run","--network=container:"+id]);
  assert.deepEqual(calls[3],["rm","--force",id]);
});

test("Railway · compilation, serveur statique, migration réelle sur une base vide et réponse locale",{
  skip:process.env.VIGIE_TEST_DOCKER!=="1"
},async()=>{
  const work=await mkdtemp(join(tmpdir(),"railway-test-"));
  const prepared=join(work,"prepared"),source=join(work,"source"),tools=join(work,"tools");
  try {
    for(const dir of [prepared,source,tools]) await mkdir(dir,{mode:0o755});
    const manifest={name:"sample",version:"1.0.0",dependencies:{serve:"14.2.5",pg:"8.16.3"},
      scripts:{build:"node compile.cjs",test:"node verify.cjs"}};
    await writeFile(join(prepared,"package.json"),JSON.stringify(manifest));
    await writeFile(join(source,"package.json"),JSON.stringify(manifest));
    const uid=process.getuid?.()??1000;
    await runCommand("docker",[...hardening,"--user="+uid,"-w","/prepared",...mount(prepared,"/prepared",false),
      ...mount(tools,"/rail-tools",false),"node:24-bookworm","sh","-ec",
      "npm install --prefix /rail-tools/bin --ignore-scripts --no-audit --no-fund pnpm@10 && "+
      "/rail-tools/bin/node_modules/.bin/pnpm install --ignore-scripts --store-dir=/rail-tools/store"],{timeout:240000});
    const compile=`const fs=require("node:fs");
      fs.mkdirSync("dist"); fs.writeFileSync("dist/index.html","<p>Vigie</p>");
      fs.mkdirSync("build/bin",{recursive:true});
      for (const f of ["package.json","pnpm-lock.yaml","ace","bin/server.js"]) fs.copyFileSync(f,"build/"+f);`;
    await mkdir(join(source,"bin"));
    await writeFile(join(source,"compile.cjs"),compile);
    await writeFile(join(source,"verify.cjs"),`if (process.env.DATABASE_URL) {
      if(process.env.PGDATABASE!=="trial_checks") process.exit(1);
      const c=new (require("pg").Client)({connectionString:process.env.DATABASE_URL});
      c.connect().then(()=>c.query("select * from sample")).then(()=>c.end());
    }`);
    await writeFile(join(source,"ace"),`const c=new (require("pg").Client)({connectionString:process.env.DATABASE_URL});
      if(process.argv.slice(2).join(" ")!=="migration:run --force") process.exit(1);
      c.connect().then(()=>c.query("create table if not exists sample(id int); create table if not exists adonis_schema(id int); insert into adonis_schema select 1 where not exists (select 1 from adonis_schema)")).then(()=>c.end())`);
    await writeFile(join(source,"bin/server.js"),`const c=new (require("pg").Client)({connectionString:process.env.DATABASE_URL});
      c.connect().then(()=>c.query("select * from sample")).then(()=>
        require("node:http").createServer((req,res)=>res.end("ok")).listen(+process.env.PORT,process.env.HOST))`);
    async function run(railway:"static"|"adonis",packAdonis=false) {
      const args=offlineArguments(source,prepared,{railway,pnpm:true,node:"24",member:"",git:false,custom:false,requireBuild:true});
      args.splice(1,0,...mount(tools,"/rail-tools"));
      if(packAdonis) args[args.length-1]=JSON.stringify({...JSON.parse(args.at(-1)!),packAdonis});
      const raw=railway==="adonis" ? await withTrialPostgres(args) : await runCommand("docker",args,{timeout:240000});
      const {compiled}=JSON.parse(raw);
      if(packAdonis) {
        assert.match(compiled.server,/^[a-f0-9]{64}$/);
        assert.equal(Buffer.from(compiled.archive,"base64").subarray(0,2).toString("hex"),"1f8b");
      } else assert.equal(compiled,undefined);
      const result=checkedRailway(trialReport("copie",raw,"24"),raw,railway);
      if(compiled) assert.ok(!JSON.stringify(result).includes(compiled.archive));
      return result;
    }
    for (const recipe of ["static","adonis"] as const) {
      const result=await run(recipe,recipe==="adonis");
      assert.equal(result.status,"passed",result.message);
      assert.match(result.message,/HTTP 200/);
      if (recipe==="adonis") assert.match(result.message,/registre des migrations inchangé/);
    }
    await writeFile(join(source,"ace"),`const c=new (require("pg").Client)({connectionString:process.env.DATABASE_URL});
      c.connect().then(()=>c.query("create table if not exists sample(id int); create table if not exists adonis_schema(id int); insert into adonis_schema values (1)")).then(()=>c.end())`);
    const changed=await run("adonis");
    assert.equal(changed.status,"blocked",changed.message);
    assert.match(changed.message,/registre des migrations différent/);
    await writeFile(join(source,"ace"),"process.exit(1)");
    const blocked=await run("adonis");
    assert.notEqual(blocked.status,"passed");
    assert.match(blocked.message,/migration/);
    const wrongPage="require('node:http').createServer((req,res)=>res.end('wrong')).listen(3389)";
    await writeFile(join(source,"compile.cjs"),compile+"fs.writeFileSync('node_modules/.bin/serve',"+
      JSON.stringify("#!/usr/bin/env node\n"+wrongPage+"\n")+");");
    const wrong=await run("static");
    assert.equal(wrong.status,"incomplete");
    assert.match(wrong.message,/réponse locale conforme/);
  } finally {await rm(work,{recursive:true,force:true});}
});
