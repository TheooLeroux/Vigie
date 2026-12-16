import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gt, major, satisfies } from "semver";
import { z } from "zod";
import { coversTestScript, invokesPlaywright } from "../../../scripts/hosted-test-environment";
import { catalogManifest, pinnedInput, readCatalogLock, resolveCatalogLock, type Manager, type Resolution, type Versions } from "./catalog-lock";
import { verifyPins } from "./catalog-partial";
import { ageRefusals, prepareSchemaEngine } from "./catalog-preparation";
import { packageAdvisories, type PackageIdentity } from "./advisories";
import { githubUpdateToken, repositoryAllowed } from "./github";
import { hardening, mount, offlineArguments, trialDirectory, type Trial } from "./isolated-review";
import { runCommand } from "./process";
import { vercelUpdateRequest } from "./providers";
import { prepareFonts } from "./trial-fonts";
import type { CatalogPin, UpdateTarget } from "./types";

type Proposal = {manager:Manager; versions:Versions; lock:Exclude<Resolution,{reason:string}>; pins:CatalogPin[]; node:string;
  browserVerified?:(manifest:string)=>void};
const scope="Essai isolé";
const incomplete=(message:string):Trial=>({scope,status:"incomplete",message});
const pages={
  nextPage:"La page d’accueil servie localement par Next.js répond en HTML avec du contenu structuré.",
  reactPage:"L’application React compilée affiche du contenu dans un DOM simulé hors ligne.",
  staticPage:"La page d’accueil Astro générée contient du texte et du balisage structuré."
};
const labels={generate:"Génération Prisma",tsc:"TypeScript",typecheck:"Types","type-check":"Types",test:"Tests applicatifs",build:"Compilation",
  nextPage:"Accueil Next.js",reactPage:"Rendu React",staticPage:"Accueil Astro"};
const reasons={
  absent:"commande absente", empty:"aucun test détecté", timeout:"délai dépassé", fonts:"polices non confirmées hors ligne",
  network:"accès réseau requis", env:"configuration privée à vérifier", prisma:"génération du client Prisma à vérifier",
  module:"module introuvable", types:"erreur de types", lint:"contrôle ESLint en échec", esm:"format de module incompatible",
  exit:"commande en échec", artifact:"fichier de sortie non confirmé", postcss:"intégration de Tailwind avec PostCSS à vérifier",
  render:"accueil en échec hors ligne", unconfirmed:"rendu non confirmé hors ligne",
  server:"serveur de test local indisponible dans le délai",browser:"lancement du navigateur à vérifier",unverified:"aucun test Playwright réussi confirmé",
  prismaEngine:"téléchargement du moteur Prisma indisponible hors ligne",
  git:"historique Git absent de la copie",command:"commande requise introuvable",
  prerender:"pré-rendu Next.js en échec",memory:"mémoire insuffisante pendant la compilation",
  redirect:"redirection externe de l’accueil non suivie",httpClient:"accueil en erreur HTTP 4xx",
  httpServer:"accueil en erreur HTTP 5xx",html:"page HTML attendue non reconnue",startup:"serveur local sans réponse exploitable",
  scriptError:"exception JavaScript dans le DOM simulé",emptyRoot:"contenu React attendu absent du DOM simulé"
};
const schema=z.object({
  browser:z.object({manifest:z.string().regex(/^[a-f0-9]{64}$/),lock:z.string().regex(/^[a-f0-9]{64}$/)}).optional(),
  node:z.string(),steps:z.array(z.object({
    step:z.enum(["generate","tsc","typecheck","type-check","test","build","nextPage","reactPage","staticPage"]),
    flag:z.enum(Object.keys(reasons) as [keyof typeof reasons,...(keyof typeof reasons)[]]).optional(),
    code:z.string().regex(/^TS\d{4,5}$/).optional(),file:z.string().max(160).optional(),
    line:z.number().int().positive().max(999999).optional(),pkg:z.string().max(214).regex(/^(?:@[\w.-]+\/)?[\w.-]+$/).optional()
  })).min(2).max(5)
});

