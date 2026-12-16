import { randomUUID } from "node:crypto";
import { environmentFingerprint } from "../src/lib/updates/test-environment";
import { gzipSync } from "node:zlib";
import { build } from "esbuild";
import { z } from "zod";
import { list, requireProject } from "../src/lib/db";
import type { Project } from "../src/lib/types";
import { postgresPool } from "../src/lib/storage";
import { readProjectObservationBatch } from "../src/lib/project-observation-batch";
import { automaticControlFresh } from "../src/lib/automatic-control-state";
import { hostedDependencyPreflight, publishedDependencyReceipt } from "../src/lib/updates/preview-service";
import { receiptVersions } from "../src/lib/updates/receipt-versions";
import { currentAssessmentEvidence } from "../src/lib/updates/assessment";
import { packageAdvisories, type PackageIdentity } from "../src/lib/updates/advisories";
import { readCatalogLock, resolveCatalogLock } from "../src/lib/updates/catalog-lock";
import { movedSelectors, verifyPins } from "../src/lib/updates/catalog-partial";
import { runCatalogTrial } from "../src/lib/updates/catalog-trial";
import { qualifyReduction } from "../src/lib/updates/catalog-reduction";
import { vercelUpdateRequest } from "../src/lib/updates/providers";
import { offerCatalogLock, retainCatalogLock, reviewedCatalogLock } from "../src/lib/updates/catalog-transfer";
import { catalogBrowserProof, protectedSource, previewBody, previewMatches, previewResult, replaySelection, previewOverrides, reviewedPins,
  type CatalogPreview, type PreviewPlan } from "../src/lib/updates/catalog-preview";

