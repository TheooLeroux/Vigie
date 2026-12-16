import { hostingStorage, readCatalogReports } from "../hosting-storage";
import { matchesBrowserProof, type BrowserTestProof } from "./browser-test-proof";
import { readAutomaticControl } from "../automatic-control-storage";
import { automaticControlFresh } from "../automatic-control-state";
import { vercelConnectionRequest } from "./providers";
import { packageAdvisories, type PackageIdentity } from "./advisories";
import { advisoryRows } from "./catalog-reduction";
import { environmentFingerprint, fingerprint } from "./test-environment";
import { createHash } from "node:crypto";

// Old receipts have neither the candidate inventory nor an environment stamp.
// One entry per service, replaced on the next successfully tested candidate.
const key = (target:string) => "updates:browser-test:v2:"+target;
type Snapshot={source:string;environment:string;alerts:string[]};
type RecordOfTest={proof:BrowserTestProof; inventory:PackageIdentity[]; context:Snapshot};

export function unchangedTestContext(saved:Snapshot,next:Snapshot){
  const known=new Set(saved.alerts);
  return saved.environment===next.environment && saved.source===next.source &&
    next.alerts.every(alert=>known.has(alert));
}

async function contextFor(target:string,proof:BrowserTestProof,inventory:PackageIdentity[],since?:number){
  const [provider,connection,remote]=target.split(":");
  if(provider!=="vercel" || !connection || !/^prj_[\w-]+$/.test(remote) || !inventory.length) return;
  const control=await readAutomaticControl(target);
  const coverage=control?.securityCoverage, active=coverage?.lockVersions??coverage?.inventory;
  if (!control || !automaticControlFresh(control) || !active?.length || coverage?.deploymentId!==proof.production ||
    !control.checks.some(c=>c.tool==="OSV" && c.phase==="before" && !c.blockers?.length && c.status!=="blocked")) return;
  const p=await vercelConnectionRequest(connection,"/v9/projects/"+remote);
  const environment=environmentFingerprint(p,since);
  if (!environment || p.id!==remote || p.targets?.production?.id!==proof.production) return;
  const scan=await packageAdvisories([...active,...inventory]);
  return {source:fingerprint([control.identity,active.map(a=>[a.name,a.version]).sort()]),environment,
    alerts:[...advisoryRows(active,scan).map(a=>"active:"+fingerprint(a)),
      ...advisoryRows(inventory,scan).map(a=>"candidate:"+fingerprint(a))]};
}

const requirementKey = (target: string, commit: string) => ["updates:browser-host:v1",target,commit].join(":");

export async function rememberBrowserHost(target: string, commit: string) {
  if (!/^[a-f0-9]{40}$/.test(commit)) throw new Error("Commit de test navigateur invalide.");
  await (await hostingStorage()).prepare("INSERT INTO wordpress_catalog(cache_key,data,expires_at) VALUES(?,?,?) ON CONFLICT(cache_key) DO NOTHING")
    .run(requirementKey(target,commit), "true", "9999-12-31T23:59:59Z");
}

export async function readBrowserHosts(targets: { id: string; commit?: string | null }[]) {
  const keys = targets.flatMap(t => t.commit ? [[t.id, requirementKey(t.id,t.commit)]] : []);
  const rows = await readCatalogReports<boolean>(keys.map(([,key]) => key));
  return new Set(keys.filter(([,key]) => rows.get(key) === true).map(([id]) => id));
}

export async function saveBrowserTestProof(target: string, proof: BrowserTestProof,raw:string,startedAt:number) {
  if (!matchesBrowserProof(proof, proof) || createHash("sha256").update(raw).digest("hex")!==proof.lock)
    throw new Error("Preuve de tests navigateur invalide.");
  const packages=JSON.parse(raw).packages;
  const inventory=Object.keys(packages).filter(Boolean).map(path=>({
    name:packages[path].name??path.split("node_modules/").at(-1),version:packages[path].version
  }));
  if(inventory.some(i=>!i.name || !i.version)) throw Error("Inventaire du test navigateur incomplet.");
  const context=await contextFor(target,proof,inventory,startedAt);
  if (!context) throw Error("La collecte de sécurité ou l’environnement du test navigateur reste à confirmer.");
  await rememberBrowserHost(target, proof.commit);
  await (await hostingStorage()).prepare("INSERT INTO wordpress_catalog(cache_key,data,expires_at) VALUES(?,?,?) ON CONFLICT(cache_key) DO UPDATE SET data=excluded.data,expires_at=excluded.expires_at")
    .run(key(target), JSON.stringify({proof,inventory,context}), "9999-12-31T23:59:59Z");
}

export async function readBrowserTestProof(target: string, commit: string, production: string) {
  const row = await (await hostingStorage()).prepare("SELECT data FROM wordpress_catalog WHERE cache_key=? AND expires_at>?")
    .get(key(target), new Date().toISOString()) as {data:string} | undefined;
  if (!row) return;
  const {proof,inventory,context}:RecordOfTest=JSON.parse(row.data);
  if (!matchesBrowserProof(proof,{...proof,commit,production})) return;
  const latest=await contextFor(target,proof,inventory);
  if (latest && unchangedTestContext(context,latest)) return proof;
}
