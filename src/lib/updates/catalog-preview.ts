import type { HostedNpmPlan } from "./hosted-npm-plan";
import type { CatalogPin, UpdateResult } from "./types";
import type { Versions } from "./catalog-lock";
import { matchesBrowserProof, type BrowserTestProof } from "./browser-test-proof";

type Selection=NonNullable<UpdateResult["catalogSelection"]>;
export type PreviewPlan=HostedNpmPlan & {node:string;lockDigest:string};
export type CatalogPreview={
  checkedAt:string; status:"blocked"|"ready"|"incomplete"; message:string;
  held:string[]; deployment?:string; url?:string; manifest?:string;
  plan?:PreviewPlan; findings?:number; initial?:number; originalDigest:string;
  homepage?:{at:string;http:number;message:string};
  reduction?:import("./catalog-reduction").Reduction;
  browser?:BrowserTestProof;
  environment?:string;
  monitoredAlerts?:string[];
  verification?:{
    state:"verified"|"changed"|"unavailable";
    checkedAt:string;
    controlAt?:string;
    message:string;
  };
  trials?:{scope:string;status:"passed"|"blocked"|"incomplete";message:string}[];
};
export function catalogBrowserProof(report:CatalogPreview,now=Date.now()){
  const p=report.plan;
  if (p && report.manifest && matchesBrowserProof(report.browser,{commit:p.commit,production:p.productionId,
    node:p.node,manifest:report.manifest,lock:p.lockDigest},now)) return report.browser;
}
export function matchesSelection(report:CatalogPreview,digest?:string){
  return !!digest && (report.originalDigest===digest || report.verification?.state==="verified" && report.plan?.lockDigest===digest);
}

export function replaySelection(selection:Selection,before:Versions,held:string[]){
  const lock=selection.lock;
  if(!lock?.partial || !lock.manual || lock.status!=="review" || lock.added!==0 || !lock.digest ||
    selection.examined!==Object.keys(before).length || !selection.simulated || !selection.changes.length)throw Error();
  const result={...before}, seen=new Set<string>();
  for(const line of selection.changes){
    const [name,from,to,...other]=line.split(/ · | → /);
    if(!Object.hasOwn(result,name) || result[name]!==from || !/^\d+\.\d+\.\d+$/.test(to) ||
      from===to || other.length || seen.has(name))throw Error();
    seen.add(name);
    if(!held.includes(name))result[name]=to;
  }
  if(held.some(n=>!seen.has(n)) || new Set(held).size!==held.length || held.length>=seen.size)throw Error();
  return result;
}

export function previewOverrides(pins:CatalogPin[]){
  const result:HostedNpmPlan["overrides"]={};
  for(const p of pins)(result[p.parent]??={})[p.child]=p.to;
  return result;
}
// A replay takes the exact parent selectors previously verified, even if a
// fresh registry resolution would now choose another compatible parent.
export function reviewedPins(pins:CatalogPin[],overrides:HostedNpmPlan["overrides"]){
  const resolved=pins.map(pin=>{
    const name=pin.parent.slice(0,pin.parent.lastIndexOf("@"));
    const parents=Object.keys(overrides).filter(parent=>parent.slice(0,parent.lastIndexOf("@"))===name &&
      overrides[parent][pin.child]===pin.to);
    if (parents.length!==1) throw Error("Règle indirecte ambiguë.");
    return {...pin,parent:parents[0]};
  });
  if (JSON.stringify(previewOverrides(resolved))!==JSON.stringify(overrides))throw Error("Règles indirectes différentes.");
  return resolved;
}

// A protected build is evidence, never a request to publish. Only an explicit
// fixed plan can use this evidence and it cannot add audit exemptions.
export function matchesCatalogProof(plan:HostedNpmPlan,report:CatalogPreview|undefined,commit:string,productionId:string){
  const ref=plan.catalog, tested=report?.plan;
  return !!ref && !!report && report.status==="ready" && report.homepage?.http===200 &&
    !!tested && !!ref.deployment && ref.deployment===report.deployment && ref.deployment!==productionId &&
    /^[a-f0-9]{64}$/.test(ref.manifest) && ref.manifest===report.manifest &&
    plan.commit===commit && tested.commit===commit && plan.productionId===productionId && tested.productionId===productionId &&
    !!plan.node && tested.node===plan.node && /^[a-f0-9]{64}$/.test(tested.lockDigest) && plan.lockDigest===tested.lockDigest &&
    JSON.stringify(plan.versions)===JSON.stringify(tested.versions) && JSON.stringify(plan.overrides)===JSON.stringify(tested.overrides) &&
    JSON.stringify(ref.reduction)===JSON.stringify(report.reduction) &&
    !plan.allowances.length && !tested.allowances.length;
}

