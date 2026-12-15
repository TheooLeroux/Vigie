import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { satisfies } from "semver";
import { z } from "zod";
import { catalogManifest, pinnedInput, readCatalogLock, type Manager, type Resolution, type Versions } from "./catalog-lock";
import { githubUpdateToken, repositoryAllowed } from "./github";
import { hardening, mount, offlineArguments, trialDirectory, type Trial } from "./isolated-review";
import { runCommand } from "./process";
import { vercelUpdateRequest } from "./providers";
import { prepareFonts } from "./trial-fonts";
import type { CatalogPin, UpdateTarget } from "./types";

type Proposal = {manager:Manager; versions:Versions; lock:Exclude<Resolution,{reason:string}>; pins:CatalogPin[]; node:string};
const scope="Essai isolé";
const incomplete=(message:string):Trial=>({scope,status:"incomplete",message});
const labels={tsc:"TypeScript",typecheck:"Types","type-check":"Types",test:"Tests applicatifs",build:"Compilation"};
const reasons={
  absent:"commande absente", empty:"aucun test détecté", timeout:"délai dépassé", fonts:"polices non confirmées hors ligne",
  network:"accès réseau requis", env:"configuration privée à vérifier", prisma:"génération du client Prisma à vérifier",
  module:"module introuvable", types:"erreur de types", lint:"contrôle ESLint en échec", esm:"format de module incompatible",
  exit:"commande en échec", artifact:"fichier de sortie non confirmé"
};
const schema=z.object({
  node:z.string(),steps:z.array(z.object({
    step:z.enum(["tsc","typecheck","type-check","test","build"]),
    flag:z.enum(["absent","empty","timeout","fonts","network","env","prisma","module","types","lint","esm","exit","artifact"]).optional(),
    code:z.string().regex(/^TS\d{4,5}$/).optional(),file:z.string().max(160).optional(),
    line:z.number().int().positive().max(999999).optional(),pkg:z.string().max(214).regex(/^(?:@[\w.-]+\/)?[\w.-]+$/).optional()
  })).min(2).max(3)
});

export function catalogTrialReport(raw:string,node:string,files:string[],versions:Versions):Trial[]{
  const report=schema.parse(JSON.parse(raw));
  const names=new Set(report.steps.map(s=>s.step));
  if(report.node!==node || names.size!==report.steps.length || !names.has("test") || !names.has("build"))
    throw Error("Contrôles incomplets");
  return report.steps.map(({step,flag,code,file,line,pkg})=>{
    const location=file && line && files.includes(file) ? " · "+file+" ligne "+line : "";
    const module=pkg && Object.hasOwn(versions,pkg) ? " · "+pkg : "";
    return {scope:labels[step],status:!flag?"passed":["types","lint","exit","esm","module"].includes(flag)?"blocked":"incomplete",
      message:flag?reasons[flag]+(code?" · "+code:"")+location+module+".":
        step==="build"?"Compilation hors ligne réussie et fichier de sortie confirmé.":"Commande réussie hors ligne."};
  });
}

export function trialInputs(plan:Proposal) {
  const {manager,versions,lock,pins}=plan;
  const raw=manager==="npm"?lock.npmLock:lock.pnpmLock;
  if(!raw || !/^(?:20|22|24|26)\.\d+\.\d+$/.test(plan.node)) throw Error("Verrou ou runtime absent");
  const parsed=readCatalogLock(raw,manager,versions);
  if(!("hash" in parsed) || parsed.hash!==lock.hash) throw Error("Verrou différent");
  const parts=(pins.length?pinnedInput(manager,versions,pins):catalogManifest(versions)).split("\n");
  return {raw,manifest:parts.pop()!,workspace:parts[0],file:manager==="npm"?"package-lock.json":"pnpm-lock.yaml"};
}

