// One installation, two eligible projects. Run only on the maintenance runner.
// Client files are treated as data. No client code is checked out or executed.
import { readFile } from "node:fs/promises";
import { createHash } from "node:crypto";

const sites = {
  budget: ["budget-quotidien-pwa", "ff7edc6bfa35e7e9177b3bc527b60084f45f13703d9d88becbedeeef3657c2ae"],
  eurochannel: ["eurochannel-site", "3c76fc27e1619137dbe3c218dac28dd2b5b399d462d11edfc58f2ff72ed6abcd"],
};
const branch = "vigie/next-build-traces-v1";
const collector = "scripts/collect-next-traces.mjs";
const append = " && node " + collector;
class InstallError extends Error {}
function check(condition, message) { if (!condition) throw new InstallError(message); }
const blobId = raw => createHash("sha1").update("blob " + Buffer.byteLength(raw) + "\0").update(raw).digest("hex");

async function main() {
  const { TRACE_SITE: site, TRACE_ACTION: action, TRACE_HEAD: expected } = process.env;
  check(Object.hasOwn(sites, site) && ["verify","prepare","publish"].includes(action), "Demande non reconnue.");
  const [name, baseDigest] = sites[site], repo = "Janssen76140/" + name;
  const token = process.env.VIGIE_UPDATES_GITHUB_TOKEN_JANSSEN76140;
  check(token && (process.env.VIGIE_UPDATES_REPOSITORIES ?? "").toLowerCase().split(/[\s,]+/).includes(repo.toLowerCase()), "Dépôt absent des accès de maintenance.");
  async function api(endpoint, method = "GET", data, optional = false) {
    const response = await fetch("https://api.github.com/repos/" + repo + endpoint, {
      method, redirect: "error", signal: AbortSignal.timeout(25_000),
      headers: { Authorization: "Bearer " + token, Accept: "application/vnd.github+json", "Content-Type": "application/json" },
      ...(data && { body: JSON.stringify(data) }),
    });
    if (optional && response.status === 404) return null;
    check(response.ok, "GitHub " + method + " " + endpoint.split("?")[0] + " HTTP " + response.status);
    return response.json();
  }
  const info = await api("");
  check(info.full_name.toLowerCase() === repo.toLowerCase() && info.default_branch === "main" && !info.archived, "Dépôt ou branche inattendus.");
  const mainRef = await api("/branches/main");
  const base = mainRef.commit.sha;
  const matchesProduction = createHash("sha256").update(base).digest("hex") === baseDigest;
  if (action === "verify") {
    // Contents:write is enforced even for an object Git already has. Reuse
    // those exact bytes so the check creates no new content, commit or ref.
    const file = await api("/contents/package.json?ref=" + base);
    check(file.type === "file" && file.encoding === "base64" && file.size < 300_000, "Manifeste non vérifiable.");
    const bytes = Buffer.from(file.content, "base64");
    check(blobId(bytes) === file.sha, "Manifeste Git incohérent.");
    const response = await fetch("https://api.github.com/repos/" + repo + "/git/blobs", {
      method:"POST", redirect:"error", signal:AbortSignal.timeout(25_000),
      headers:{ Authorization:"Bearer " + token, "Content-Type":"application/json" },
      body:JSON.stringify({content:bytes.toString("base64"), encoding:"base64"}),
    });
    const identical = response.status === 201 && (await response.json()).sha === file.sha;
    console.log(JSON.stringify({site,read:true,contentsWrite:identical,http:response.status,mainProtected:mainRef.protected,matchesProduction}));
    check(identical, "Écriture Git non confirmée, HTTP " + response.status);
    return;
  }
  const script = await readFile(new URL("./collect-next-traces.mjs", import.meta.url), "utf8");
  check(blobId(script) === "b7922d6df9af219281e05b8f61cd9f42d866e405", "Le collecteur validé a changé.");
  const existing = await api("/git/ref/heads/" + branch, "GET", undefined, true);
  if (action === "publish" && mainRef.commit.sha === expected && expected && existing?.object.sha === expected) {
    console.log("Commit déjà publié " + expected); return;
  }
  check(matchesProduction, "La branche principale a changé depuis le déploiement vérifié.");
  const source = await api("/contents/package.json?ref=" + base);
  check(source.type === "file" && source.encoding === "base64" && source.size < 300_000, "Manifeste non vérifiable.");
  const raw = Buffer.from(source.content, "base64").toString("utf8"), pkg = JSON.parse(raw);
  check(blobId(raw) === source.sha, "Manifeste Git incohérent.");
  const build = pkg.scripts?.build;
  check(typeof build === "string" && build.length > 0 && !build.includes(collector), "Build non modifiable.");
  const fields = [...raw.matchAll(/("build"\s*:\s*)("(?:\\.|[^"\\])*")/g)].filter(m => JSON.parse(m[2]) === build);
  check(fields.length === 1, "Champ build ambigu.");
  const field = fields[0], offset = field.index + field[1].length;
  const updated = raw.slice(0,offset) + JSON.stringify(build + append) + raw.slice(offset + field[2].length);
  check(JSON.parse(updated).scripts.build === build + append, "Modification du manifeste invalide.");
  check(!await api("/contents/" + collector + "?ref=" + base, "GET", undefined, true), "Le chemin du collecteur existe déjà.");
  // The expected tree is calculated from a fixed base and exactly two files.
  const baseCommit = await api("/git/commits/" + base);
  const files = [["package.json", updated], [collector, script]];
  let head = existing?.object.sha;
  if (!head) {
    check(action === "prepare", "Branche de Preview absente.");
    const entries = [];
    for (const [path, content] of files) {
      const blob = await api("/git/blobs", "POST", {content, encoding:"utf-8"});
      check(blob.sha === blobId(content), "Empreinte du fichier incorrecte.");
      entries.push({path, mode:"100644", type:"blob", sha:blob.sha});
    }
    const tree = await api("/git/trees","POST",{base_tree:baseCommit.tree.sha,tree:entries});
    const commit = await api("/git/commits","POST",{message:"Relever les traces serveur après le build Next.js",tree:tree.sha,parents:[base]});
    head = commit.sha;
    await api("/git/refs","POST",{ref:"refs/heads/"+branch,sha:head});
  }
  check(/^[a-f0-9]{40}$/.test(head), "Commit de Preview invalide.");
  const diff = await api("/compare/" + base + "..." + head);
  check(diff.ahead_by === 1 && diff.behind_by === 0 && diff.commits?.[0]?.parents?.length === 1 &&
    diff.commits[0].parents[0].sha === base && diff.files?.length === 2 &&
    files.every(([path,content]) => diff.files.some(f => f.filename === path && f.sha === blobId(content) && f.status === (path === collector ? "added" : "modified"))), "La branche de Preview contient des modifications inattendues.");
  if (action === "prepare") { console.log(JSON.stringify({site,head,branchPrepared:true})); return; }
  check(expected === head, "Le commit validé en Preview ne correspond pas à la branche.");
  if (mainRef.protected) {
    const pulls = await api("/pulls?state=open&base=main&head=" + encodeURIComponent("Janssen76140:"+branch));
    const pr = pulls[0] ?? await api("/pulls","POST",{head:branch,base:"main",title:"Relever les dépendances des routes Next.js",body:"Le collecteur ajoute les empreintes des paquets aux journaux de build pour la surveillance Vigie."});
    const status = await api("/pulls/"+pr.number);
    check(status.head.sha===head && status.base.sha===base && status.mergeable_state==="clean","PR en attente de ses contrôles ou validations.");
    const merged = await api("/pulls/"+pr.number+"/merge","PUT",{sha:head,merge_method:"merge"});
    check(merged.merged,"Fusion non confirmée.");
    console.log(JSON.stringify({site,published:merged.sha})); return;
  }
  const result = await api("/git/refs/heads/main","PATCH",{sha:head,force:false});
  check(result.object.sha === head, "Publication non confirmée.");
  console.log(JSON.stringify({site,published:head}));
}
main().catch(e => { console.error(e instanceof InstallError ? e.message : "Réponse ou connexion GitHub non vérifiable."); process.exitCode = 1; });