export function catalogTrialReport(raw:string,node:string,files:string[],versions:Versions):Trial[]{
  const report=schema.parse(JSON.parse(raw));
  const names=new Set(report.steps.map(s=>s.step));
  const page=versions.astro?"staticPage":versions.next?"nextPage":versions["react-scripts"]?"reactPage":undefined;
  const afterBuild=page && report.steps.some(s=>s.step==="build" && !s.flag);
  if(report.node!==node || names.size!==report.steps.length || !names.has("test") || !names.has("build") ||
    [...names].some(n=>Object.hasOwn(pages,n) && (!afterBuild || n!==page)) ||
    afterBuild && report.steps.at(-1)?.step!==page)
    throw Error("Contrôles incomplets");
  return report.steps.map(({step,flag,code,file,line,pkg})=>{
    const location=file && line && files.includes(file) ? " · "+file+" ligne "+line : "";
    const module=pkg && Object.hasOwn(versions,pkg) ? " · "+pkg : "";
    return {scope:labels[step],status:!flag?"passed":["types","lint","exit","esm","module","postcss","render","httpClient","httpServer","scriptError","prerender"].includes(flag)?"blocked":"incomplete",
      message:flag?reasons[flag]+(code?" · "+code:"")+location+module+".":
        Object.hasOwn(pages,step)?pages[step as keyof typeof pages]:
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
  const pnpm="npm install --prefix /tmp/cli --ignore-scripts --no-audit --no-fund pnpm@11.25.0 && "+
    "/tmp/cli/node_modules/.bin/pnpm install --frozen-lockfile --ignore-scripts --strict-peer-dependencies --config.engine-strict=true && "+
    "cp -R /tmp/cli/node_modules /prepared/.vigie-cli";
  return [...hardening,"--user="+(process.getuid?.()??1000)+":"+(process.getgid?.()??1000),
    "-e","npm_config_ignore_scripts=true","-e","npm_config_registry=https://registry.npmjs.org","-w","/prepared",
    ...mount(prepared,"/prepared",false),image,"sh","-ec",manager==="npm"?npm:pnpm];
}

// The online container sees only the synthetic manifest, public lock and scoped pins.
// Application files and scripts are mounted solely for the offline container.
export async function exerciseCatalog(work:string,root:string,files:string[],plan:Proposal,run=runCommand,held?:string[]):Promise<Trial[]>{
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
    let refused:ReturnType<typeof ageRefusals>=[];
    try {
      await run("docker",installArgs(prepared,plan.manager,image),{timeout:300000,failureDiagnostic:(lines,out)=>{
        if(plan.manager==="pnpm")refused=ageRefusals(out+"\n"+lines.join("\n"),plan.versions);
        return undefined;
      }});
    } catch(error) {
      if(!refused.length)throw error;
      held?.push(...refused.map(r=>r.name));
      return [{scope:"Verrou pnpm",status:"blocked",message:"Délai minimal de publication pnpm non atteint. Versions refusées et dates de publication UTC · "+
        refused.map(r=>r.name+"@"+r.version+" ("+r.published+")").join(", ")+"."}];
    }
    stage="Contrôle de l’empreinte après installation";
    if(createHash("sha256").update(await readFile(join(prepared,file))).digest("hex")!==plan.lock.hash ||
       await readFile(join(prepared,"package.json"),"utf8")!==manifest ||
       workspace && await readFile(join(prepared,"pnpm-workspace.yaml"),"utf8")!==workspace)throw Error();
    result.push({scope:"Verrou "+plan.manager,status:"passed",message:"Empreinte SHA-256 confirmée avant et après installation sous Node "+plan.node+". Scripts d’installation désactivés."});
    stage="Exécution hors ligne";
    const fonts=plan.versions.next?await prepareFonts(root,files,work).catch(()=>undefined):undefined;
    const args=offlineArguments(root,prepared,{node:plan.node,member:"",git:false,custom:false,pnpm:plan.manager==="pnpm"});
    args.splice(1,0,...mount(join(process.cwd(),"scripts/catalog-trial.cjs"),"/catalog.cjs"),
      ...mount(join(process.cwd(),"scripts/isolated-behavior.cjs"),"/behavior.cjs"),...(fonts?mount(fonts,"/fonts"):[]));
    let runtime=image,browser=false;
    const scripts=JSON.parse(await readFile(join(root,"package.json"),"utf8")).scripts||{};
    const generate=!!plan.versions.prisma && typeof scripts.build==="string" && /^\s*\(*\s*prisma\s+generate\s*&&/.test(scripts.build);
    const engine=plan.versions.prisma?await prepareSchemaEngine(work,plan.lock.packages).catch(()=>undefined):undefined;
    if(engine)args.splice(1,0,...mount(engine,"/schema-engine"));
    const candidate=browserPlan(plan.lock.npmLock,scripts);
    if(candidate){
      try {
        const node=join(work,"node");
        const container=(await run("docker",["create","--network=none",image,"node","--version"])).trim();
        if(!/^[a-f0-9]{64}$/.test(container))throw Error();
        try {await run("docker",["cp",container+":/usr/local/bin/node",node]);}
        finally {await run("docker",["rm","-f",container]);}
        const tag="mcr.microsoft.com/playwright:v"+candidate.version+"-noble";
        await run("docker",["pull",tag],{timeout:240000});
        const digest=(await run("docker",["image","inspect","--format={{.Id}}",tag])).trim();
        if(!/^sha256:[a-f0-9]{64}$/.test(digest))throw Error();
        args.splice(args.indexOf("--user=node"),1,"--user=1000:1000","--shm-size=1g",...mount(node,"/usr/local/bin/node"));
        runtime=digest;
        browser=true;
      } catch {result.push(incomplete("Image Playwright non confirmée. Seule la commande de test par défaut sera essayée."));}
    }
    args.splice(-4,4,runtime,"node","/catalog.cjs",JSON.stringify({fonts:!!fonts,browser,tests:candidate?.tests,engine:!!engine,generate,pnpm:plan.manager==="pnpm"}));
    const output=await run("docker",args,{timeout:browser?850000:640000});
    result.push(...catalogTrialReport(output,plan.node,files,plan.versions));
    if(browser && candidate){
      const report=schema.parse(JSON.parse(output));
      if (plan.browserVerified && candidate.tests.length && report.browser?.lock===plan.lock.hash &&
        report.steps.some(s=>s.step==="test" && !s.flag) && report.steps.every(s=>!s.flag))
        plan.browserVerified(report.browser.manifest);
      result.push({scope:"Environnement navigateur",status:"passed",message:"Image Playwright "+candidate.version+" et Node "+plan.node+" utilisés sans réseau."});
    }
  } catch { result.push(incomplete(stage+" non confirmé. Aucun résultat de publication.")); }
  return result;
}

export function browserPlan(lock:string|undefined,scripts:Record<string,unknown>){
  if(!lock || !invokesPlaywright(scripts))return;
  const version=JSON.parse(lock).packages?.["node_modules/playwright-core"]?.version;
  if(typeof version!=="string" || !/^\d+\.\d+\.\d+$/.test(version))return;
  const tests=["test","test:integration","test:e2e"].filter(k=>typeof scripts[k]==="string" && !coversTestScript(scripts.test,k));
  return {version,tests};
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

export async function runCatalogTrial(target:UpdateTarget,commit:string,deployment:string,request:string|undefined,plan:Proposal,before?:Versions):Promise<Trial[]>{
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
    const {downloadGitArchive}=await import("./executor");
    const root=join(work,"source"),zip=join(work,"source.zip");
    stage="Lecture de la révision Git";
    await downloadGitArchive(repo,commit,zip,"browser-test");
    stage="Vérification de l’archive";
    const {files,omitted}=await extractCatalog(zip,root);
    if(omitted)trials.push({scope:"Archive",status:"incomplete",message:"Fichiers de configuration exclus de la copie. Confirmer les réglages nécessaires chez l’hébergeur."});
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
    const held:string[]=[];
    const original=await exerciseCatalog(work,root,files,plan,runCommand,held);
    trials.push(...original);
    if(before && (plan.manager==="npm" || held.length) && original.some(t=>t.status==="blocked")){
      const compared=await compareDirect(root,files,plan,before,original,held).catch(()=>[incomplete("Contre-essai non confirmé.")]);
      trials.push(...compared);
    }
    stage="Nouvelle vérification du déploiement";
    await host(target,commit,deployment,request,plan.node);
    return trials;
  } catch(error) {
    if(stage==="Vérification de l’archive" && error instanceof Error && archiveIssues.has(error.message))
      return [...trials,incomplete(error.message+".")];
    return stage==="Nouvelle vérification du déploiement"?[incomplete("Production non confirmée après essai. Bilan à refaire.")]:
    [...trials,incomplete(stage+" non confirmée.")];}
  finally {await rm(work,{recursive:true,force:true});}
}

const archiveIssues=new Set(["Archive trop volumineuse","Liens et fichiers spéciaux non autorisés",
  "Chemin non autorisé dans les sources","Archive chiffrée ou dupliquée","Racine GitHub incohérente"]);
export async function extractCatalog(zip:string,root:string):Promise<{files:string[];omitted:boolean}>{
  return JSON.parse(await runCommand("python3",["-X","utf8",join(process.cwd(),"scripts/update-archive.py"),"extract-catalog",zip,root],{
    failureDiagnostic:lines=>lines.filter(l=>l.startsWith("ValueError: ")).map(l=>l.slice(12)).find(s=>archiveIssues.has(s))
  }));
}

// A diagnostic copy only. Neither its lock nor its results can replace the proposal.
export function comparisonName(before:Versions,versions:Versions,source?:string){
  const upgrades=Object.keys(versions).filter(n=>before[n] && gt(versions[n],before[n]) && !n.startsWith("@types/"));
  const imported=new Set(Array.from(source?.matchAll(/\bfrom\s*["']((?:@[\w.-]+\/)?[\w.-]+)(?:\/[^'"]*)?["']/g)??[],m=>m[1]));
  const candidates=upgrades.filter(n=>source!==undefined?imported.has(n):major(versions[n])>major(before[n]));
  return candidates.length===1?candidates[0]:undefined;
}

async function compareDirect(root:string,files:string[],plan:Proposal,before:Versions,original:Trial[],held:string[]):Promise<Trial[]>{
  const type=original.find(t=>t.status==="blocked" && ["TypeScript","Types"].includes(t.scope));
  const file=type?.message.match(/ · ([\w@./()-]+\.[jt]sx?) ligne \d+/)?.[1];
  if(!held.length && !file && !original.some(t=>t.scope==="Compilation" && t.status==="blocked"))return [];
  const source=file && files.includes(file)?await readFile(join(root,file),"utf8"):undefined;
  const name=comparisonName(before,plan.versions,source);
  const names=held.length?[...new Set(held)]:name?[name]:[];
  if(!names.length || !names.every(n=>before[n] && gt(plan.versions[n],before[n])))return [];
  const versions={...plan.versions,...Object.fromEntries(names.map(n=>[n,before[n]]))};
  const label="Contre-essai avec "+names.map(n=>n+" "+before[n]).join(", ");
  const lock=await resolveCatalogLock(plan.manager,plan.node,versions,undefined,undefined,plan.pins.length?plan.pins:undefined);
  if("reason" in lock || plan.pins.length && !verifyPins(plan.lock,lock,plan.pins.map(p=>({...p,from:p.to}))))
    return [incomplete(label+" écarté. Verrou ou règles indirectes non reproduits.")];
  const key=(p:PackageIdentity)=>p.name+"@"+p.version;
  const scan=await packageAdvisories([...plan.lock.packages,...lock.packages]);
  const byKey=new Map(scan.map(a=>[key(a),a.ids]));
  const signals=(packages:PackageIdentity[])=>new Set(packages.flatMap(p=>byKey.get(key(p))!.map(id=>p.name+" "+id)));
  const initial=signals(plan.lock.packages),next=signals(lock.packages);
  if([...next].some(id=>!initial.has(id)))return [incomplete(label+" écarté. Signalement OSV supplémentaire.")];
  const work=await mkdtemp(join(tmpdir(),"vigie-comparison-"));
  try {
    const checked=await exerciseCatalog(work,root,files,{...plan,versions,lock});
    return [incomplete(label+". Autres versions directes conservées, "+next.size+" signalements OSV sur le nouveau verrou. Diagnostic uniquement."),
      ...checked.map(t=>({...t,scope:"Contre-essai · "+t.scope}))];
  } finally {await rm(work,{recursive:true,force:true});}
}
