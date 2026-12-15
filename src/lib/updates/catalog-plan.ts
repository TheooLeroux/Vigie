import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { lt, satisfies, valid } from "semver";
import { packageAdvisories, type PackageIdentity } from "./advisories";
import { resolveCatalogLock, type Manager, type Resolution, type Versions } from "./catalog-lock";
import { implicatedRoots, indirectOptions, verifyPins } from "./catalog-partial";
import type { packageCatalog } from "./versions";
import { createNodeRemediator } from "./remediation";
import type { CatalogLockReport, CatalogPin, SecurityFinding } from "./types";

export type CatalogContext = { manager: Manager; inventory?: PackageIdentity[];
  trial?: (versions:Versions, lock:Lock, pins:CatalogPin[], node:string) =>
    Promise<NonNullable<NonNullable<CatalogLockReport["partial"]>["trials"]>> };
export const changedVersions = (before: Versions, after: Versions) =>
  Object.entries(after).filter(([name,v])=>before[name]!==v).map(([name,v])=>name+" · "+before[name]+" → "+v);

type Alert = PackageIdentity & { ids: string[] };
const key = (item:PackageIdentity) => item.name+"@"+item.version;
function signals(items: Alert[]) {
  return new Set(items.flatMap(item=>item.ids.map(id=>item.name+" "+id)));
}

// Let the existing parent solver explore patches inside each edge. The observed
// direct versions remain the floor. A generated lock never becomes a release.
async function indirectLimits(before: Versions, lock: string, alerts: Alert[], node: string) {
  const folder = await mkdtemp(join(tmpdir(),"vigie-catalog-"));
  try {
    const dependencies = Object.fromEntries(Object.entries(before).map(([name,v])=>[name,">="+v]));
    await writeFile(join(folder,"package.json"),JSON.stringify({dependencies}));
    await writeFile(join(folder,"package-lock.json"),lock);
    const findings: SecurityFinding[] = alerts.flatMap(item=>item.ids.map(id=>({
      scope:"", id, package:item.name, version:item.version, aliases:[], severity:"unknown"
    })));
    return await createNodeRemediator().plan(folder,"",["package.json","package-lock.json"],findings,node);
  } finally { await rm(folder,{recursive:true,force:true}); }
}

