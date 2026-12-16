import { createHash, randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { constants } from "node:fs";
import { cp, mkdtemp, open, rm, writeFile } from "node:fs/promises";
import { availableParallelism, tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { downloadGitArchive, extractArchive } from "../src/lib/updates/executor";
import { runCommand } from "../src/lib/updates/process";
import { confirmedBrowserInputs, type BrowserInputs } from "../src/lib/updates/browser-test-proof";
import { ApiError } from "../src/lib/api-error";
import { repositoryAllowed } from "../src/lib/updates/github";
import type { HostedNpmPlan } from "../src/lib/updates/hosted-npm-plan";
import type { UpdateTarget } from "../src/lib/updates/types";
import { saveBrowserTestProof } from "../src/lib/updates/browser-test-storage";
import { dependencyBundle } from "./vercel-dependency-bundle";
import { checkHostedLockSources, strict } from "./vercel-dependency-lock";
import { coversTestScript, invokesPlaywright } from "./hosted-test-environment";

async function readFileChecked(path: string) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 20_000_000) throw new Error("Fichier candidat non vérifiable.");
    return await file.readFile("utf8");
  } finally { await file.close(); }
}

function evidence(data: string) {
  const clean = data.replace(/\u001b\[[0-9;]*m/g, "");
  const locations = [...new Set([...clean.matchAll(/\b((?:e2e|tests|playwright)\/(?:[\w.-]+\/)*[\w.-]+\.(?:spec|test)\.[cm]?[jt]sx?):([1-9]\d{0,4}):[1-9]\d{0,4}/g)]
    .map(m => m[1] + ":" + m[2]).filter(s => !s.split("/").includes("..")))].slice(0,5);
  const causes = {
    navigateurs: /Executable doesn't exist|Host system is missing dependencies|error while loading shared libraries/i,
    reseau: /ENETUNREACH|ENOTFOUND|EAI_AGAIN|ERR_INTERNET_DISCONNECTED|failed to fetch.*font/i,
    configuration: /missing (?:environment variable|signature header)|environment variable.*(?:missing|required)/i,
    serveur: /Process from config.webServer was not able to start|Timed out waiting .* from config.webServer/i,
    assertion: /Error: expect\(|AssertionError|expect\(received\)/,
  };
  return {locations, causes:Object.entries(causes).filter(([,pattern]) => pattern.test(clean)).map(([key]) => key),
    counts:[...clean.matchAll(/^\s*(\d{1,5}) (passed|failed|skipped)\b/gm)].slice(-3).map(m => m[1]+" "+m[2])};
}

async function browserTests(args: string[]) {
  // Project output can contain application data. Retain only bounded diagnostic fields.
  return new Promise<{passed:boolean; details:ReturnType<typeof evidence>}>((resolve,reject) => {
    const proc = spawn("docker", args, {stdio:["ignore","pipe","pipe"],timeout:14*60_000});
    let tail = "";
    const append = (data: Buffer) => { tail = (tail + data.toString()).slice(-2_000_000); };
    proc.stdout.on("data", append); proc.stderr.on("data", append);
    proc.on("error",reject);
    proc.on("close",(status, signal) => signal ? reject(new Error("Le contrôle navigateur a dépassé son délai.")) :
      resolve({passed:status===0, details:evidence(tail)}));
  });
}

export async function checkBrowserCandidate(target: UpdateTarget, commit: string, production: string, baseline?: HostedNpmPlan, observedNode?: string, expected?: BrowserInputs, refresh?: () => Promise<BrowserInputs>) {
  if (target.provider !== "vercel" || !target.configured || target.mode !== "git" || target.root || !target.repository ||
      (!repositoryAllowed(target.repository) && !(process.env.VIGIE_DEPENDENCY_READ_REPOSITORIES || "").split(/[,\s]+/).includes(target.repository)) ||
      !/^[a-f0-9]{40}$/.test(commit) || !/^dpl_[a-zA-Z0-9]+$/.test(production))
    throw new Error("La source de ce service n’est pas autorisée pour le contrôle navigateur.");
  const container = "vigie-browser-" + randomUUID();
  const work = await mkdtemp(join(tmpdir(),"vigie-browser-"));
  try {
    const archive=join(work,"source.zip"), source=join(work,"source"), worker=join(work,"worker.cjs");
    await downloadGitArchive(target.repository!,commit,archive,"browser-test");
    const names = await extractArchive(archive,source,"browser-test");
    if (!names.includes("package-lock.json") || names.includes("npm-shrinkwrap.json")) throw new Error("Verrou npm du projet requis.");
    const initial = JSON.parse(await readFileChecked(join(source,"package.json")));
    if (initial.workspaces || !invokesPlaywright(initial.scripts || {}) || typeof initial.scripts?.test !== "string")
      throw new Error("Suite Playwright à la racine non confirmée.");
    const lock = JSON.parse(await readFileChecked(join(source,"package-lock.json")));
    checkHostedLockSources(lock.packages);
    await writeFile(worker,gunzipSync(Buffer.from(await dependencyBundle(),"base64")));
    const uid = String(process.getuid!()) + ":" + String(process.getgid!());
    const baseArgs = ["run","--rm","--name",container,"--init","--read-only","--cap-drop=ALL","--security-opt=no-new-privileges",
      "--pids-limit=1024","--cpus=" + Math.min(3, availableParallelism()),"--memory=6g","--user",uid,"--tmpfs","/tmp:rw,exec,size=3g",
      "--shm-size=1g","-w","/work","-e","HOME=/tmp","-e","CI=true","-e","HUSKY=0"];
    const runtime = observedNode;
    if (!runtime || !/^\d{1,2}\.\d{1,3}\.\d{1,3}$/.test(runtime)) throw new Error("Runtime du navigateur non qualifié.");
    const image = "node:"+runtime+"-bookworm";
    const node = join(work,"node");
    const runtimeContainer = container+"-node";
    try {
      await runCommand("docker",["create","--name",runtimeContainer,image,"node","--version"],{timeout:4*60_000});
      await runCommand("docker",["cp",runtimeContainer+":/usr/local/bin/node",node],{timeout:60_000});
    } finally { await runCommand("docker",["rm","-f",runtimeContainer],{timeout:20_000}).catch(() => undefined); }
    const digest = (s:string) => createHash("sha256").update(s).digest("hex");
    for (const phase of ["candidate","baseline"] as const) {
      const dir = join(work,phase);
      await cp(source,dir,{recursive:true});
      const args = [...baseArgs,"--mount","type=bind,source="+dir+",target=/work"];
      const errors = [
        {pattern:/range of CPUs|invalid cpus/i,message:"Quota CPU Docker indisponible pour les tests navigateur."},
        {pattern:/EROFS|read-only file system/i,message:"Écriture en dehors du répertoire de test refusée."},
        {pattern:/Inventaire direct différent|Version npm non qualifiée|Déclaration ou version directe/i,message:"La liste des dépendances du reçu ne correspond pas au manifeste du candidat."},
        {pattern:/combinaison retenue ne se résout pas|Arbre npm installé invalide/i,message:"Le verrou candidat ne se résout pas sur les sources du test navigateur."},
        {pattern:/Avis OSV supplémentaire|audit du verrou Vercel dépasse/i,message:"Le candidat navigateur dépasse les alertes du reçu de production."},
        {pattern:/SQLITE_|unable to open database file/i,message:"Journal de préparation du candidat indisponible."},
        {pattern:/fetch failed|ECONNRESET|ETIMEDOUT|EAI_AGAIN/i,message:"Un registre requis par la préparation du candidat est indisponible."},
        {pattern:/ENOSPC|no space left on device/i,message:"Espace disque insuffisant sur le runner navigateur."},
        {pattern:/EACCES|permission denied/i,message:"Répertoire de qualification navigateur inaccessible."},
        {pattern:/ERESOLVE|EBADENGINE/,message:"Le verrou npm échoue à l’installation stricte dans le runner navigateur."},
        {pattern:/manifest unknown|not found: manifest/i,message:"L’image requise est indisponible sur le registre officiel."},
      ];
      console.log("Contrôle Playwright", phase, "installation");
      if (phase==="candidate") {
        await runCommand("docker",[...args,"--mount","type=bind,readonly,source="+worker+",target=/worker.cjs",
          ...(baseline ? ["-e","VIGIE_NPM_BASELINE="+JSON.stringify(baseline),"-e","VIGIE_PRODUCTION_BASE="+production] : []),
          "-e","VIGIE_SOURCE_SHA="+commit,image,"node","/worker.cjs","prepare-browser"],{timeout:12*60_000,errorPatterns:errors});
      } else {
        await runCommand("docker",[...args,image,"npm","ci","--no-audit",...strict],{timeout:6*60_000,errorPatterns:errors});
      }
      const manifest=await readFileChecked(join(dir,"package.json")), locked=await readFileChecked(join(dir,"package-lock.json"));
      if (phase==="candidate" && expected && !await confirmedBrowserInputs({node:runtime,manifest:digest(manifest),lock:digest(locked)},expected,refresh))
        throw new ApiError("Vigie · Le manifeste, le verrou ou Node diffère du candidat préparé par Vercel. Tests navigateur arrêtés avant exécution.",409);
      const version=JSON.parse(locked).packages?.["node_modules/playwright-core"]?.version;
      if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error("Version de Playwright absente du verrou.");
      const it = JSON.parse(manifest).scripts;
      const scripts = ["test", ...["test:integration","test:e2e"].filter(k => it[k] && !coversTestScript(it.test,k))];
      // The exact browser release supplies its own shared libraries. Project tests
      // run offline with loopback, without access to the runner or its credentials.
      const browserImage="mcr.microsoft.com/playwright:v"+version+"-noble";
      console.log("Contrôle Playwright", phase, "navigateurs", version);
      await runCommand("docker",["pull",browserImage],{timeout:4*60_000,errorPatterns:errors});
      console.log("Contrôle Playwright", phase, "tests");
      const startedAt=Date.now();
      const result = await browserTests([...args,"--network=none","--mount","type=bind,readonly,source="+node+",target=/usr/local/bin/node",
        "-e","NODE_ENV=test","-e","PLAYWRIGHT_BROWSERS_PATH=/ms-playwright",browserImage,"sh","-ec",
        "test \"$(node --version)\" = v"+runtime+" && "+scripts.map(k => "npm run "+k).join(" && ")]);
      if (await readFileChecked(join(dir,"package.json"))!==manifest || await readFileChecked(join(dir,"package-lock.json"))!==locked)
        throw new Error("Les tests ont modifié le manifeste ou le verrou.");
      console.log(JSON.stringify({phase,commit,node:runtime,playwright:version,manifest:digest(manifest),lock:digest(locked),...result}));
      if (phase==="candidate" && result.passed) {
        if (!result.details.counts.some(count => /^[1-9]\d* passed$/.test(count))) throw new Error("Aucun test navigateur réussi dans le résultat.");
        await saveBrowserTestProof(target.id,{commit,production,node:runtime,
          manifest:digest(manifest),lock:digest(locked),checkedAt:Date.now()},locked,startedAt);
        return;
      }
      if (phase==="baseline") throw new Error(result.passed ? "Les tests du candidat échouent alors que le verrou de production passe." : "Les tests échouent également sur le verrou de production.");
    }
  } finally {
    await runCommand("docker",["rm","-f",container],{timeout:20_000}).catch(() => undefined);
    await rm(work,{recursive:true,force:true});
  }
}