export function installArgs(prepared:string,manager:Manager,image:string) {
  const npm="npm ci --strict-peer-deps --engine-strict --ignore-scripts --include=dev --no-audit --no-fund";
  const pnpm="npx --yes --ignore-scripts --package=pnpm@11.25.0 -- pnpm install --frozen-lockfile --ignore-scripts --strict-peer-dependencies --config.engine-strict=true";
  return [...hardening,"--user="+(process.getuid?.()??1000)+":"+(process.getgid?.()??1000),
    "-e","npm_config_ignore_scripts=true","-e","npm_config_registry=https://registry.npmjs.org","-w","/prepared",
    ...mount(prepared,"/prepared",false),image,"sh","-ec",manager==="npm"?npm:pnpm];
}

// The online container sees only the synthetic manifest, public lock and scoped pins.
// Application files and scripts are mounted solely for the offline container.
export async function exerciseCatalog(work:string,root:string,files:string[],plan:Proposal,run=runCommand):Promise<Trial[]>{
  const result:Trial[]=[];
  let stage="Validation du verrou";
  try {
    const {manifest,workspace,file,raw}=trialInputs(plan);
    const prepared=await trialDirectory(work);
    await writeFile(join(prepared,"package.json"),manifest);
    if(workspace)await writeFile(join(prepared,"pnpm-workspace.yaml"),workspace);
    await writeFile(join(prepared,file),raw);
    stage="Chargement de Node "+plan.node;
    const tag="node:"+plan.node+"-bookworm";
    await run("docker",["pull",tag],{timeout:120000});
    const image=(await run("docker",["image","inspect","--format={{.Id}}",tag])).trim();
    if(!/^sha256:[a-f0-9]{64}$/.test(image))throw Error();
    stage="Installation figée "+plan.manager;
    await run("docker",installArgs(prepared,plan.manager,image),{timeout:300000});
    stage="Contrôle de l’empreinte après installation";
    if(createHash("sha256").update(await readFile(join(prepared,file))).digest("hex")!==plan.lock.hash ||
       await readFile(join(prepared,"package.json"),"utf8")!==manifest)throw Error();
    result.push({scope:"Verrou "+plan.manager,status:"passed",message:"Empreinte SHA-256 confirmée avant et après installation sous Node "+plan.node+". Scripts d’installation désactivés."});
    stage="Exécution hors ligne";
    const fonts=plan.versions.next?await prepareFonts(root,files,work).catch(()=>undefined):undefined;
    const args=offlineArguments(root,prepared,{node:plan.node,member:"",git:false,custom:false,pnpm:plan.manager==="pnpm"});
    args.splice(1,0,...mount(join(process.cwd(),"scripts/catalog-trial.cjs"),"/catalog.cjs"),...(fonts?mount(fonts,"/fonts"):[]));
    args.splice(-4,4,image,"node","/catalog.cjs",JSON.stringify({fonts:!!fonts}));
    const output=await run("docker",args,{timeout:640000});
    result.push(...catalogTrialReport(output,plan.node,files,plan.versions));
  } catch { result.push(incomplete(stage+" non confirmé. Aucun résultat de publication.")); }
  return result;
}

// An active Vigie build can pin Node independently of the project default.
// Keep that difference visible even if the build succeeds locally.
async function host(target:UpdateTarget,commit:string,deployment:string,request:string|undefined,node:string):Promise<Trial>{
  const [project,base]=await Promise.all([vercelUpdateRequest(target,"/v9/projects/"+target.remoteId),
    vercelUpdateRequest(target,"/v13/deployments/"+deployment)]);
  const settings=base.projectSettings, branch=node.split(".")[0]+".x";
  if(project.id!==target.remoteId || project.targets?.production?.id!==deployment || base.id!==deployment ||
    base.projectId!==target.remoteId || base.readyState!=="READY" || base.target!=="production" ||
    base.gitSource?.sha!==commit || !settings || (settings.rootDirectory||"")!==target.root ||
    request && (base.meta?.vigieRequest!==request || base.meta?.vigieDependencyMode!=="npm"))throw Error("Production modifiée");
  const scope="Configuration Vercel";
  if(settings.nodeVersion!==branch)return {scope,status:"blocked",message:"La branche Node déployée diffère de la simulation."};
  if(project.nodeVersion!==branch)return {scope,status:"incomplete",message:"Node "+branch+" sur le déploiement, "+(project.nodeVersion||"branche inconnue")+" sur le projet. Confirmer la branche pour la prochaine construction."};
  return {scope,status:"passed",message:"Révision Git, déploiement et branche Node confirmés. La construction Vercel reste à valider."};
}

