import { createHash } from "node:crypto";
import { gt, lt, satisfies } from "semver";
import { parse } from "yaml";
import { hostingStorage } from "../hosting-storage";
import { checkPackageVersions, packageIdentity, safeVersions } from "./advisories";
import { packageCatalog } from "./versions";
import type { Trial } from "./isolated-review";
import type { UpdateResult } from "./types";

export type Decision = NonNullable<NonNullable<UpdateResult["review"]>["decision"]>;
const split = (change: string) => change.split(/ · | → /);

export function exactLock(raw: string, changes: string[]) {
  const npm = raw.trimStart().startsWith("{");
  const lock = npm ? JSON.parse(raw) : parse(raw, {maxAliasCount:20}).importers["."];
  return changes.every(change => {
    const [name,,version] = split(change);
    const resolved = npm ? lock.packages?.["node_modules/"+name]?.version :
      (lock.dependencies?.[name] ?? lock.devDependencies?.[name])?.version?.split("(")[0];
    return !!version && resolved === version;
  });
}

export async function screened(changes: string[]) {
  const items = changes.map(change => {
    const [name,,version] = split(change);
    return {name,version};
  });
  const clean = await checkPackageVersions(items);
  return changes.filter((_,i)=>clean.has(packageIdentity(items[i])));
}

export async function intermediate(change: string, range: string, node: string) {
  const [name,before,after] = split(change);
  const versions = (await packageCatalog(name)).filter(v=>gt(v.version,before) && lt(v.version,after) &&
    satisfies(v.version,range) && (!v.engines?.node || satisfies(node,v.engines.node)));
  const [best] = await safeVersions(name,versions.slice(0,20));
  return best && name+" · "+before+" → "+best.version;
}

// Try a consumer and the peer it now requires together before cutting either out.
export async function peerGroups(group:string[], catalog=packageCatalog) {
  if (group.length<3 || group.length>16) return [];
  const parsed=group.map(split);
  const pairs=new Map<string,string[]>();
  for (const change of group) pairs.set(change,[change]);
  for (let i=0;i<group.length;i+=4) {
    const peers=await Promise.all(parsed.slice(i,i+4).map(async ([name,,version])=>{
      try { return (await catalog(name)).find(v=>v.version===version)?.peerDependencies; }
      catch { return undefined; }
    }));
    for (const [k,ranges] of peers.entries()) {
      for (const [peer,range] of Object.entries(ranges || {})) {
        const index=parsed.findIndex(([name,before,after])=>name===peer && !satisfies(before,range) && satisfies(after,range));
        if (index<0 || index===k+i) continue;
        const joined=[...new Set([...pairs.get(group[i+k])!,...pairs.get(group[index])!])];
        for (const item of joined) pairs.set(item,joined);
      }
    }
  }
  const clusters=[...new Set(pairs.values())].sort((a,b)=>b.length-a.length);
  if (clusters.length<2 || clusters[0].length===1) return [];
  const singles=clusters.filter(g=>g.length===1).flat();
  return [...clusters.filter(g=>g.length>1),...(singles.length?[singles]:[])];
}

// Grow one verified set. Never take the union of two independent successes.
export async function chooseTrials(offers: string[], allowed: string[], conservative: string[],
  attempt: (candidate:string[])=>Promise<Trial>, fallback: (change:string)=>Promise<string|undefined>,
  budget=8, until=Infinity, cluster?:(group:string[])=>Promise<string[][]>): Promise<Decision> {
  const decision: Decision = {selected:[],deferred:[],attempts:0,limited:false};
  const reasons = new Map<string,string>();
  const seen = new Map<string,Trial>();
  const room = () => decision.attempts < budget && Date.now() < until;
  const test = async (group:string[]) => {
    const candidate = [...decision.selected,...group];
    const key = JSON.stringify([...candidate].sort());
    let result = seen.get(key);
    if (!result) {
      if (!room()) { decision.limited=true; return false; }
      decision.attempts++;
      result = await attempt(candidate);
      seen.set(key,result);
    }
    if (result.status==="passed") {
      decision.selected=candidate;
      return true;
    }
    for (const change of group) reasons.set(change,(group.length===1 ? "Ajout isolé" : "Lot de "+group.length)+" · "+result.message);
    return false;
  };
  if (allowed.length && !await test(allowed)) {
    const small=allowed.filter(c=>conservative.includes(c));
    const other=allowed.filter(c=>!small.includes(c));
    const linked=cluster && room() ? await cluster(other) : [];
    const groups = [small,...(linked.length ? linked : [other])].filter(g=>g.length);
    while (groups.length) {
      const group = groups.shift()!;
      if (!room()) { decision.limited=true; break; }
      if (await test(group)) continue;
      if (group.length>1) {
        const half=Math.ceil(group.length/2);
        groups.push(group.slice(0,half),group.slice(half));
      } else {
        const change=group[0];
        const alternative=await fallback(change).catch(()=>undefined);
        if (alternative) await test([alternative]);
      }
    }
  }
  for (const change of offers) if (!decision.selected.includes(change)) {
    decision.deferred.push({change,reason:reasons.get(change) ?? (allowed.includes(change)
      ? "Essai supplémentaire requis." : "Contrainte du manifeste ou contrôle des alertes non satisfait.")});
  }
  return decision;
}

export const trialKey = (inputs: unknown[]) => "offline-trial:v1:"+createHash("sha256").update(JSON.stringify(inputs)).digest("hex");
export async function reuseTrial(key:string, run:()=>Promise<string>, validate:(raw:string)=>Trial,
  db = hostingStorage) {
  try {
    const hit = await (await db()).prepare("SELECT data FROM wordpress_catalog WHERE cache_key=? AND expires_at>?")
      .get(key,new Date().toISOString()) as {data:string}|undefined;
    if (hit?.data) {
      const trial = validate(hit.data);
      if (trial.status==="passed") return {...trial,message:trial.message+" Essai identique réutilisé (moins de 24 h)."};
    }
  } catch { /* No valid proof. Run the tests again. */ }
  const raw=await run();
  const result=validate(raw);
  if (result.status==="passed") {
    try {
      await (await db()).prepare("INSERT INTO wordpress_catalog(cache_key,data,expires_at) VALUES(?,?,?) ON CONFLICT(cache_key) DO UPDATE SET data=excluded.data,expires_at=excluded.expires_at")
        .run(key,raw,new Date(Date.now()+86400000).toISOString());
    } catch { /* The current trial remains valid even when persistence fails. */ }
  }
  return result;
}
