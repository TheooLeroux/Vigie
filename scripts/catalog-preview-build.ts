// Bundled separately. The preview worker never receives a Vercel API token.
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { pinHostedManifest, type HostedNpmPlan } from "../src/lib/updates/hosted-npm-plan";

const digest=(value:string)=>createHash("sha256").update(value).digest("hex");
const read=(file:string)=>readFileSync(file,"utf8");
const {VERCEL_GIT_COMMIT_SHA,VERCEL_ENV,VIGIE_CANDIDATE,VIGIE_DELIVERY}=process.env;
let stage="identity";
async function run(){
  const plan=JSON.parse(VIGIE_CANDIDATE!) as HostedNpmPlan & {node:string;lockDigest:string};
  if(VERCEL_ENV!=="preview" || VERCEL_GIT_COMMIT_SHA!==plan.commit || !/^[a-f0-9]{40}$/.test(plan.commit) ||
    !/^[a-f0-9]{64}$/.test(plan.lockDigest))throw Error();
  stage="runtime";
  if(process.versions.node!==plan.node)throw Error();
  delete process.env.VIGIE_DELIVERY;
  delete process.env.VIGIE_CANDIDATE;
  delete process.env.VIGIE_PREVIEW_WORKER;
  if(process.argv[2]==="install"){
    stage="source";
    const app=JSON.parse(read("package.json"));
    if(app.workspaces || !app.scripts?.build || ["npm-shrinkwrap.json","pnpm-lock.yaml","yarn.lock",".npmrc"].some(f=>existsSync(f)))throw Error();
    pinHostedManifest(app,plan);
    // Reproduce the exact synthetic installation from the isolated runner.
    // Only the disposable build has a temporary package manifest.
    app.overrides=plan.overrides;
    stage="delivery";
    if(!VIGIE_DELIVERY || !/^[a-f0-9]{64}$/.test(VIGIE_DELIVERY))throw Error();
    const response=await fetch("https://vigie-azure.vercel.app/api/catalog-lock",{method:"POST",
      headers:{authorization:"Bearer "+VIGIE_DELIVERY},redirect:"error",signal:AbortSignal.timeout(30000)});
    if(!response.ok)throw Error();
    const raw=await response.text();
    stage="digest";
    if(digest(raw)!==plan.lockDigest)throw Error();
    const input=JSON.stringify({private:true,name:"vigie-catalog-check",version:"1.0.0",dependencies:plan.versions,overrides:plan.overrides});
    writeFileSync("package.json",input);
    writeFileSync("package-lock.json",raw);
    stage="install";
    const installed=spawnSync("npm",["ci","--include=dev","--strict-peer-deps","--engine-strict","--ignore-scripts","--no-audit","--no-fund"],
      {stdio:"ignore",timeout:300000});
    if(installed.status!==0 || read("package.json")!==input)throw Error();
    const content=JSON.stringify(app);
    writeFileSync("package.json",content);
    writeFileSync("/tmp/vigie-manifest",digest(content),{flag:"wx"});
    verify(plan);
    console.log("VIGIE_PREVIEW_INSTALLED "+plan.lockDigest);
    return;
  }
  if(process.argv[2]!=="build")throw Error();
  verify(plan);
  stage="build";
  const built=spawnSync("npm",["run","build"],{timeout:480000,encoding:"utf8",maxBuffer:12_000_000});
  if(built.status!==0) {
    const text=String(built.stderr)+"\n"+String(built.stdout);
    if(/Missing.*env|environment variable|DATABASE_URL|missing.*key|must be set|not configured/i.test(text))stage="config";
    else if(/Type error:|\bTS\d{4,5}\b/.test(text))stage="types";
    else if(/prerender|collect page data/i.test(text))stage="prerender";
    else if(/ENOTFOUND|fetch failed|ECONNREFUSED/i.test(text))stage="network";
    throw Error();
  }
  verify(plan);
  console.log("VIGIE_PREVIEW_OK "+plan.lockDigest+" "+read("/tmp/vigie-manifest"));
}
function verify(plan:HostedNpmPlan){
  stage="graph";
  const raw=read("package-lock.json");
  if(digest(raw)!==plan.lockDigest || digest(read("package.json"))!==read("/tmp/vigie-manifest"))throw Error();
  const packages=JSON.parse(raw).packages;
  const observed=JSON.parse(read("node_modules/.package-lock.json")).packages;
  for(const [path,p] of Object.entries(observed) as [string,any][]){
    if(!path)continue;
    const locked=packages[path];
    if(!locked || p.version!==locked.version || p.integrity!==locked.integrity || p.link)throw Error();
  }
  for(const [name,v] of Object.entries(plan.versions)){
    if(observed["node_modules/"+name]?.version!==v || JSON.parse(read("node_modules/"+name+"/package.json")).version!==v)throw Error();
  }
}
run().catch(()=>{console.error("VIGIE_PREVIEW_STOP "+stage);process.exitCode=1;});
