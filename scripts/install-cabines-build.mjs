// Temporary installer for the audited production commit. Never execute client code here.
import { readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
const repo = "Janssen76140/LesCabines", base = "9ce98cebbaf476e0f088043f2adf516efbccdf68";
const branch = "vigie/publication-fastify-v1", scriptPath = "apps/api/scripts/build-vercel.mjs";
const blob = text => createHash("sha1").update("blob " + Buffer.byteLength(text) + "\0").update(text).digest("hex");
function check(value, msg) { if (!value) throw Error(msg); }
async function main() {
  const { TRACE_ACTION: action, TRACE_HEAD: expected, VIGIE_UPDATES_GITHUB_TOKEN_JANSSEN76140: token } = process.env;
  check(token && process.env.TRACE_SITE === "lescabines-api" && ["prepare", "publish"].includes(action) &&
    process.env.VIGIE_UPDATES_REPOSITORIES?.toLowerCase().split(/[\s,]+/).includes(repo.toLowerCase()), "Périmètre de maintenance incorrect.");
  async function api(path, method = "GET", data, optional = false) {
    const res = await fetch("https://api.github.com/repos/" + repo + path, { method, redirect: "error", signal: AbortSignal.timeout(25000),
      headers: { Authorization: "Bearer " + token, Accept: "application/vnd.github+json", "Content-Type": "application/json" },
      ...(data && { body: JSON.stringify(data) }) });
    if (optional && res.status === 404) return null;
    check(res.ok, method + " " + path.split("?")[0] + " HTTP " + res.status);
    return res.json();
  }
  const mainRef = await api("/branches/main"), prior = await api("/git/ref/heads/" + branch, "GET", undefined, true);
  if (action === "publish" && expected === mainRef.commit.sha && prior?.object.sha === expected) return;
  check(mainRef.commit.sha === base, "La branche principale a changé depuis le contrôle.");
  const script = await readFile(new URL("./build-lescabines-api.mjs", import.meta.url), "utf8");
  check(blob(script) === "cff447517a44398313c4788e9f23d6c68dda7693", "Le constructeur a changé.");
  const files = [];
  for (const [file, hash] of [["package.json","42f5b378a0f2a2985944357259a53276e4f0b9bbf987083f0c708490fcdb0f78"],["vercel.json","b437d0cd5eedb0079a6e2735ec3a094cce654055ebfadcc580c685d972ca92b9"]]) {
    const path = "apps/api/" + file, source = await api("/contents/" + path + "?ref=" + base);
    const bytes = Buffer.from(source.content, "base64");check(createHash("sha256").update(bytes).digest("hex") === hash, "Configuration source inattendue.");
    const json = JSON.parse(bytes.toString("utf8"));
    if (file === "package.json") { check(!json.scripts["vercel-build"], "Commande de build préexistante."); json.scripts["vercel-build"] = "node scripts/build-vercel.mjs"; }
    else { check(!json.builds, "Builder préexistant."); json.builds = [{src:"package.json",use:"@vercel/static-build"}]; }
    files.push({path, content:JSON.stringify(json,null,2)+"\n", status:"modified"});
  }
  check(!await api("/contents/"+scriptPath+"?ref="+base,"GET",undefined,true),"Chemin du script déjà utilisé.");
  files.push({path:scriptPath, content:script, status:"added"});
  let head = prior?.object.sha;
  if (!head) {
    check(action === "prepare", "Branche candidate absente.");
    const parent = await api("/git/commits/"+base);
    const tree = await api("/git/trees","POST",{base_tree:parent.tree.sha,tree:files.map(({path,content})=>({path,content,type:"blob",mode:"100644"}))});
    const commit = await api("/git/commits","POST",{parents:[base],tree:tree.sha,message:"Construire et inventorier la fonction Fastify avant sa publication"});
    head = commit.sha;
    await api("/git/refs","POST",{ref:"refs/heads/"+branch,sha:head});
  }
  const d = await api("/compare/"+base+"..."+head);
  check(d.ahead_by===1 && d.behind_by===0 && d.commits[0]?.parents.length===1 && d.commits[0].parents[0].sha===base && d.files.length===files.length &&
    files.every(f=>d.files.some(x=>x.filename===f.path && x.status===f.status && x.sha===blob(f.content))), "Contenu de la branche inattendu.");
  if (action==="prepare") { console.log("Candidat "+head); return; }
  check(head===expected, "Le candidat vérifié a changé.");
  if(mainRef.protected) {
    const opened=await api("/pulls?state=open&base=main&head="+encodeURIComponent("Janssen76140:"+branch));
    const pr=opened[0]??await api("/pulls","POST",{head:branch,base:"main",title:"Inventorier la fonction Fastify publiée",body:"Vérifie les tests et les versions livrées avant chaque publication Vercel de l’API."});
    const status=await api("/pulls/"+pr.number);
    check(status.head.sha===head && status.base.sha===base && status.mergeable_state==="clean","PR en attente de contrôles ou de revue.");
    const merge=await api("/pulls/"+pr.number+"/merge","PUT",{sha:head,merge_method:"merge"});
    check(merge.merged,"Fusion non confirmée."); console.log("Publié "+merge.sha);
  } else {
    const ref=await api("/git/refs/heads/main","PATCH",{sha:head,force:false});check(ref.object.sha===head,"Publication non confirmée.");console.log("Publié "+head);
  }
}
main().catch(e=>{console.error(e.message);process.exitCode=1;});