let stage="Lecture du bilan";
async function main(){
  const assessment=z.uuid().parse(process.env.VIGIE_ASSESSMENT);
  const remote=z.string().regex(/^prj_[\w-]+$/).parse(process.env.VIGIE_PREVIEW_PROJECT);
  const held=process.env.VIGIE_HOLD?.trim().split(/\s+/).filter(Boolean)??[];
  const db=postgresPool();
  const {rows:[row]}=await db.query("SELECT project_id FROM update_runs WHERE id=$1",[assessment]);
  const project=await requireProject(row.project_id,"live");
  const projects=await list<Project>("projects","live");
  async function current(){
    const observation=(await readProjectObservationBatch([project],projects)).get(project.id);
    const u=observation?.updates,run=u?.assessment;
    const target=u?.targets.find(t=>t.remoteId===remote && t.provider==="vercel");
    if(!observation || !target || target.sharedLock || target.root || target.mode!=="git" || target.vercelArchive ||
       target.sourceBlock || observation.detail.routing?.held?.includes("vercel:"+remote) ||
       run?.id!==assessment || run.stage!=="completed")throw Error();
    const item=currentAssessmentEvidence(observation.detail,u).find(r=>r.targetId===target.id);
    const control=u?.automaticControls?.find(c=>c.targetId===target.id);
    if(!item?.preflightOnly || !item.catalogSelection?.lock?.partial || !control || !automaticControlFresh(control) ||
       control.identity!==run.assessmentSources?.[target.id] || control.securityCoverage?.source!=="vercel" ||
       control.securityCoverage.deploymentId!==item.previousDeploymentId)throw Error();
    return {item,target,identity:control.identity,coverage:control.securityCoverage,control};
  }
  const {target,item,identity,coverage,control}=await current();
  const selection=item.catalogSelection!,k=selection.lock!;
  const report:CatalogPreview={checkedAt:new Date().toISOString(),held,originalDigest:k.digest!,status:"incomplete",message:"Essai en cours."};
  const key="vigie:catalog-preview:"+assessment+":"+remote;
  const recheck=process.env.VIGIE_RECHECK==="true";
  const saved=recheck ? (await db.query("SELECT data FROM wordpress_catalog WHERE cache_key=$1 AND expires_at>$2",
    [key,new Date().toISOString()])).rows[0]?.data : undefined;
  const prior:CatalogPreview|undefined=saved && JSON.parse(saved);
  if (recheck && (!prior || prior.status!=="ready" || !prior.deployment || !prior.manifest ||
    prior.homepage?.http!==200 || prior.originalDigest!==report.originalDigest)) throw Error();
  const save=async()=>{
    if (recheck) return;
    report.checkedAt=new Date().toISOString();
    await db.query("INSERT INTO wordpress_catalog(cache_key,data,expires_at) VALUES($1,$2,$3) ON CONFLICT(cache_key) DO UPDATE SET data=excluded.data,expires_at=excluded.expires_at",
      [key,JSON.stringify(report),new Date(Date.now()+24*3600000).toISOString()]);
  };
  const block=(message:string)=>{report.status="blocked";report.message=message;};
  const api=(path:string)=>vercelUpdateRequest(target,path);
  try{
    stage="Vérification de la production et de la protection Vercel";
    const [[production,commit,request,digest]]=JSON.parse(identity)[5];
    if(item.previousDeploymentId!==production || !request)throw Error();
    const host=async()=>{
      const [p,d]=await Promise.all([api("/v9/projects/"+remote),api("/v13/deployments/"+production)]);
      const reason=protectedSource(p,d,remote,production,commit,selection.node);
      if(reason || report.environment!==environmentFingerprint(p))throw Error();
      if(d.meta?.vigieRequest!==request || d.meta?.vigieDependencyMode!=="npm")throw Error();
      return p;
    };
    const first=await api("/v9/projects/"+remote);
    const reason=protectedSource(first,await api("/v13/deployments/"+production),remote,production,commit,selection.node);
    if(reason)return block(reason);
    report.environment=environmentFingerprint(first);
    if (!report.environment || prior?.environment && prior.environment!==report.environment)
      return block("Environnement Vercel non confirmé ou modifié.");
    if(k.manager!=="npm")return block("La prévisualisation figée de ce gestionnaire reste à qualifier.");
    await host();
    const checked=await hostedDependencyPreflight(target,true);
    if(checked.scope.productionId!==production || checked.scope.commit!==commit || checked.manager!=="npm")throw Error();
    stage="Reconstitution du plan";
    const before=receiptVersions(await publishedDependencyReceipt(target,request),[[production,commit,request,digest]],commit);
    const inventory=coverage.lockVersions??coverage.inventory;
    if(!before || !inventory?.length || !Object.entries(before).every(([name,v])=>inventory.some(p=>p.name===name&&p.version===v)))throw Error();
    const versions=replaySelection(selection,before,held),node=selection.node;
    let pins=k.partial!.pins;
    const raw=prior?.plan && prior.deployment && await reviewedCatalogLock(prior.deployment,prior.plan.lockDigest);
    if (recheck && (!raw || !prior?.plan)) throw Error();
    if (prior?.plan) pins=reviewedPins(pins,prior.plan.overrides);
    let lock=raw ? readCatalogLock(raw,"npm",versions) :
      await resolveCatalogLock("npm",node,versions,undefined,undefined,pins.length?pins:undefined);
    if("reason" in lock || !lock.npmLock)
      return block("Les versions ou les règles indirectes ne sont plus reproductibles.");
    if(pins.length && !verifyPins(lock,lock,pins.map(p=>({...p,from:p.to})))){
      if(recheck) throw Error();
      const updated=movedSelectors(lock,pins);
      if(!updated)return block("La portée des règles indirectes a changé.");
      const revised=await resolveCatalogLock("npm",node,versions,undefined,undefined,updated);
      if("reason" in revised || !revised.npmLock || !verifyPins(lock,revised,updated))
        return block("Les règles indirectes adaptées ne sont pas confirmées.");
      pins=updated;
      lock=revised;
    }
    stage="Comparaison OSV";
    const keyOf=(p:PackageIdentity)=>p.name+"@"+p.version;
    const scan=await packageAdvisories([...inventory,...lock.packages]);
    const ids=new Map(scan.map(a=>[keyOf(a),a.ids]));
    const signals=(pkgs:PackageIdentity[])=>new Set(pkgs.flatMap(p=>ids.get(keyOf(p))!.map(id=>p.name+" "+id)));
    const initial=signals(inventory),candidate=signals(lock.packages);
    report.initial=initial.size; report.findings=candidate.size;
    report.reduction=qualifyReduction(control,digest,lock.packages,scan);
    if([...candidate].some(signal=>!initial.has(signal)))return block("Nouveau signalement OSV. Prévisualisation refusée.");
    const plan:PreviewPlan={commit,productionId:production,node,versions,lockDigest:lock.hash,overrides:previewOverrides(pins),allowances:[]};
    report.plan=plan;
    if (recheck && (JSON.stringify(prior?.plan)!==JSON.stringify(plan) ||
      JSON.stringify(prior?.reduction)!==JSON.stringify(report.reduction))) throw Error();
    stage="Nouvel essai isolé";
    const trials=await runCatalogTrial(target,commit,production,request,{manager:"npm",versions,lock,node,pins,
      browserVerified(manifest){report.browser={manifest,lock:plan.lockDigest,commit,production,node,checkedAt:Date.now()};}});
    report.trials=trials;
    if(!trials.some(t=>t.scope==="Verrou npm" && t.status==="passed") ||
       !trials.some(t=>t.scope==="Compilation" && t.status==="passed") ||
       trials.some(t=>["Essai isolé","Archive","Installation","Moteur Node"].includes(t.scope) ||
          t.status==="blocked" && !["Accueil Next.js","Rendu React"].includes(t.scope) ||
          t.scope==="Tests applicatifs" && t.status!=="passed" && !/commande absente|aucun test détecté/.test(t.message)))
      return block("Essai isolé incomplet ou en échec avant le contrôle de l’accueil.");
    stage="Préparation de la prévisualisation";
    const p=await host();
    if((await current()).identity!==identity)throw Error();
    if (recheck) {
      stage="Correspondance des tests navigateur et du candidat";
      if (!prior || !catalogBrowserProof({...prior,browser:report.browser}))throw Error();
      const d=await api("/v13/deployments/"+prior.deployment);
      if (d.readyState!=="READY" || !d.meta?.vigieRequest || !previewMatches(d,prior.deployment!,remote,plan,d.meta.vigieRequest))throw Error();
      const updated=await db.query("UPDATE wordpress_catalog SET data=$1 WHERE cache_key=$2 AND data=$3 AND expires_at>$4",
        [JSON.stringify({...prior,environment:report.environment,browser:report.browser,trials}),key,saved,new Date().toISOString()]);
      if (updated.rowCount!==1)throw Error();
      const {refreshCatalogReviews}=await import("../src/lib/updates/catalog-monitor");
      if (!(await refreshCatalogReviews(undefined,key)).verified)throw Error();
      report.status="ready";
      report.message="Tests navigateur confirmés sur le candidat existant. Aucun déploiement demandé.";
      return;
    }
    const worker=gzipSync((await build({entryPoints:["scripts/catalog-preview-build.ts"],bundle:true,minify:true,
      platform:"node",target:"node22",format:"cjs",write:false})).outputFiles[0].contents).toString("base64");
    const lease=await offerCatalogLock(lock.npmLock!,lock.hash);
    try{
      const requestId=randomUUID();
      stage="Création de la prévisualisation";
      const payload=previewBody(remote,p.name,p.link.repoId,plan,worker,lease.token,requestId);
      const {id}=await vercelUpdateRequest(target,"/v13/deployments?forceNew=1","POST",payload);
      if(!/^dpl_[\w-]+$/.test(id) || id===production)throw Error();
      report.deployment=id;
      await save();
      stage="Suivi du déploiement protégé";
      for(let i=0;i<120;i++){
        await new Promise(resolve=>setTimeout(resolve,7000));
        const d=await api("/v13/deployments/"+id);
        if(!previewMatches(d,id,remote,plan,requestId))throw Error();
        if(!["READY","ERROR","CANCELED"].includes(d.readyState))continue;
        await host();
        const events=await api("/v3/deployments/"+id+"/events?limit=1000&direction=backward");
        const lines=events.map((e:any)=>String(e.text??e.payload?.text??"").trim());
        const result=previewResult(lines,plan.lockDigest);
        if(result.error || d.readyState!=="READY" || !result.manifest)return block(result.error||"Vercel n’a pas validé la compilation.");
        report.manifest=result.manifest;
        stage="Contrôle anonyme de la protection";
        if(!/^[a-z0-9-]+\.vercel\.app$/.test(d.url))throw Error();
        const url="https://"+d.url;
        const response=await fetch(url,{method:"GET",redirect:"manual",signal:AbortSignal.timeout(20000)});
        await response.body?.cancel();
        if(!(response.status===401 && response.headers.get("server")?.toLowerCase()==="vercel" ||
             [302,307].includes(response.status) && /^https:\/\/vercel\.com\/(sso|login)/.test(response.headers.get("location")||"")))throw Error();
        await host();
        if((await current()).identity!==identity)throw Error();
        if (report.reduction) await retainCatalogLock(lock.npmLock!,plan.lockDigest,id,Date.now());
        report.url=url;
        report.status="ready";
        report.message="Prévisualisation protégée. Verrou et manifeste confirmés après compilation. Tests fonctionnels et validation humaine requis.";
        return;
      }
    } finally {await lease.revoke();}
    throw Error();
  } catch {
    report.message=stage+" non confirmé. Aucune promotion demandée.";
  } finally {
    await save();
    console.log(report.status,report.message);
    if(report.status==="incomplete" || recheck && report.status!=="ready")process.exitCode=1;
  }
}
main().catch(()=>{console.error(stage+" non confirmé.");process.exitCode=1;}).finally(()=>postgresPool().end());