const dependencies = {resolve:resolveCatalogLock, scan:packageAdvisories, repair:indirectLimits};
type Input = CatalogContext & {
  before: Versions; proposed: Versions; node: string; limits: Versions;
  replan: (limits: Versions) => Promise<Versions>;
};
type Tools = typeof dependencies & {catalog?:typeof packageCatalog};
type Lock = Exclude<Resolution,{reason:string}>;
export async function inspectCatalog(input: Input, io: Tools = dependencies) {
  const {before, proposed, manager, inventory, node} = input;
  const report: CatalogLockReport = {manager,status:"incomplete",requested:changedVersions(before,proposed),attempts:0,reasons:[]};
  const seen = new Set<string>();
  const finish = (versions?:Versions) => ({report, versions});
  let candidate = proposed, constraints = {...input.limits};
  let seed: Versions | undefined;
  let best: Versions | undefined, previous: Set<string> | undefined;
  let rejected: {lock:Lock; problems:Alert[]; constraints:Versions} | undefined;
  let triedRepair = false, bestSignals = new Set<string>(), introduced: string[] = [];
  const deadline = Date.now()+420_000;
  const identity = new Set(inventory?.map(key));
  const baseline = inventory?.length && inventory.length<=15000 && inventory.every(i=>valid(i.version)) &&
    Object.entries(before).every(([name,v])=>identity.has(name+"@"+v)) ? inventory : undefined;
  while (report.attempts<4 && Date.now()<deadline) {
    const fingerprint = JSON.stringify([Object.entries(candidate).sort(),seed]);
    if (seen.has(fingerprint)) break;
    seen.add(fingerprint);
    if (Object.keys(candidate).length!==Object.keys(before).length ||
      Object.keys(before).some(n=>!Object.hasOwn(candidate,n) || !valid(candidate[n]) ||
        n!=="@types/node" && lt(candidate[n],before[n]) ||
        Object.hasOwn(constraints,n) && !satisfies(candidate[n],constraints[n]))) break;
    report.attempts++;
    let step = "La génération du verrou strict";
    try {
      const resolved = await io.resolve(manager,node,candidate,undefined,seed);
      if ("reason" in resolved) {
        report.reasons.push(resolved.reason);
        if (!best) report.status = "blocked";
        const hints = Object.fromEntries(resolved.conflicts.flatMap(({name,range})=>{
          if (!Object.hasOwn(before,name) || Object.hasOwn(constraints,name)) return [];
          if (range && !satisfies(candidate[name],range)) return [[name,range]];
          return before[name]!==candidate[name] ? [[name,before[name]]] : [];
        }));
        if (!Object.keys(hints).length) {
          if (seed || best || manager!=="npm" || !baseline || !resolved.implicit?.length || resolved.implicit.length>5) break;
          const observed = Object.fromEntries(resolved.implicit.flatMap(name=>{
            const versions = [...new Set(baseline.filter(i=>i.name===name).map(i=>i.version))];
            return versions.length===1 && !Object.hasOwn(before,name) ? [[name,versions[0]]] : [];
          }));
          if (!Object.keys(observed).length || Object.keys(candidate).length+Object.keys(observed).length>250) break;
          seed = observed;
          report.reasons.push("Nouvel essai avec les versions indirectes observées, puis résolution stricte sans ajout au manifeste — "+
            Object.entries(observed).map(([name,v])=>name+"@"+v).join(", ")+".");
          continue;
        }
        constraints = {...constraints,...hints};
        step = "La recherche d’un repli compatible";
        candidate = await input.replan(constraints);
        continue;
      }

      step = "La vérification OSV de toutes les versions";
      const packages = new Map([...resolved.packages,...(baseline||[])].map(item=>[key(item),item]));
      const scanned = await io.scan([...packages.values()]);
      const byVersion = new Map(scanned.map(item=>[key(item),item]));
      if ([...packages.keys()].some(id=>!byVersion.has(id))) throw new Error("Scan incomplet");
      if (baseline) previous = signals(baseline.map(item=>byVersion.get(key(item))!));
      const alerts = resolved.packages.map(item=>byVersion.get(key(item))!).filter(item=>item.ids.length);
      const findings = signals(alerts);
      const newAlerts = previous && [...findings].filter(id=>!previous!.has(id));
      // A retry is useful only if it removes findings without exchanging one
      // affected package/advisory for another.
      if (best && !(introduced.length && newAlerts?.length===0) &&
          (findings.size>=report.findings! || [...findings].some(id=>!bestSignals.has(id)))) {
        report.reasons.push("Le repli n’améliore pas les alertes du premier verrou. Essai écarté.");
        break;
      }
      best = candidate;
      bestSignals = findings;
      const back = Object.keys(candidate).filter(n=>lt(candidate[n],before[n]));
      const restored = Object.keys(candidate).filter(n=>candidate[n]===before[n] && candidate[n]!==proposed[n]);
      report.manual = !!seed || !!back.length || restored.length>0;
      report.status = alerts.length || report.manual ? "review" : "resolved";
      report.digest = resolved.hash;
      report.packages = resolved.packages.length;
      report.findings = findings.size;
      report.previousFindings = previous?.size;
      report.added = newAlerts?.length;
      introduced = newAlerts ?? [];
      rejected = introduced.length ? {lock:resolved,constraints,
        problems:alerts.filter(a=>a.ids.some(id=>introduced.includes(a.name+" "+id)))} : undefined;
      report.affected = alerts.slice(0,20).map(key);
      if (!alerts.length || triedRepair || !resolved.npmLock || alerts.length>20) break;
      triedRepair = true;
      step = "La recherche de correctifs indirects";
      const limits = await io.repair(before,resolved.npmLock,alerts,node);
      const extra = Object.entries(limits||{}).filter(([n,v])=>!Object.hasOwn(constraints,n) && !satisfies(candidate[n],v));
      if (!extra.length) break;
      constraints = {...constraints,...Object.fromEntries(extra)};
      report.reasons.push("Nouvel essai sur les parents de dépendances signalées — "+extra.map(([n])=>n).join(", ")+".");
      candidate = await input.replan(constraints);
    } catch {
      report.reasons.push(step+" n’a pas abouti. Aucun changement approuvé.");
      break;
    }
  }
  if (best && rejected && baseline && previous && !seed && Date.now()<deadline) {
    const original = best;
    const {lock,problems,constraints:limits}=rejected;
    const initialAttempts=report.attempts;
    const attemptsLeft=()=>report.attempts-initialAttempts<5 && Date.now()<deadline;
    let winner: {changes:number; pins:CatalogPin[]; findings:number} | undefined;
    let trialLock: Lock | undefined;
    const tryOption=async (versions:Versions,pins:CatalogPin[])=>{
      if (!attemptsLeft()) return;
      const signature=JSON.stringify([Object.entries(versions).sort(),undefined,pins]);
      if (seen.has(signature) || Object.keys(versions).length!==Object.keys(before).length ||
        Object.keys(before).some(n=>!Object.hasOwn(versions,n) || !valid(versions[n]) ||
          lt(versions[n],before[n]) && (n!=="@types/node" || versions[n]!==original[n]) ||
          Object.hasOwn(limits,n) && !satisfies(versions[n],limits[n]))) return;
      const changes=changedVersions(before,versions).length;
      if(!changes)return;
      seen.add(signature);
      report.attempts++;
      const next=await io.resolve(manager,node,versions,undefined,undefined,pins.length?pins:undefined);
      if ("reason" in next || pins.length && !verifyPins(lock,next,pins)) return;
      const union=new Map([...baseline,...next.packages].map(p=>[key(p),p]));
      const checked=await io.scan([...union.values()]);
      const scanned=new Map(checked.map(p=>[key(p),p]));
      if (checked.length!==union.size || [...union.keys()].some(id=>!scanned.has(id))) return;
      const current=signals(baseline.map(p=>scanned.get(key(p))!));
      if (current.size!==previous!.size || [...current].some(id=>!previous!.has(id))) return;
      const alerts=next.packages.map(p=>scanned.get(key(p))!).filter(p=>p.ids.length);
      const findings=signals(alerts);
      if ([...findings].some(id=>!current.has(id))) return;
      // Never trade security for extra updates. At equal risk keep the most
      // direct changes, preferring the solution without indirect rules.
      if (winner && (findings.size>winner.findings || findings.size===winner.findings &&
        (changes<winner.changes || changes===winner.changes && pins.length>=winner.pins.length))) return;
      winner={changes,pins,findings:findings.size};
      trialLock=next;
      best=versions;
      report.status="review";
      report.manual=true;
      report.digest=next.hash;
      report.packages=next.packages.length;
      report.findings=findings.size;
      report.added=0;
      report.affected=alerts.slice(0,20).map(key);
      report.partial={avoided:introduced,pins,attempts:0,
        held:Object.keys(original).filter(n=>original[n]!==versions[n] && versions[n]===before[n])};
    };
    try {
      const groups=implicatedRoots(lock,problems,before,original);
      const options=await indirectOptions(lock,problems,original,baseline,node,io.scan,io.catalog).catch(()=>[]);
      for(const pins of options) {
        await tryOption(original,pins).catch(()=>undefined);
        if(report.partial)break;
      }
      // A pinned parent may itself be unchanged. Only back off roots actually
      // reaching the offending packages. Re-solve peers for each restriction.
      const bounded=groups.length>5 ? [...groups.slice(0,4),groups.at(-1)!] : groups;
      for(const names of bounded) {
        if(!attemptsLeft())break;
        if(names.some(n=>Object.hasOwn(limits,n) && !satisfies(before[n],limits[n])))continue;
        try {
          const subset=await input.replan({...limits,...Object.fromEntries(names.map(n=>[n,before[n]]))});
          if (names.every(n=>subset[n]===before[n])) await tryOption(subset,[]);
        } catch { /* A refused subset does not invalidate the other options. */ }
      }
    } catch { /* An incomplete graph never authorizes a fallback. */ }
    if(report.partial){
      report.partial.attempts=report.attempts-initialAttempts;
      report.reasons.push("Alternative sans alerte OSV supplémentaire. Validation requise avant toute installation.");
      // Only the final winner enters the trial. Its lock never goes into the database.
      if(input.trial && trialLock && report.added===0) {
        try { report.partial.trials=await input.trial(best,trialLock,report.partial.pins,node); }
        catch { report.partial.trials=[{scope:"Essai isolé",status:"incomplete",message:"Essai interrompu. Aucune publication autorisée."}]; }
      }
      introduced=[];
    }
  }
  if (introduced.length) {
    report.status = "regression";
    report.reasons.push("Combinaison écartée. Signalements absents de l’inventaire initial — "+introduced.slice(0,10).join(", ")+".");
    return finish();
  }
  if (best) {
    for (const [name,v] of Object.entries(best)) {
      if (lt(v,before[name])) report.reasons.push(name+" "+before[name]+" → "+v+". Simulation de rétrogradation. Vérifier la déclaration d’origine avant tout changement.");
      else if (v!==proposed[name]) report.reasons.push(name+" "+v+" retenu au lieu de "+proposed[name]+".");
    }
  }
  return finish(best);
}