export async function runCatalogTrial(target:UpdateTarget,commit:string,deployment:string,request:string|undefined,plan:Proposal):Promise<Trial[]>{
  const repo=target.repository;
  if(process.env.VIGIE_ISOLATED_REVIEWS!=="1" || process.env.VIGIE_UPDATE_EXPECT_PURPOSE!=="assessment" ||
    target.provider!=="vercel" || target.mode!=="git" || target.root || target.sharedLock || target.vercelArchive ||
    !repo || !/^[\w.-]+\/[\w.-]+$/.test(repo) || !/^[a-f0-9]{40}$/.test(commit) ||
    !(repositoryAllowed(repo)||process.env.VIGIE_DEPENDENCY_READ_REPOSITORIES?.split(/[,\s]+/).includes(repo)) ||
    !githubUpdateToken(repo))return [incomplete("Lecture du dépôt ou périmètre Git non confirmé.")];
  const work=await mkdtemp(join(tmpdir(),"vigie-catalog-trial-"));
  const trials:Trial[]=[];
  let stage="Identification de la production";
  try {
    trials.push(await host(target,commit,deployment,request,plan.node));
    const {downloadGitArchive,extractArchive}=await import("./executor");
    const root=join(work,"source"),zip=join(work,"source.zip");
    stage="Lecture de la révision Git";
    await downloadGitArchive(repo,commit,zip,"browser-test");
    stage="Vérification de l’archive";
    const files=await extractArchive(zip,root,"browser-test");
    stage="Vérification du manifeste";
    const pkg=JSON.parse(await readFile(join(root,"package.json"),"utf8"));
    const names=new Set([pkg.dependencies,pkg.devDependencies,pkg.optionalDependencies].flatMap(s=>Object.keys(s||{})));
    if(pkg.workspaces || names.size!==Object.keys(plan.versions).length || [...names].some(n=>!Object.hasOwn(plan.versions,n)))
      return [...trials,incomplete("Les dépendances directes du manifeste ne correspondent pas au périmètre simulé.")];
    if(pkg.engines?.node && !satisfies(plan.node,pkg.engines.node))
      trials.push({scope:"Moteur Node",status:"blocked",message:"La version simulée ne respecte pas le manifeste."});
    if(pkg.scripts?.postinstall || pkg.scripts?.install || pkg.scripts?.prepare || pkg.scripts?.preinstall)
      trials.push({scope:"Installation",status:"incomplete",message:"Des scripts d’installation du projet restent à qualifier. Ils ne sont pas exécutés pendant la préparation."});
    if(pkg.overrides || pkg.resolutions || pkg.pnpm?.overrides || files.includes("pnpm-workspace.yaml") || files.includes(".npmrc"))
      trials.push({scope:"Manifeste",status:"incomplete",message:"Comparer les règles du dépôt et les réglages d’installation avec le verrou simulé."});
    trials.push(...await exerciseCatalog(work,root,files,plan));
    stage="Nouvelle vérification du déploiement";
    await host(target,commit,deployment,request,plan.node);
    return trials;
  } catch {return stage==="Nouvelle vérification du déploiement"?[incomplete("Production non confirmée après essai. Bilan à refaire.")]:
    [...trials,incomplete(stage+" non confirmée.")];}
  finally {await rm(work,{recursive:true,force:true});}
}
