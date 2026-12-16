import { createHash } from "node:crypto";
import type { AutomaticControl } from "../automatic-control-state";
import type { PackageIdentity } from "./advisories";
import type { Alert } from "./npm-proposal";

type Advisory = PackageIdentity & { id:string };
type Scan = (PackageIdentity & { ids:string[] })[];
export type Reduction = {
  baselineLock: string;
  before: string;
  initial: number;
  remaining: (Advisory & {severity:string; usage:"runtime"|"build"|"unknown"})[];
};
const key = (p:Advisory)=>JSON.stringify([p.name,p.version,p.id]);
const count = (rows:Advisory[])=>new Set(rows.map(p=>JSON.stringify([p.name,p.id]))).size;
const hash = (rows:Advisory[])=>createHash("sha256").update(JSON.stringify([...new Set(rows.map(key))].sort())).digest("hex");

export function advisoryRows(packages:PackageIdentity[],scan:Scan){
  const found=new Map(scan.map(p=>[p.name+"@"+p.version,p.ids]));
  const rows=new Map<string,Advisory>();
  for (const {name,version} of packages) {
    const ids=found.get(name+"@"+version);
    if (!ids) throw Error("Comparaison OSV incomplète.");
    for (const id of ids) {
      const row={name,version,id};
      rows.set(key(row),row);
    }
  }
  return [...rows.values()].sort((a,b)=>key(a).localeCompare(key(b)));
}

// The headline counts use package + advisory. A retained advisory must
// additionally concern exactly the same package version in both inventories.
export function qualifyReduction(control:AutomaticControl, digest:string, candidate:PackageIdentity[],scan:Scan){
  const coverage=control.securityCoverage;
  const inventory=coverage?.lockVersions??coverage?.inventory;
  const check=control.checks.findLast(c=>c.tool==="OSV" && c.phase==="before");
  if (control.error || !check || check.status!=="warning" || check.blockers?.length ||
    !coverage || coverage.source!=="vercel" || !inventory?.length || !candidate.length ||
    !/^[a-f0-9]{64}$/.test(digest) || digest!==(coverage.reproducedLock?.digest??coverage.vercelBuild?.lockDigest)) return;
  const before=advisoryRows(inventory,scan), after=advisoryRows(candidate,scan);
  const known=new Map(check.findings.map(f=>[key({name:f.package,version:f.version,id:f.id}),f]));
  if (count(after)>=count(before) || !before.every(a=>known.has(key(a))) || known.size!==before.length) return;
  const remaining:Reduction["remaining"]=[];
  for (const a of after) {
    const previous=known.get(key(a));
    if (!previous || previous.severity==="unknown" || previous.kind && previous.kind!=="vulnerability") return;
    remaining.push({...a,severity:previous.severity,usage:previous.usage??"unknown"});
  }
  return {baselineLock:digest,before:hash(before),initial:count(before),remaining};
}

export function remainingCount(proof:Reduction){ return count(proof.remaining); }

export function matchesBaseline(proof:Reduction,control:AutomaticControl,inventory:PackageIdentity[],scan:Scan){
  const before=advisoryRows(inventory,scan);
  const check=control.checks.findLast(c=>c.tool==="OSV" && c.phase==="before");
  const known=new Set(check?.findings.map(f=>key({name:f.package,version:f.version,id:f.id})));
  return !!check && !control.error && check.status==="warning" && !check.blockers?.length &&
    known.size===before.length && before.every(a=>known.has(key(a))) &&
    proof.initial===count(before) && hash(before)===proof.before && remainingCount(proof)<proof.initial &&
    proof.remaining.every(a=>before.some(b=>key(b)===key(a)) && check.findings.some(f=>f.package===a.name &&
      f.version===a.version && f.id===a.id && f.severity===a.severity && (f.usage??"unknown")===a.usage));
}

// Independent final checks. Neither an npm-only advisory nor an alert on
// another version can borrow the identity of an approved residual finding.
export function verifyReduction(proof:Reduction, inventory:(PackageIdentity & {dev:boolean})[],scan:Scan,npm:Alert[]){
  const actual=advisoryRows(inventory,scan);
  if (!inventory.length || !Number.isSafeInteger(proof.initial) || count(actual)>=proof.initial ||
      hash(actual)!==hash(proof.remaining)) throw Error("Les alertes OSV du verrou diffèrent du bilan validé.");
  const approved=new Map(proof.remaining.map(a=>[key(a),a]));
  for (const a of actual) {
    if (approved.get(key(a))?.usage==="build" && inventory.some(i=>i.name===a.name && i.version===a.version && !i.dev))
      throw Error("Exposition supplémentaire en production sur "+a.name);
  }
  for (const a of npm) {
    if (!a.affectedVersions?.length || !a.affectedVersions.every(version=>{
      const prior=approved.get(key({name:a.name,version,id:a.id}));
      return prior && prior.severity===a.severity && !(prior.usage==="build" && a.usage==="production");
    })) throw Error("L’audit npm dépasse le bilan validé pour "+a.name);
  }
}
