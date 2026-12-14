import { mkdtemp, mkdir, readFile, writeFile, rm, copyFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { valid, gt, satisfies, major } from "semver";
import { z } from "zod";
import { githubUpdateToken, repositoryAllowed } from "./github";
import { runCommand } from "./process";
import { repairReasons } from "./project-repair";
import type { UpdateResult, UpdateTarget } from "./types";

export type Trial = NonNullable<NonNullable<UpdateResult["review"]>["trials"]>[number];
type Profile = { git: boolean; member: string; custom: boolean; node: string; pnpm: boolean };
const steps = z.enum(["syntax","git","typecheck","type-check","test","build","build:vercel","vercel-build","setup"]);
const report = z.object({ passed: z.array(steps).max(10), step: steps.optional(), node: z.string().regex(/^\d+\.\d+\.\d+$/),
  reason: z.enum(["network","environment","timeout","module","hosting","typescript","exit"]).optional() });
const reasons = { network:"accès réseau requis en environnement isolé", environment:"configuration privée requise",
  timeout:"délai dépassé", module:"module introuvable", hosting:"paramètres de l’hébergeur requis",
  typescript:"erreur TypeScript", exit:"commande en échec" };
const labels = { git:"archive Git locale", syntax:"syntaxe JavaScript", setup:"préparation", test:"tests",
  build:"compilation", "build:vercel":"build:vercel", "vercel-build":"vercel-build", typecheck:"types", "type-check":"types" };

export function trialReport(scope: string, raw: string, expected: string): Trial {
  const r = report.parse(JSON.parse(raw));
  if (!satisfies(r.node, expected)) throw new Error("Runtime inattendu");
  const done = r.passed.map(s => labels[s]).join(", ");
  const prefix = "Node " + r.node + (done ? " · " + done + " validés. " : ". ");
  if (r.step || r.reason) return { scope, status: r.reason === "typescript" || r.reason === "exit" ? "blocked" : "incomplete",
    message: prefix + labels[r.step || "setup"] + " · " + reasons[r.reason || "exit"] + "." };
  const tested = r.passed.some(s => ["test","build","build:vercel","vercel-build"].includes(s));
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
  if (t.sourceBlock.includes("script build:vercel")) return "custom";
  if (t.sourceBlock.includes("reçu de validation de Vigie") || t.sourceBlock.includes("construit le candidat avec Node")) return "runtime";
}
const hardening = ["run","--rm","--init","--read-only","--cap-drop=ALL","--security-opt=no-new-privileges",
  "--pids-limit=384","--cpus=2","--memory=5g","--tmpfs","/tmp:rw,exec,size=4g","-e","HOME=/tmp"];
const mount = (source: string, target: string, readonly = true) => ["--mount",
  "type=bind,source=" + source + ",target=" + target + (readonly ? ",readonly" : "")];

export function offlineArguments(source: string, prepared: string, profile: Profile) {
  if (!/^(?:20|22|24|26)(?:\.\d+\.\d+)?$/.test(profile.node) ||
      profile.member && !/^[\w-]+(?:\/[\w-]+)*$/.test(profile.member)) throw new Error("Profil non qualifié");
  return [...hardening, "--network=none", "--user=node", ...mount(source,"/source"), ...mount(prepared,"/prepared"),
    ...mount(join(process.cwd(),"scripts/isolated-review.cjs"),"/review.cjs"),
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
async function install(prepared: string, profile: Profile, update: boolean, workspace: boolean) {
  const npm = "npm ci --ignore-scripts --no-audit --no-fund --include=dev";
  const refresh = "npm install --package-lock-only --ignore-scripts --no-audit --no-fund --strict-peer-deps";
  const command = profile.pnpm
    ? "npx --yes --ignore-scripts --package=pnpm@10 -- pnpm install --ignore-scripts --frozen-lockfile"
    : (workspace ? "npm update --workspace=" + profile.member + " --package-lock-only --ignore-scripts --no-audit --no-fund && " :
       update ? refresh + " && " : "") + npm;
  await runCommand("docker", [...hardening,"--user="+process.getuid!()+":"+process.getgid!(),"-w","/prepared",
    ...mount(prepared,"/prepared",false),"node:"+profile.node+"-bookworm","sh","-ec",command], {timeout: 240_000});
}

export function publicLock(raw: string) {
  if (!raw.trimStart().startsWith("{"))
    return !/git\+|git:|github:|file:|link:|ssh:|https?:\/\/(?!registry\.npmjs\.org\/)/i.test(raw);
  try {
    const lock = JSON.parse(raw);
    if (!lock.packages || ![2,3].includes(lock.lockfileVersion)) return false;
    for (const pkg of Object.values(lock.packages) as {resolved?:string;link?:boolean}[]) {
      if (pkg.resolved && !(pkg.link && /^[\w-]+(?:\/[\w-]+)*$/.test(pkg.resolved)) &&
          !/^https:\/\/registry\.npmjs\.org\/[a-zA-Z0-9@._%+/-]+$/.test(pkg.resolved)) return false;
    }
    return true;
  } catch { return false; }
}

export async function isolatedReviews(target: UpdateTarget, commit: string, branch: string | undefined, changes: string[]) {
  const kind = trialKind(target), trials: Trial[] = [];
  if (!kind) return trials;
  const repo = target.repository;
  const unavailable = (message: string): Trial => ({scope:"Essai isolé",status:"incomplete",message});
  if (!repo || !/^[\w.-]+\/[\w.-]+$/.test(repo) || !/^[a-f0-9]{40}$/.test(commit) ||
      !(repositoryAllowed(repo) || process.env.VIGIE_DEPENDENCY_READ_REPOSITORIES?.split(/[,\s]+/).includes(repo)) ||
      !githubUpdateToken(repo) || target.root && !/^[\w-]+(?:\/[\w-]+)*$/.test(target.root))
    return [unavailable("Lecture de la révision déployée non autorisée ou non confirmée.")];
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
    const node = /^(20|22|24|26)\.x$/.exec(branch || "")?.[1] || base || (target.provider === "railway" ? "24" : "");
    const pnpm = files.includes([target.root,"pnpm-lock.yaml"].filter(Boolean).join("/"));
    const profile = { git, custom, node, member, pnpm };
    if (!node || git && (!member || target.sharedLock?.commit !== commit || target.sharedLock.member !== member))
      return [unavailable("Version de Node ou périmètre du workspace non confirmé.")];
    if (kind === "builder") trials.push(unavailable("Production Nixpacks, cible Railpack. Essai de compatibilité Node en conteneur, sans migration du constructeur."));
    if (kind === "schedule") trials.push(unavailable("Tâche planifiée. Aucune exécution de la sauvegarde ni accès à la destination réelle."));
    if (kind === "runtime" || custom) {
      const config = await readFile(join(root,"vercel.json"),"utf8").catch(()=>"{}");
      const settings = JSON.parse(config);
      if (settings.buildCommand || settings.installCommand) trials.push(unavailable("Le fichier vercel.json impose une commande de construction ou d’installation. Le reçu de l’hébergeur reste nécessaire."));
    }
    const lock = pnpm ? "pnpm-lock.yaml" : "package-lock.json";
    const artifacts = manifest ? await readFile(join(source,lock),"utf8").catch(()=>undefined) : undefined;
    if (manifest && (!artifacts || !publicLock(artifacts))) return [...trials,unavailable("Verrou absent ou source de paquets non qualifiée.")];
    const manifests = git ? files.filter(f=>f==="package.json" || /^[\w-]+(?:\/[\w-]+)+\/package\.json$/.test(f)) : ["package.json"];
    if (manifests.length > 80 || git && !manifests.includes(member+"/package.json")) return [unavailable("Périmètre du workspace non vérifié.")];
    let last = -1;
    for (const mode of ["baseline","full","compatible"]) {
      if (mode !== "baseline" && (!manifest || pnpm || git || !changes.length)) break;
      const prepared = join(work,mode);
      await mkdir(prepared);
      const args = offlineArguments(source,prepared,profile);
      const pkg = manifest && JSON.parse(manifest);
      const chosen = mode === "baseline" ? [] : trialChanges(pkg,changes,mode === "compatible");
      if (mode !== "baseline" && (!chosen.length || chosen.length === last)) continue;
      last = chosen.length;
      const scope = git ? "Candidat du workspace" : chosen.length ? "Candidat · "+chosen.length+" changement(s)" : "Sources déployées";
      if (manifest) {
        stage = "Préparation des dépendances";
        for (const name of manifests) {
          const value = name === "package.json" && !git ? pkg : JSON.parse(await readFile(join(source,name),"utf8"));
          for (const field of ["dependencies","devDependencies","optionalDependencies","peerDependencies"]) {
            if (Object.values(value[field] || {}).some(v=>typeof v!=="string" || /[:/\\]/.test(v) && !/^(?:workspace:[*^~]|npm:(?:@[\w.-]+\/)?[\w.-]+@[\w.*^~+-]+)$/.test(v)))
              return [...trials,unavailable("Dépendance externe au registre npm à qualifier.")];
          }
          if (value.workspaces && (!Array.isArray(value.workspaces) ||
              value.workspaces.some((w:unknown)=>typeof w!=="string" || !/^[\w-]+(?:\/[\w-]+)*\/(?:\*|[\w-]+)$/.test(w))))
            return [...trials,unavailable("Racines du workspace à vérifier.")];
          await mkdir(join(prepared,name,".."),{recursive:true});
          if (chosen.length && name === "package.json") await writeFile(join(prepared,name),JSON.stringify(value));
          else await copyFile(join(source,name),join(prepared,name));
        }
        await copyFile(join(source,lock),join(prepared,lock));
        try { await install(prepared,profile,!!chosen.length,git); }
        catch { trials.push({scope,status:"incomplete",message:"Installation isolée du verrou non confirmée. Scripts d’installation désactivés."}); continue; }
      }
      stage = "Exécution sans réseau";
      const outcome = trialReport(scope,await runCommand("docker",args,{timeout:660_000}),node);
      trials.push(outcome);
      if (chosen.length && outcome.status === "passed") {
        outcome.message += " Versions testées dans la copie temporaire · " + chosen.join(", ") + ".";
        break;
      }
    }
    return trials;
  } catch {
    return [...trials,unavailable(stage+" non confirmée. Aucun changement appliqué.")];
  } finally { await rm(work,{recursive:true,force:true}); }
}
