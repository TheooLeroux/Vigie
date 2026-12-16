import { stat, chmod, mkdtemp, mkdir, readFile, writeFile, rm, copyFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { valid, gt, satisfies, major } from "semver";
import { chooseTrials, exactLock, intermediate, peerGroups, reuseTrial, screened, trialKey } from "./trial-decision";
import { z } from "zod";
import { publicLock } from "./public-lock";
export { publicLock };
import { githubUpdateToken, repositoryAllowed } from "./github";
import { PeerResolutionError, runCommand } from "./process";
import { readRailwayInstance } from "./providers";
import { checkedRailway, withTrialPostgres, type RailwayRecipe } from "./railway-rehearsal";
import { rehearseImages, type ImageInput } from "./railpack-rehearsal";
import { inspectHost, prepareRailpack, railwayRecipe } from "./trial-host";
import { repairReasons } from "./project-repair";
import { alignedNpm, checkedBuild, exportControls, rehearsalPlan, type Rehearsal } from "./vercel-rehearsal";
import { prepareFonts } from "./trial-fonts";
import { additionalEdits, correctionDiagnostic, explainUnmatched, planCorrection, type CorrectionTrial } from "./source-correction";
import type { UpdateResult, UpdateTarget } from "./types";

export type Trial = NonNullable<NonNullable<UpdateResult["review"]>["trials"]>[number];
type Profile = { railway?:RailwayRecipe; git: boolean; member: string; custom: boolean; node: string; pnpm: boolean; rehearsal?:Rehearsal; requireBuild?:boolean; standalone?:boolean };

// Keep offers separate from a solver decision. These inputs are used only for disposable tests.
export function directOffers(service: string, updates: readonly string[], versions: Record<string,string>) {
  const prefix = service+" · ";
  return updates.flatMap(offer=>{
    if (!offer.startsWith(prefix)) return [];
    const match = /^((?:@[\w.-]+\/)?[a-z0-9][\w.-]*) (\S+) → (\S+) : version stable disponible/.exec(offer.slice(prefix.length));
    if (!match || match[1]==="@types/node" || versions[match[1]]!==match[2] || !valid(match[3])) return [];
    return [match[1]+" · "+match[2]+" → "+match[3]];
  });
}
const steps = z.enum(["restart","test-db","production-deps","migration","http","offline-ci","emit","workspace","tsc","eslint","syntax","git","typecheck","type-check","test","build","build:vercel","vercel-build","setup"]);
const lintIssue = z.object({
  file:z.string().max(160).regex(/^src\/(?:[\w@()-][\w.@()-]*\/){0,14}[\w@()-][\w.@()-]*\.[jt]sx?$/),
  line:z.number().int().min(1).max(999999),
  rule:z.string().max(70).regex(/^[@\w-]+(?:\/[\w-]+)?$/),
  name:z.string().regex(/^[a-zA-Z_$][\w$]{0,63}$/).optional(),
  suggestion:z.object({start:z.number().int().nonnegative(),end:z.number().int().positive(),
    deps:z.array(z.string().max(255)).max(15)}).optional()
});
const checks = z.array(z.object({kind:z.enum(["nextPage","reactPage","schemaCheck","listCheck"]),
  status:z.enum(["passed","failed","unknown"])})).max(4);
const fingerprint=z.string().regex(/^[a-f0-9]{64}$/).optional();
const report = z.object({
  migrations:z.number().int().min(0).max(999999).optional(),http:z.number().int().min(200).max(499).optional(),testFailed:z.literal(true).optional(),
  missingExports:z.array(z.number().int().nonnegative()).max(4).optional(),
  commands:z.array(z.string().regex(/^(?:(?:esbuild|tsx|typescript|tsc|npm|vercel|pnpm|turbo|vite|rollup|tsup|ncc)(?:@\d{1,3}\.\d{1,3}\.\d{1,3})?|other) (?:installed|different|linked|unlocked)$/)).max(4).optional(),
  nested:z.array(z.enum(["ci","install","i","exec","pack"])).max(5).optional(),
  codes:z.array(z.string().regex(/^TS\d{4,5}$/)).max(8).optional(),
  adjusted:z.array(z.enum(["TS5096","TS6059"])).max(2).optional(),manifestHash:fingerprint,lockHash:fingerprint,checks:checks.optional(), fonts:z.number().int().positive().max(64).optional(),
  lint:z.array(lintIssue).max(24).optional(), missingTests: z.literal(true).optional(), matched: z.literal(true).optional(), passed: z.array(steps).max(10), step: steps.optional(), node: z.string().regex(/^\d+\.\d+\.\d+$/),
  reason: z.enum(["ledger","schema","constraint","assertion","port","response","lock","empty","missing","registry","cache","convex","metadata","prisma","fonts","no-tests","lint","network","environment","timeout","module","hosting","typescript","exit"]).optional() });
const reasons = { ledger:"registre des migrations différent après le redémarrage",schema:"table ou colonne absente de la base de test",constraint:"contrainte de données non satisfaite",
  assertion:"résultat de test différent du résultat attendu",port:"port de test déjà occupé",response:"aucune réponse locale conforme après démarrage",lock:"verrou pnpm absent de la sortie de compilation",empty:"aucun fichier JavaScript produit par le compilateur",missing:"script absent du manifeste",registry:"le script interroge le registre npm pendant la compilation hors ligne",
  cache:"le script demande un paquet absent du cache npm hors ligne",
  convex:"déploiement ou configuration Convex requis, aucun accès au service externe",
  metadata:"révision ou contenu de l’archive Git non confirmé",
  prisma:"moteur Prisma absent du conteneur",fonts:"polices indisponibles ou configuration next/font à vérifier", "no-tests":"aucun test détecté",
  lint:"autres diagnostics ESLint à traiter", network:"accès réseau requis en environnement isolé", environment:"configuration privée requise",
  timeout:"délai dépassé", module:"module introuvable", hosting:"paramètres de l’hébergeur requis",
  typescript:"erreur TypeScript", exit:"commande en échec" };
const labels = { restart:"second démarrage et registre des migrations inchangé","test-db":"préparation de la base de tests","production-deps":"installation de production hors ligne",migration:"migration sur PostgreSQL 17 vierge",http:"réponse HTTP locale","offline-ci":"installation npm depuis le cache",emit:"génération JavaScript par TypeScript",workspace:"compilation d’une dépendance du workspace",eslint:"contrôle ESLint des noms inutilisés", tsc:"vérification TypeScript", git:"archive Git locale", syntax:"syntaxe JavaScript", setup:"préparation", test:"tests",
  build:"compilation", "build:vercel":"build:vercel", "vercel-build":"vercel-build", typecheck:"types", "type-check":"types" };

export function trialReport(scope: string, raw: string, expected: string, engine?: unknown, upgrades:string[]=[]): Trial {
  const r = report.parse(JSON.parse(raw));
  if (!satisfies(r.node, expected)) throw new Error("Runtime inattendu");
  const missingExports=r.reason==="typescript" && r.codes?.includes("TS2305")
    ? [...new Set(r.missingExports?.map(i=>upgrades[i]).filter(Boolean))] : [];
  const done = r.passed.map(s => labels[s]).join(", ");
  const prefix = "Node " + r.node + (done ? " · Contrôles réussis · " + done + ". " : ". ") +
    (r.nested?.length ? "Cache hors ligne imposé pour "+r.nested.map(n=>"npm "+n).join(", ")+". " : "") +
    (r.commands ?? []).map(command=>{
      const [tool,tree]=command.split(" ");
      const context=tree==="linked" ? "dépendances reliées au verrou identique" : tree==="installed" ? "dépendances présentes" :
        tree==="different" ? "verrou différent, dépendances non reliées" : "outils du workspace proposés sans verrou local";
      return (tool==="other" ? "Autre outil" : tool)+" · "+context+". ";
    }).join("") +
    (r.testFailed && r.step!=="test" && r.step!=="test-db" ? "La suite de tests a également échoué. " : "") +
    (r.missingTests ? "Aucun test détecté. " : "") +
    (r.adjusted?.includes("TS5096") ? "TS5096 · réécriture des extensions des imports relatifs à la génération. " : "") +
    (r.adjusted?.includes("TS6059") ? "TS6059 · génération depuis la racine du workspace. " : "");
  if (engine !== undefined && (typeof engine!=="string" || !satisfies(r.node,engine)))
    return {scope,status:"blocked",message:prefix+"Moteur Node en dehors de la contrainte du manifeste."};
  if (r.step || r.reason) return { scope, status: r.reason === "typescript" || r.reason === "exit" || ["ledger","schema","assertion","constraint"].includes(r.reason||"") ? "blocked" : "incomplete",
    ...(missingExports.length ? {missingExports} : {}),
    ...(r.testFailed || r.step==="test" && r.reason==="exit" ? {testFailed:true} : {}),
    message: prefix + labels[r.step || "setup"] + " · " + reasons[r.reason || "exit"] +
      (r.reason==="typescript" && r.codes?.length ? " ("+r.codes.join(", ")+")" : "") + "." +
      (missingExports.length ? " Export manquant dans "+missingExports.join(", ")+"." : "") };
  if (r.missingTests) return {scope,status:"incomplete",...(r.http ? {testFailed:true} : {}),message:prefix+"Vérification fonctionnelle à prévoir."};
  const tested = r.passed.some(s => ["test","build","build:vercel","vercel-build","emit"].includes(s));
  return { scope, status: tested ? "passed" : "incomplete", message: prefix + (tested
    ? "Essai hors ligne, sans publication." : "Aucune compilation ou suite de tests exécutable confirmée.") };
}

export function trialKind(t: UpdateTarget) {
  if (t.mode !== "git" || !t.unavailable) return;
  if (t.provider === "railway") {
    if (t.sourceBlock?.startsWith("Railway utilise NIXPACKS")) return "builder";
    if (t.capability?.workload === "scheduled") return "schedule";
    if (t.capability?.workload === "unknown" && !t.url) return "worker";
  }
  if (t.provider !== "vercel" || !t.sourceBlock) return;
  if (t.sharedLock?.manager === "npm" && t.sourceBlock === repairReasons.archive) return "git";
  if (t.root || t.sharedLock) return;
  if (t.sourceBlock === t.unavailable && correctionDiagnostic(t.sourceBlock)) return "correction";
  if (t.sourceBlock.includes("script build:vercel")) return "custom";
  if (t.sourceBlock.includes("reçu de validation de Vigie") || t.sourceBlock.includes("construit le candidat avec Node")) return "runtime";
}
export const hardening = ["run","--rm","--init","--read-only","--cap-drop=ALL","--security-opt=no-new-privileges",
  "--pids-limit=384","--cpus=2","--memory=5g","--tmpfs","/tmp:rw,exec,size=4g","-e","HOME=/tmp"];
export const mount = (source: string, target: string, readonly = true) => ["--mount",
  "type=bind,source=" + source + ",target=" + target + (readonly ? ",readonly" : "")];

export async function trialDirectory(work:string) {
  const dir=await mkdtemp(join(work,"prepared-"));
  // The parent stays private. Docker only mounts this child read-only for the Node user.
  await chmod(dir,0o755);
  return dir;
}
export function offlineArguments(source: string, prepared: string, profile: Profile) {
  if (!/^(?:20|22|24|26)(?:\.\d+\.\d+)?$/.test(profile.node) ||
      profile.member && !/^[\w-]+(?:\/[\w-]+)*$/.test(profile.member)) throw new Error("Profil non qualifié");
  return [...hardening, "--network=none", "--user=node", ...mount(source,"/source"), ...mount(prepared,"/prepared"),
    ...mount(join(process.cwd(),"scripts/isolated-review.cjs"),"/review.cjs"),
    ...(profile.railway ? mount(join(process.cwd(),"scripts/railway-rehearsal.cjs"),"/railway.cjs") : []),
    "node:" + profile.node + "-bookworm","node","/review.cjs",JSON.stringify(profile)];
}

export function trialChanges(pkg: { dependencies?: Record<string,string>; devDependencies?: Record<string,string> },
  changes: string[], conservative: boolean) {
  const chosen: string[] = [];
  for (const change of changes) {
    const m = /^((?:@[\w.-]+\/)?[a-z0-9][\w.-]*) · (\S+) → (\S+)$/.exec(change);
    if (!m || !valid(m[2]) || !valid(m[3]) || !gt(m[3], m[2])) continue;
    const [, name, before, after] = m;
    const entries = [pkg.dependencies,pkg.devDependencies].filter(s => s && Object.hasOwn(s,name));
    if (entries.length !== 1 || !entries[0] || !satisfies(before, entries[0][name])) continue;
    if (conservative && (major(before) !== major(after) || !satisfies(after,entries[0][name]))) continue;
    entries[0][name] = after;
    chosen.push(change);
  }
  return chosen;
}

// No source files, repository configuration, tokens or executable hooks enter the online container.
async function install(prepared: string, profile: Profile, update: boolean, workspace: boolean, image:string, cache?:string) {
  const npm = "npm ci --ignore-scripts --no-audit --no-fund --include=dev";
  const refresh = "npm install --package-lock-only --ignore-scripts --no-audit --no-fund --strict-peer-deps";
  const command = profile.railway && cache ?
    "npm install --prefix /rail-tools/bin --ignore-scripts --no-audit --no-fund pnpm@10 && "+
    "/rail-tools/bin/node_modules/.bin/pnpm install --store-dir=/rail-tools/store --ignore-scripts --config.manage-package-manager-versions=false "+
    (update ? "--no-frozen-lockfile --strict-peer-dependencies" : "--frozen-lockfile")
    : profile.pnpm
    ? "npx --yes --ignore-scripts --package=pnpm@10 -- pnpm install --ignore-scripts --config.manage-package-manager-versions=false " +
      (update ? "--no-frozen-lockfile --strict-peer-dependencies" : "--frozen-lockfile")
    : (workspace ? "npm update --workspace=" + profile.member + " --package-lock-only --ignore-scripts --no-audit --no-fund && " :
       update ? refresh + " && " : "") + npm;
  await runCommand("docker", [...hardening,"--user="+process.getuid!()+":"+process.getgid!(),"-w","/prepared",
    ...mount(prepared,"/prepared",false),...(cache && profile.railway ? mount(cache,"/rail-tools",false) : cache ? [...mount(cache,"/npm-cache",false),"-e","npm_config_cache=/npm-cache"]:[]),
    ...(profile.rehearsal?.mode==="aligned" ? ["-e","npm_config_engine_strict=true"]:[]),image,"sh","-ec",command], {timeout: 240_000,peerResolution:true,
      errorPatterns:[{pattern:/ERR_PNPM_PEER_DEP_ISSUES|ERESOLVE/,message:"peer"},
        {pattern:/ERR_PNPM_UNSUPPORTED_ENGINE|EBADENGINE/,message:"engine"}]});
}

// npm can also update unselected direct dependencies while resolving peers.
export function unchangedOffers(original:string, resolved:string, offers:string[], chosen:string[]) {
  const before=JSON.parse(original).packages, after=JSON.parse(resolved).packages;
  return offers.every(change=>{
    const key="node_modules/"+change.split(" · ")[0];
    return chosen.includes(change) || !before?.[key]?.version || before[key].version===after?.[key]?.version;
  });
}

// An archive may call npx with a CLI absent from its lock. Keep the tool
// separate from both npm trees. No value from build output enters the command.
const cli="vercel@59.25.4";
const integrity="sha512-h3VxQx+sEKHmxS3k737wGiDk5dyNnHjz0+d+hOsJs0TQFvZg6qP8+Wgc3DK82K9EDDpfFHqdo0nsWyfU1KxeZA==";
export function needsArchiveCli(raw:string) {
  const r=report.parse(JSON.parse(raw));
  return r.step==="vercel-build" && r.reason==="cache" && r.nested?.includes("exec") &&
    !!r.commands?.some(command=>command.split(" ")[0]===cli);
}

export async function prepareArchiveCli(work:string,image:string,user:string) {
  const dir=await trialDirectory(work);
  await runCommand("docker",[...hardening,"--user="+user,...mount(dir,"/cli",false),"-w","/cli",image,
    "npm","install","--prefix","/cli","--registry=https://registry.npmjs.org","--ignore-scripts","--no-audit","--no-fund","--save-exact",cli],
    {timeout:240000});
  const lock=await readFile(join(dir,"package-lock.json"),"utf8");
  const tool=JSON.parse(lock).packages?.["node_modules/vercel"];
  const installed=JSON.parse(await readFile(join(dir,"node_modules/vercel/package.json"),"utf8"));
  if (!publicLock(lock) || tool?.integrity!==integrity || "vercel@"+tool.version!==cli ||
      installed.name!=="vercel" || installed.version!==tool.version || !["./dist/vc.js","dist/vc.js"].includes(installed.bin?.vc))
    throw new Error("CLI Vercel non confirmée.");
  return {dir,lock};
}

export function railwayActivity(raw: unknown, deployment: string, scheduled: boolean, now = Date.now()): Trial {
  const scope = scheduled ? "Planification Railway" : "Processus Railway";
  const instance = z.object({activeDeployments:z.array(z.object({id:z.string(),status:z.string(),
    instances:z.array(z.object({status:z.string()}))})),cronSchedule:z.string().nullable(),nextCronRunAt:z.string().nullable()}).safeParse(raw);
  const service = instance.data, active = service?.activeDeployments[0];
  if (!service || !active || service.activeDeployments.length!==1 || active.id!==deployment || active.status!=="SUCCESS" ||
      scheduled!==!!service.cronSchedule || !active.instances.length)
    return {scope,status:"incomplete",message:"État du déploiement à reconfirmer."};
  if (!scheduled) return active.instances.every(i=>i.status==="RUNNING")
    ? {scope,status:"passed",message:"Toutes les instances du déploiement attendu sont en cours d’exécution."}
    : {scope,status:"blocked",message:"Une instance du service permanent ne fonctionne pas."};
  const next=Date.parse(service.nextCronRunAt||"");
  if (!(next>now) || !active.instances.every(i=>["EXITED","RUNNING"].includes(i.status)))
    return {scope,status:"incomplete",message:"Prochaine exécution ou état de la tâche à vérifier."};
  return {scope,status:"passed",message:"Prochaine exécution confirmée le "+new Date(next).toLocaleString("fr-FR",{timeZone:"Europe/Paris"})+
    " (Paris). "+(active.instances.some(i=>i.status==="RUNNING")?"Traitement en cours.":"Tâche au repos.")+" Le résultat métier reste à vérifier."};
}

// Compare the source before and after the edit against the same immutable dependencies.
// Neither outcome participates in chooseTrials or authorizes a publication.
export async function compareCorrection(correction: CorrectionTrial, node: string, engine: unknown,
  execute: (corrected: boolean) => Promise<string>): Promise<Trial[]> {
  const change = correction.description;
  const before = report.parse(JSON.parse(await execute(false)));
  const prior = trialReport("Avant correction",JSON.stringify(before),node,engine);
  if (!before.matched || !before.step || !["tsc","eslint","typecheck","type-check","build"].includes(before.step)) {
    change.status = "unconfirmed";
    return [prior, {scope:"Correction",status:"incomplete",message:"L’erreur ciblée n’a pas été reproduite. Aucun changement testé."}];
  }
  const reproduced: Trial = {scope:"Avant correction",status:"blocked",message:"Erreur reproduite sur le fichier et la ligne signalés."};
  const after = report.parse(JSON.parse(await execute(true)));
  if (after.fonts && after.passed.includes("build")) change.fonts=after.fonts;
  if (after.checks?.length && after.passed.includes("build")) change.checks=after.checks;
  if (after.lint?.length && after.reason==="lint") change.remaining=after.lint.map(({file,line,rule})=>({file,line,rule}));
  const result = trialReport("Après correction",JSON.stringify(after),node,engine);
  const focused = before.step === "tsc" || before.step === "eslint";
  const comparable = after.node === before.node && !after.matched && (!focused || after.passed.includes(before.step));
  if (result.status === "passed" && (!after.passed.includes("build") || !comparable)) {
    return [reproduced,{scope:result.scope,status:"incomplete",message:"Compilation comparable non confirmée."}];
  }
  const builtWithoutTests = comparable && after.missingTests && !after.step && !after.reason &&
    after.passed.includes("build") && !after.passed.includes("test") && result.status === "incomplete";
  change.status = builtWithoutTests ? "compiled-untested" : result.status === "passed" ? "compiled" :
    comparable && focused ? (before.step === "tsc" ? "typechecked" : "linted") : result.status;
  return [reproduced,result];
}

export async function runCorrectionTrial(correction: CorrectionTrial, work: string, args: string[], profile: Profile, engine?: unknown,
  archive?: {root:string; files:string[]}) {
  const {file,line,rule,symbol} = correction.description;
  const probe = {file,line,rule,symbol,callLine:correction.callLine};
  const patch = join(work,"correction.tsx");
  await writeFile(patch,correction.content,{flag:"wx",mode:0o644});
  const fonts = archive && rule==="zod4"
    ? await prepareFonts(archive.root,archive.files,work).catch(()=>undefined) : undefined;
  let memo: {file:string;symbol:string}|undefined;
  const run = async (corrected:boolean, additional?:string) => {
    const command = [...args];
    const check = corrected && !!archive;
    command[command.length-1] = JSON.stringify({...profile,probe,corrected,additional:!!additional,fontCache:!!fonts,check,memo});
    if (check) command.splice(1,0,...mount(join(process.cwd(),"scripts/isolated-behavior.cjs"),"/behavior.cjs"));
    if (check && rule==="zod4") command.splice(1,0,...mount(join(process.cwd(),"node_modules/@babel/parser/lib/index.js"),"/parser.cjs"));
    if (fonts) command.splice(1,0,...mount(fonts,"/fonts"));
    if (corrected) command.splice(1,0,...mount(patch,"/correction.tsx"));
    if (additional) command.splice(1,0,...mount(additional,"/additional"));
    const data = report.parse(JSON.parse(await runCommand("docker",command,{timeout:660_000})));
    if (data.lint) data.lint=data.lint.filter(item=>archive?.files.includes(item.file));
    return data;
  };
  return compareCorrection(correction,profile.node,engine, async corrected => {
    const result = await run(corrected);
    if (!archive || !corrected || rule!=="unused-import" || !result.passed.includes("eslint") ||
        result.step!=="build" || result.reason!=="lint" || !result.lint?.length) return JSON.stringify(result);
    let previous=result;
    let sources=new Map<string,string>();
    // Moving a helper inside an effect may reveal new captured dependencies.
    // Require another exact lint suggestion from the edited copy, at most once.
    for (let pass=0; pass<2; pass++) {
      const issues=(previous.lint ?? []).filter(i=>!pass || i.suggestion && sources.has(i.file));
      const next = await additionalEdits(archive.root,archive.files,correction,issues,sources);
      if (!next.edits.length) break;
      const extra = join(work,"additional-"+pass);
      for (const [file,content] of next.sources) {
        await mkdir(join(extra,file,".."),{recursive:true});
        await writeFile(join(extra,file),content,{flag:"wx",mode:0o644});
      }
      const list=next.edits.find(item=>item.mode==="useMemo");
      if (list) memo={file:list.file,symbol:list.symbol};
      const retried = await run(true,extra);
      if (retried.node!==result.node || !retried.passed.includes("eslint")) break;
      previous=retried;
      sources=next.sources;
      correction.description.additional=[...correction.description.additional ?? [],...next.edits];
      if (!next.edits.some(item=>item.mode) || retried.reason!=="lint") break;
    }
    return JSON.stringify(previous);
  });
}

// Run a fresh simulation before handing the compiled files to Railpack.
// No archive is read from or written to the trial cache, database or logs.
export async function compileForRailpack(source:string,work:string,input:ImageInput) {
  const prepared=await trialDirectory(work),cache=await trialDirectory(work);
  try {
    const profile={node:"24.24.0",member:"",git:false,custom:false,pnpm:true,
      railway:"adonis" as const,requireBuild:true,packAdonis:true};
    const image="node:"+profile.node+"-bookworm";
    await writeFile(join(prepared,"package.json"),input.manifest);
    await writeFile(join(prepared,"pnpm-lock.yaml"),input.lock);
    await install(prepared,profile,false,false,image,cache);
    const args=offlineArguments(source,prepared,profile);
    args.splice(1,0,...mount(cache,"/rail-tools"));
    const {compiled,...record}=JSON.parse(await withTrialPostgres(args));
    const raw=JSON.stringify(report.parse(record));
    const trial=checkedBuild(trialReport("Compilation",raw,profile.node),raw,"build",input.manifest,input.lock,false);
    if(checkedRailway(trial,raw,"adonis").status!=="passed") throw Error();
    const data=z.object({archive:z.string().min(1).max(6700000).base64(),server:z.string().regex(/^[0-9a-f]{64}$/)}).parse(compiled);
    return {archive:Buffer.from(data.archive,"base64"),server:data.server};
  } finally {
    await rm(cache,{recursive:true,force:true});
    await rm(prepared,{recursive:true,force:true});
  }
}

export async function isolatedReviews(target: UpdateTarget, commit: string, deployment: string, branch: string | undefined, changes: string[], review?: UpdateResult["review"]) {
  const kind = trialKind(target), trials: Trial[] = [];
  if (!kind) return trials;
  const repo = target.repository;
  const unavailable = (message: string): Trial => ({scope:"Essai isolé",status:"incomplete",message});
  let deployedManifest:unknown;
  if (target.provider==="railway") {
    try {
      const instance=(await readRailwayInstance(target)).serviceInstance;
      const activity=railwayActivity(instance,deployment,kind==="schedule");
      trials.push(activity);
      if (activity.status==="passed" && instance.builder==="RAILPACK") deployedManifest=instance.activeDeployments[0].meta?.serviceManifest;
    }
    catch { trials.push(unavailable("État des processus Railway à confirmer.")); }
  }
  if (!repo || !/^[\w.-]+\/[\w.-]+$/.test(repo) || !/^[a-f0-9]{40}$/.test(commit) ||
      !(repositoryAllowed(repo) || process.env.VIGIE_DEPENDENCY_READ_REPOSITORIES?.split(/[,\s]+/).includes(repo)) ||
      !githubUpdateToken(repo) || target.root && !/^[\w-]+(?:\/[\w-]+)*$/.test(target.root))
    return [...trials,unavailable("Lecture de la révision déployée non autorisée ou non confirmée.")];
  const work = await mkdtemp(join(tmpdir(),"vigie-review-"));
  let stage = "Téléchargement de la révision";
  try {
    const {downloadGitArchive,extractArchive} = await import("./executor");
    const dir = join(work,"src"), zip = join(work,"source.zip");
    await downloadGitArchive(repo, commit, zip, "browser-test");
    stage = "Vérification de l’archive";
    const files = await extractArchive(zip,dir,"browser-test");
    const git = kind === "git", custom = kind === "custom";
    const root = join(dir,target.root), source = git ? dir : root;
    const member = git ? target.root : "";
    const manifest = await readFile(join(root,"package.json"),"utf8").catch(()=>undefined);
    const dockerfile = await readFile(join(root,"Dockerfile"),"utf8").catch(()=>"");
    const base = /^FROM\s+(?:docker\.io\/library\/)?node:(20|22|24|26)\b/im.exec(dockerfile)?.[1];
    const active = /^(20|22|24|26)\.x$/.exec(branch || "")?.[1] || base;
    const engine = manifest && JSON.parse(manifest).engines?.node;
    const exact = typeof engine==="string" && /^(20|22|24|26)\.\d{1,3}\.\d{1,3}$/.test(engine) && valid(engine) ? engine : undefined;
    const node = exact || active || (target.provider === "railway" ? "24" : "");
    if (exact) trials.push({scope:"Version de Node",status:"incomplete",message:"Le manifeste impose Node "+exact+
      (active ? ". Branche observée ou déclarée dans la construction · "+active+".x." : ".")+
      " L’essai local vise cette version précise. L’hébergeur doit encore la confirmer."});
    const pnpm = files.includes([target.root,"pnpm-lock.yaml"].filter(Boolean).join("/"));
    let railway:RailwayRecipe|undefined;
    const imageInputs:ImageInput[]=[];
    const imagesRequested=process.env.GITHUB_EVENT_NAME==="workflow_dispatch" && process.env.VIGIE_ISOLATED_REVIEWS==="1";
    const finalImages=async()=>{
      if(!railway || !imagesRequested || !imageInputs[0]) return trials;
      const selected=review?.decision?.selected;
      const inputs=imageInputs.slice(0,1);
      if(selected?.length) {
        const input=imageInputs[1];
        if(input && JSON.stringify(input.changes)===JSON.stringify(selected)) inputs.push(input);
        else trials.push(unavailable("Verrou du lot à confirmer avant construction Railpack."));
      }
      trials.push(...await rehearseImages(work,source,deployedManifest,railway,inputs,compileForRailpack));
      return trials;
    };
    let modes:Rehearsal[]=[];
    if (!node || git && (!member || target.sharedLock?.commit !== commit || target.sharedLock.member !== member))
      return [unavailable("Version de Node ou périmètre du workspace non confirmé.")];
    if (kind === "schedule") trials.push(unavailable("Tâche planifiée. Aucune exécution de la sauvegarde ni accès à la destination réelle."));
    if (target.provider==="vercel") {
      const config = await readFile(join(root,"vercel.json"),"utf8").catch(()=>"{}");
      const settings = JSON.parse(config);
      const host=await inspectHost(target,deployment,commit,settings,node,engine || undefined)
        .catch(()=>unavailable("Paramètres du déploiement Vercel non confirmés."));
      trials.push(host);
      if (manifest && (git || custom || kind==="runtime") && !pnpm) {
        const plan=rehearsalPlan(kind,target.sourceBlock || "",settings,active,exact,commit,target.branch,host);
        modes=plan.modes;
        trials.push(...plan.notes);
      }
    }
    const lock = pnpm ? "pnpm-lock.yaml" : "package-lock.json";
    const artifacts = manifest ? await readFile(join(source,lock),"utf8").catch(()=>undefined) : undefined;
    if (manifest && !artifacts) return [...trials,unavailable("Le fichier "+lock+" est absent de la racine testée.")];
    if (artifacts && !publicLock(artifacts)) return [...trials,unavailable("Le fichier "+lock+" contient un format ou une source de paquets à qualifier.")];
    if (kind==="builder") {
      if (manifest && artifacts && pnpm && deployedManifest) {
        const plans=await prepareRailpack(work,deployedManifest,manifest,artifacts,false,source);
        trials.push(...plans);
        railway=railwayRecipe(deployedManifest,plans);
      }
      else trials.push(unavailable("Le déploiement Nixpacks ou les entrées Railpack restent à confirmer."));
    }
    const requireBuild=!!manifest && (git || custom || kind==="runtime" || !!railway);
    const profile = { git, custom, node, member, pnpm, requireBuild, railway };
    const manifests = git ? files.filter(f=>f==="package.json" || /^[\w-]+(?:\/[\w-]+)+\/package\.json$/.test(f)) : ["package.json"];
    if (manifests.length > 80 || git && !manifests.includes(member+"/package.json")) return [unavailable("Périmètre du workspace non vérifié.")];
    stage = "Confirmation du conteneur Node";
    const images=new Map<string,string>();
    async function imageFor(p:Profile) {
      const tag="node:"+p.node+"-bookworm";
      offlineArguments(source,work,p);
      if (!images.has(tag)) {
        await runCommand("docker",["pull",tag],{timeout:120000});
        const image=(await runCommand("docker",["image","inspect","--format={{.Id}}",tag])).trim();
        if (!/^sha256:[a-f0-9]{64}$/.test(image)) throw new Error("Image non confirmée");
        images.set(tag,image);
      }
      return {tag,image:images.get(tag)!};
    }
    await imageFor(profile);
    const worker=await readFile(join(process.cwd(),"scripts/isolated-review.cjs"),"utf8")+
      (railway ? await readFile(join(process.cwd(),"scripts/railway-rehearsal.cjs"),"utf8") : "");
    let tools:ReturnType<typeof prepareArchiveCli>|undefined;
    let runtime = node;
    const attempt = async (chosen:string[], correction?: CorrectionTrial, rehearsal?:Rehearsal, updateWorkspace=false, standalone=false):Promise<Trial> => {
      const prepared = await trialDirectory(work);
      const cache = railway || git && rehearsal ? await trialDirectory(work) : undefined;
      try {
        const aligned=rehearsal?.mode==="aligned" && manifest && artifacts && exact && active
          ? alignedNpm(manifest,artifacts,exact,active) : undefined;
        if (rehearsal?.mode==="aligned" && !aligned) return unavailable("Alignement du moteur incompatible avec le verrou de la copie.");
        const upgrades=standalone && custom ? chosen.map(change=>change.split(" · ")[0]) : undefined;
        const attemptProfile={...profile,rehearsal,standalone,upgrades,node:aligned ? active! : node};
        const {tag,image}=await imageFor(attemptProfile);
        const args = offlineArguments(source,prepared,attemptProfile).map(a=>a===tag ? image : a);
        if (cache) args.splice(1,0,...mount(cache,railway?"/rail-tools":"/npm-cache"));
        const pkg = manifest && JSON.parse(aligned?.manifest ?? manifest);
        if (chosen.length && trialChanges(pkg,chosen,false).length!==chosen.length) return unavailable("Contraintes du manifeste non confirmées.");
        const scope = standalone ? "Application seule"+(chosen.length?" · "+chosen.length+" changement(s)":"") :
          rehearsal ? ({aligned:"Copie Node "+active+".x",receipt:"Simulation du contrôle npm",
          preview:"build:vercel · prévisualisation",production:"build:vercel · production simulée",
          workspace:updateWorkspace?"Archive Git · verrou recalculé":"Archive Git · verrou déployé"})[rehearsal.mode]+
          (chosen.length?" · "+chosen.length+" changement(s)":"") :
          chosen.length ? "Candidat · "+chosen.length+" changement(s)" : "Sources déployées";
        if (manifest) {
          stage = "Préparation des dépendances";
          for (const name of manifests) {
            const value = name === "package.json" && !git ? pkg : JSON.parse(await readFile(join(source,name),"utf8"));
            for (const field of ["dependencies","devDependencies","optionalDependencies","peerDependencies"]) {
              if (Object.values(value[field] || {}).some(v=>typeof v!=="string" || /[:/\\]/.test(v) && !/^(?:workspace:[*^~]|npm:(?:@[\w.-]+\/)?[\w.-]+@[\w.*^~+-]+)$/.test(v)))
                return unavailable("Dépendance externe au registre npm à qualifier.");
            }
            if (value.workspaces && (!Array.isArray(value.workspaces) ||
                value.workspaces.some((w:unknown)=>typeof w!=="string" || !/^[\w-]+(?:\/[\w-]+)*\/(?:\*|[\w-]+)$/.test(w))))
              return unavailable("Racines du workspace à vérifier.");
            await mkdir(join(prepared,name,".."),{recursive:true});
            if ((chosen.length || aligned) && name === "package.json") await writeFile(join(prepared,name),JSON.stringify(value));
            else await copyFile(join(source,name),join(prepared,name));
          }
          if (aligned) await writeFile(join(prepared,lock),aligned.lock);
          else await copyFile(join(source,lock),join(prepared,lock));
          try { await install(prepared,attemptProfile,!!chosen.length,updateWorkspace,image,cache); }
          catch (error) {
            if (error instanceof PeerResolutionError) return {scope,status:"blocked",message:error.message.slice(0,320)};
            if (error instanceof Error && ["peer","engine"].includes(error.message))
              return {scope,status:"blocked",message:error.message==="peer"?"Conflit de dépendances homologues lors de la résolution stricte.":"Version du moteur incompatible."};
            return {scope,status:"incomplete",message:"Installation isolée du verrou non confirmée. Scripts d’installation désactivés."};
          }
        }
        const resolved=manifest ? await readFile(join(prepared,lock),"utf8") : "";
        if ((chosen.length || updateWorkspace) && (!publicLock(resolved) || !exactLock(resolved,chosen)))
          return unavailable("Versions réellement résolues différentes ou registre non confirmé.");
        if (standalone && custom && chosen.length && review && artifacts && !pnpm &&
            !unchangedOffers(artifacts,resolved,review.offers,chosen))
          return unavailable("Une version censée rester inchangée a été modifiée par npm.");
        stage = "Exécution sans réseau";
        if (correction) {
          const comparison = await runCorrectionTrial(correction,work,args,profile,engine || undefined,{root,files});
          trials.push(...comparison.slice(0,-1));
          return comparison.at(-1)!;
        }
        const preparedManifest=requireBuild ? await readFile(join(prepared,member,"package.json"),"utf8") : "";
        const key=trialKey([target.id,repo,target.root,commit,deployment,branch,attemptProfile,updateWorkspace,image,worker,artifacts,resolved,pkg,chosen]);
        const independentEmit=git && !JSON.parse(preparedManifest).scripts?.build;
        let missingCli=false;
        const runBuild=(key:string,args:string[],scope:string,ordinary:boolean)=>reuseTrial(key,async()=>{
          const output=railway==="adonis" ? await withTrialPostgres(args) : await runCommand("docker",args,{timeout:660_000});
          stage="Lecture du rapport isolé";
          return JSON.stringify(report.parse(JSON.parse(output)));
        },
          raw=>{
            if (git && !ordinary) missingCli=!!needsArchiveCli(raw);
            const result=trialReport(scope,raw,attemptProfile.node,aligned?.node || engine || undefined,upgrades);
            if (!rehearsal) runtime=JSON.parse(raw).node;
            if (railway) return checkedRailway(checkedBuild(result,raw,"build",preparedManifest,resolved,false),raw,railway);
            return requireBuild ? checkedBuild(result,raw,ordinary?(independentEmit?"emit":"build"):git?"vercel-build":custom?"build:vercel":"build",
              preparedManifest,resolved,git) : result;
          });
        let outcome=await runBuild(key,args,scope,standalone);
        if (git && rehearsal) {
          if (missingCli && outcome.status==="incomplete") {
            try {
              tools??=prepareArchiveCli(work,image,process.getuid!()+":"+process.getgid!());
              const {dir,lock}=await tools;
              const retry=[...args];
              retry.splice(1,0,...mount(dir,"/cli"));
              outcome=await runBuild(trialKey([key,cli,lock]),retry,scope+" · "+cli,false);
            } catch {
              outcome={...outcome,message:outcome.message+" Nouvel essai avec la CLI vérifiée non confirmé."};
            }
          }
          // Reuse the identical, read-only dependency set in a clean container.
          const second=[...args];
          second[second.length-1]=JSON.stringify({...attemptProfile,standalone:true});
          const label=updateWorkspace?"Export sans .git · verrou recalculé":"Export sans .git · verrou déployé";
          const other=await runBuild(trialKey([key,"export"]),second,label,true)
            .catch(()=>({...unavailable("Compilation indépendante non confirmée."),scope:label}));
          trials.push({...other,simulation:independentEmit?"emit":"export"});
        }
        if (railway) {
          // chooseTrials only grows the selected set on a passing attempt.
          if(imagesRequested && outcome.status==="passed")
            imageInputs[chosen.length?1:0]={manifest:preparedManifest,lock:resolved,changes:[...chosen]};
          return {...outcome,railway};
        }
        return rehearsal ? {...outcome,simulation:standalone?"application":rehearsal.mode,
          ...(standalone && chosen.length && outcome.status==="passed" ? {testedChanges:chosen} : {})} : outcome;
      } catch {
        return unavailable(stage+" non confirmée.");
      } finally {
        if (cache) await rm(cache,{recursive:true,force:true});
        await rm(prepared,{recursive:true,force:true});
      }
    };
    if (kind === "correction") {
      const diagnostic = correctionDiagnostic(target.sourceBlock!);
      if (!review || !diagnostic || !manifest || !artifacts || pnpm || !JSON.parse(manifest).scripts?.build)
        return [...trials,unavailable("Correction à vérifier manuellement. Un verrou npm et une commande de compilation sont requis.")];
      stage = "Préparation de la correction";
      const correction = await planCorrection(diagnostic,commit,root,files,artifacts,manifest,node);
      if (!correction) {
        const path = join(root,diagnostic.file);
        const reason = !files.includes(diagnostic.file) ? "Fichier absent de la révision déployée." :
          (await stat(path)).size > 256000 ? "Fichier trop volumineux pour une correction automatique." :
          explainUnmatched(diagnostic,await readFile(path,"utf8"));
        return [...trials,unavailable(reason)];
      }
      review.correction = correction.description;
      trials.push(await attempt(correction.changes,correction));
      return trials;
    }
    // Simulations stay separate from the selection of version changes.
    if (git && modes.length) {
      for (const update of [false,true]) trials.push(await attempt([],undefined,modes[0],update));
      return trials;
    }
    const baseline=await attempt([]);
    trials.push(baseline);
    for (const mode of modes) trials.push(await attempt([],undefined,mode));
    if (custom && manifest && review && modes.length && baseline.status!=="passed") {
      const scripts=JSON.parse(manifest).scripts;
      const production=modes.find(m=>m.mode==="production");
      if (production && scripts?.build && scripts.build!==scripts["build:vercel"]) {
        const ordinary=await attempt([],undefined,production,false,true);
        trials.push(ordinary);
        if (ordinary.status==="passed" && changes.length && review.offers.length) {
          stage="Contrôle des versions de l’application seule";
          const all=await screened(trialChanges(JSON.parse(manifest),review.offers,false))
            .catch(()=>{trials.push(unavailable("Versions de l’application seule non confirmées."));return [];});
          if (all.length) {
            const candidate=await attempt(all,undefined,production,false,true);
            trials.push(candidate);
            if (candidate.status!=="passed") {
              const withoutCompiler=all.filter(change=>!change.startsWith("typescript · "));
              const smaller=trialChanges(JSON.parse(manifest),all,true);
              const conservative=smaller.length && smaller.length<all.length ? await attempt(smaller,undefined,production,false,true) : undefined;
              if (conservative) trials.push(conservative);
              if (withoutCompiler.length && withoutCompiler.length<all.length &&
                  JSON.stringify(withoutCompiler)!==JSON.stringify(smaller)) {
                const control=await attempt(withoutCompiler,undefined,production,false,true);
                trials.push({...control,scope:control.scope+" · TypeScript conservé"});
              }
              trials.push(...await exportControls(all,candidate,group=>attempt(group,undefined,production,false,true),conservative?.testedChanges));
            }
          }
        }
      }
    }
    // A red suite on the deployed version cannot select upgrades. Replay
    // a conservative subset only to separate startup from the suite result.
    if (railway==="adonis" && baseline.testFailed && manifest && changes.length && review) {
      const safe=await screened(trialChanges(JSON.parse(manifest),changes,true)).catch(()=>[]);
      if (safe.length) {
        const comparison=await attempt(safe);
        trials.push({...comparison,scope:"Comparaison sur copie · "+safe.length+" changement(s) · sélection suspendue"});
      }
    }
    if (!manifest || git || !changes.length || !review || baseline.status!=="passed") return await finalImages();
    const pkg=JSON.parse(manifest);
    stage="Contrôle des alertes des versions proposées";
    const allowed=await screened(trialChanges(JSON.parse(manifest),changes,false));
    review.decision=await chooseTrials(changes,allowed,trialChanges(JSON.parse(manifest),allowed,true),async group=>{
      const outcome=await attempt(group);
      trials.push(outcome);
      return outcome;
    },(change,selected)=>{
      const name=change.split(" · ")[0];
      return intermediate(change,pkg.dependencies?.[name] ?? pkg.devDependencies?.[name],runtime,selected);
    // Adonis often reaches the group limit before any individual peer
    // comparison. Allow those attempts within the same ten-minute window.
    },railway==="adonis" ? 42 : 14,Date.now()+600000,peerGroups);
    if (review.decision.selected.length) {
      for (const mode of modes) {
        if (mode.mode==="receipt" || mode.mode==="aligned")
          trials.push(await attempt(review.decision.selected,undefined,mode));
      }
    }
    return await finalImages();
  } catch {
    return [...trials,unavailable(stage+" non confirmée. Aucun changement appliqué.")];
  } finally { await rm(work,{recursive:true,force:true}); }
}