export function protectedSource(p:any,base:any,id:string,production:string,commit:string,node:string){
  if(p?.id!==id || p.targets?.production?.id!==production || base?.id!==production || base.projectId!==id ||
    base.target!=="production" || base.readyState!=="READY" || p.link?.type!=="github" || !p.link.repoId ||
    base.gitSource?.type!=="github" || String(base.gitSource.repoId)!==String(p.link.repoId) ||
    base.gitSource.sha!==commit || base.meta?.githubCommitSha!==commit || !/^[a-f0-9]{40}$/.test(commit) ||
    base.projectSettings?.nodeVersion!==node.split(".")[0]+".x" || p.rootDirectory || base.projectSettings?.rootDirectory ||
    p.commandForIgnoringBuildStep || !p.autoExposeSystemEnvs) return "Source ou configuration Vercel non confirmée.";
  if(!["all_except_custom_domains","prod_deployment_urls_and_all_previews","all"].includes(p.ssoProtection?.deploymentType))
    return "Protection des prévisualisations non confirmée.";
  if(!Array.isArray(p.env) || p.env.some((v:any)=>!Array.isArray(v.target) || v.target.includes("preview") && v.target.includes("production")))
    return "Variables de prévisualisation et de production non séparées.";
  return undefined;
}

export function previewBody(project:string,name:string,repoId:string|number,plan:PreviewPlan,worker:string,token:string,request:string){
  if(!/^[a-f0-9]{64}$/.test(token) || !/^[a-f0-9]{64}$/.test(plan.lockDigest) || !/^[a-f0-9]{40}$/.test(plan.commit) ||
    !/^(?:22|24|26)\.\d+\.\d+$/.test(plan.node) || !/^[\w+/=]+$/.test(worker) ||
    worker.length+JSON.stringify(plan).length>55000)throw Error();
  const guard='test "$VERCEL_ENV" = preview && ';
  return {
    project,name,autoAssignCustomDomains:false,
    gitSource:{type:"github",repoId,ref:plan.commit,sha:plan.commit},
    projectSettings:{nodeVersion:plan.node.split(".")[0]+".x",
      installCommand:guard+'printf %s "$VIGIE_PREVIEW_WORKER" | base64 -d | gzip -dc > /tmp/vigie-catalog.cjs && node /tmp/vigie-catalog.cjs install',
      buildCommand:guard+'node /tmp/vigie-catalog.cjs build'},
    build:{env:{VIGIE_PREVIEW_WORKER:worker,VIGIE_DELIVERY:token,VIGIE_CANDIDATE:JSON.stringify(plan)}},
    meta:{vigieRequest:request,vigieBaseline:plan.productionId,vigieDependencyMode:"catalog-preview",vigieCatalogDigest:plan.lockDigest}
  };
}

export function previewMatches(d:any,id:string,project:string,plan:PreviewPlan,request:string){
  return d?.id===id && id!==plan.productionId && d.projectId===project && (d.target==null || d.target==="preview") &&
    d.gitSource?.sha===plan.commit && d.meta?.vigieRequest===request && d.meta?.vigieBaseline===plan.productionId &&
    d.meta?.vigieCatalogDigest===plan.lockDigest && d.meta?.vigieDependencyMode==="catalog-preview" &&
    d.projectSettings?.nodeVersion===plan.node.split(".")[0]+".x";
}
export function previewResult(lines:string[],digest:string){
  const stages:Record<string,string>={identity:"Identité de la prévisualisation", runtime:"Version exacte de Node",source:"Manifeste du dépôt",
    delivery:"Transfert du verrou",digest:"Empreinte du verrou",install:"Installation figée",graph:"Inventaire installé",
    build:"Compilation",config:"Configuration de compilation",types:"Types",prerender:"Pré-rendu",network:"Accès réseau"};
  const stop=lines.map(l=>/^VIGIE_PREVIEW_STOP (\w+)$/.exec(l)?.[1]).find(Boolean);
  if(stop)return {error:(Object.hasOwn(stages,stop)?stages[stop]:"Contrôle Vercel")+" en échec."};
  const matches=lines.flatMap(l=>/^VIGIE_PREVIEW_OK ([a-f0-9]{64}) ([a-f0-9]{64})$/.exec(l)??[]).slice(1);
  if(matches.length!==2 || matches[0]!==digest || !lines.includes("VIGIE_PREVIEW_INSTALLED "+digest))
    return {error:"Le build ne confirme pas le verrou testé."};
  return {manifest:matches[1]};
}
