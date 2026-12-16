// Read the provider's JSON logs for one previous preview. No request IDs,
// paths, user attributes, environment values or raw logs go into the report.
import { spawnSync } from "node:child_process";
import { z } from "zod";
import { postgresPool } from "../src/lib/storage";
import { withVercelCredentials } from "../src/lib/vercel";
import { readUpdateRun } from "../src/lib/updates/storage";
import { vercelUpdateRequest } from "../src/lib/updates/providers";
import { homepageEvidence } from "../src/lib/updates/catalog-traffic";
import { protectedSource, type CatalogPreview } from "../src/lib/updates/catalog-preview";

async function main(){
  const assessment=z.uuid().parse(process.argv[2]);
  const remote=z.string().regex(/^prj_[\w-]+$/).parse(process.argv[3]);
  const run=await readUpdateRun(assessment);
  const target=run?.targets.find(t=>t.remoteId===remote && t.provider==="vercel");
  if(!target || run?.purpose!=="assessment")throw Error();
  const key="vigie:catalog-preview:"+assessment+":"+remote;
  const db=postgresPool();
  const {rows:[row]}=await db.query("SELECT data FROM wordpress_catalog WHERE cache_key=$1 AND expires_at>$2",[key,new Date().toISOString()]);
  const report:CatalogPreview=JSON.parse(row.data);
  const {plan,deployment}=report;
  if(!plan || !deployment || !report.manifest || report.status!=="ready")throw Error();
  const api=(path:string)=>vercelUpdateRequest(target,path);
  const [p,d,candidate]=await Promise.all([api("/v9/projects/"+remote),api("/v13/deployments/"+plan.productionId),api("/v13/deployments/"+deployment)]);
  if(protectedSource(p,d,remote,plan.productionId,plan.commit,plan.node) || candidate.id!==deployment ||
    candidate.projectId!==remote || candidate.gitSource?.sha!==plan.commit || candidate.readyState!=="READY" ||
    candidate.target!=null && candidate.target!=="preview" || candidate.meta?.vigieCatalogDigest!==plan.lockDigest ||
    candidate.meta?.vigieDependencyMode!=="catalog-preview")throw Error();
  const signal=await withVercelCredentials(target.connectionId,async(token,team)=>{
    const logs=(source:"requests"|"runtime")=>{
      const cli=process.env.VIGIE_VERCEL_CLI;
      const result=spawnSync(cli?process.execPath:"vercel",[...(cli?[cli]:[]),"logs",source,"--project",remote,
        "--deployment",deployment,...(team?["--scope",team]:[]),"--since","1h","--limit","250","--json","--non-interactive"],{
        timeout:45000,encoding:"utf8",maxBuffer:8000000,env:{NODE_ENV:"production",PATH:process.env.PATH,
          SystemRoot:process.env.SystemRoot,APPDATA:process.env.APPDATA,LOCALAPPDATA:process.env.LOCALAPPDATA,
          HOME:process.env.HOME,TEMP:process.env.TEMP,USERPROFILE:process.env.USERPROFILE,VERCEL_TOKEN:token,VERCEL_TELEMETRY_DISABLED:"1"}});
      if(result.status!==0)throw Error();
      return result.stdout.split("\n").filter(Boolean).map(line=>JSON.parse(line));
    };
    const traffic=logs("requests");
    const first=homepageEvidence(traffic,[],remote,deployment);
    return first && first.http>=500?homepageEvidence(traffic,logs("runtime"),remote,deployment):first;
  });
  if(!signal)throw Error();
  if(report.homepage?.http && report.homepage.http>=500 && signal.http<500)throw Error();
  report.homepage=signal;
  const write=await db.query("UPDATE wordpress_catalog SET data=$1 WHERE cache_key=$2 AND data=$3 AND expires_at>$4",
    [JSON.stringify(report),key,row.data,new Date().toISOString()]);
  if(write.rowCount!==1)throw Error();
  if(signal.http===200 && report.reduction) {
    const {refreshCatalogReviews}=await import("../src/lib/updates/catalog-monitor");
    console.log("Contrôle du candidat",await refreshCatalogReviews(undefined,key));
  }
  console.log(target.name,signal.http,signal.message);
}
main().catch(()=>{console.error("Accueil non confirmé. Aucune validation ajoutée.");process.exitCode=1;}).finally(()=>postgresPool().end());
