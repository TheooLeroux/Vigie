import { gt, major, satisfies, valid } from "semver";
import { parse } from "yaml";
import { npmGraph } from "./remediation";
import { packageCatalog, stableVersion } from "./versions";
import type { PackageIdentity, packageAdvisories } from "./advisories";
import type { Resolution, Versions } from "./catalog-lock";
import type { CatalogPin } from "./types";

type Lock = Exclude<Resolution,{reason:string}>;
type Edge = { parent:string; child:string; version:string; path:string; target:string };
type Graph = { edges:Edge[]; roots:Map<string,string> };

// Locations, rather than package names, distinguish nested npm copies and
// pnpm snapshots with different peer contexts. Never traverse a peer as a
// regular dependency for the purpose of overriding it.
function graph(lock:Lock):Graph {
  const edges:Edge[] = [], roots = new Map<string,string>();
  if (lock.npmLock) {
    const tree = npmGraph(lock.npmLock);
    for (const [path,entry] of tree.nodes) {
      for (const edge of tree.edges(path)) {
        const to = tree.nodes.get(edge.target);
        if (!to?.version || to.name && to.name!==edge.name) continue;
        if (!path) { roots.set(edge.target,edge.name); continue; }
        const name = path.split("node_modules/").at(-1)!;
        if (entry.name && entry.name!==name || !entry.version) continue;
        edges.push({path,target:edge.target,parent:name+"@"+entry.version,child:edge.name,version:to.version});
      }
    }
  } else if (lock.pnpmLock) {
    const data=parse(lock.pnpmLock,{maxAliasCount:20,uniqueKeys:true});
    for(const [name,dep] of Object.entries(data.importers["."].dependencies) as [string,{version:string}][])
      roots.set(name+"@"+dep.version,name);
    for (const [path,snapshot] of Object.entries(data.snapshots) as [string,{dependencies?:Versions;optionalDependencies?:Versions}][]) {
      const parent=path.split("(")[0];
      if (!data.packages[parent]) continue;
      for(const [child,ref] of Object.entries({...snapshot.dependencies,...snapshot.optionalDependencies})) {
        const target=child+"@"+ref, version=ref.split("(")[0];
        if (!valid(version) || !data.packages[child+"@"+version] || !data.snapshots[target]) continue;
        edges.push({path,target,parent,child,version});
      }
    }
  }
  return {edges,roots};
}

// A newly resolved parent can invalidate an exact selector. Rebind only if the
// old parent is entirely absent and the exact affected child is still present.
export function movedSelectors(lock:Lock,pins:CatalogPin[]){
  if(!lock.npmLock || !pins.length)return;
  const {edges}=graph(lock);
  const updated:CatalogPin[]=[];
  for(const pin of pins){
    const split=pin.parent.lastIndexOf("@"),name=pin.parent.slice(0,split),from=pin.parent.slice(split+1);
    const matches=lock.packages.filter(p=>p.name===name);
    if(matches.length!==1 || !gt(matches[0].version,from) || major(matches[0].version)!==major(from))return;
    const parent=name+"@"+matches[0].version;
    const children=edges.filter(e=>e.parent===parent && e.child===pin.child);
    if(!children.length || children.some(e=>e.version!==pin.from))return;
    updated.push({...pin,parent});
  }
  return updated;
}

export function verifyPins(original:Lock, candidate:Lock, pins:CatalogPin[]) {
  const before=graph(original), after=graph(candidate);
  for (const {parent,child,from,to} of pins) {
    const matches=(e:Edge)=>e.parent===parent && e.child===child;
    const left=before.edges.filter(matches), right=after.edges.filter(matches);
    if (!left.length || !right.length || left.some(e=>e.version!==from) || right.some(e=>e.version!==to) ||
        !candidate.packages.some(p=>p.name===child && p.version===to)) return false;
  }
  // An inherited npm override must not silently affect a different parent.
  const untouched=(g:Graph)=>[...new Set(g.edges.filter(e=>pins.some(p=>p.child===e.child) &&
    !pins.some(p=>p.child===e.child && p.parent===e.parent)).map(e=>e.parent+">"+e.child+"@"+e.version))].sort();
  return JSON.stringify(untouched(before))===JSON.stringify(untouched(after));
}

export function implicatedRoots(lock:Lock, problems:PackageIdentity[], before:Versions, current:Versions) {
  const {edges,roots}=graph(lock);
  const incoming=new Map<string,string[]>();
  for (const e of edges) {
    if (!incoming.has(e.target)) incoming.set(e.target,[]);
    incoming.get(e.target)!.push(e.path);
  }
  const sets:string[][]=[];
  for(const item of problems) {
    const changed=new Set<string>();
    const queue=edges.filter(e=>e.child===item.name && e.version===item.version).map(e=>e.target);
    if (Object.hasOwn(current,item.name) && current[item.name]===item.version && current[item.name]!==before[item.name]) changed.add(item.name);
    const visited=new Set<string>();
    while(queue.length) {
      const path=queue.pop()!;
      if(visited.has(path))continue;
      visited.add(path);
      const root=roots.get(path);
      if(root && before[root]!==current[root]) changed.add(root);
      for(const other of incoming.get(path)??[]) queue.push(other);
    }
    if(changed.size) sets.push([...changed].sort());
  }
  const all=[...new Set(sets.flat())].sort();
  const groups=new Set([...sets.flatMap(s=>s.map(n=>[n])),...sets].map(s=>s.join(" ")));
  if(all.length){
    groups.delete(all.join(" "));
    groups.add(all.join(" "));
  }
  return [...groups].map(s=>s.split(" "));
}

// Only propose a stable release on the same major, never a global override.
// Prefer the highest safe release, then try the already observed one if needed.
export async function indirectOptions(lock:Lock, problems:PackageIdentity[], direct:Versions,
  inventory:PackageIdentity[], node:string, scan:typeof packageAdvisories, catalog=packageCatalog) {
  if (!problems.length || problems.length>6) return [];
  const {edges}=graph(lock);
  const preferred:CatalogPin[]=[], observed:CatalogPin[]=[];
  for(const {name:child,version:from} of problems) {
    if (Object.hasOwn(direct,child) || !stableVersion(from)) return [];
    const parents=[...new Set(edges.filter(e=>e.child===child && e.version===from).map(e=>e.parent))].sort();
    if (!parents.length || parents.length+preferred.length>12 ||
        edges.some(e=>parents.includes(e.parent) && e.child===child && e.version!==from)) return [];
    const releases=(await catalog(child)).filter(p=>stableVersion(p.version) && valid(p.version) &&
      major(p.version)===major(from) && gt(p.version,from) && !p.deprecated &&
      (!p.engines?.node || satisfies(node,p.engines.node)));
    const existing=new Set(inventory.filter(i=>i.name===child).map(i=>i.version));
    const pool=releases.filter((p,i)=>i<48 || existing.has(p.version)).slice(0,64);
    if(!pool.length)return [];
    const checked=await scan(pool.map(p=>({name:child,version:p.version})));
    const safe=pool.filter(p=>checked.some(i=>i.name===child && i.version===p.version && !i.ids.length));
    if (!safe.length) return [];
    const fallback=safe.find(p=>existing.has(p.version)) ?? safe[0];
    for(const parent of parents) {
      preferred.push({parent,child,from,to:safe[0].version});
      observed.push({parent,child,from,to:fallback.version});
    }
  }
  return JSON.stringify(preferred)===JSON.stringify(observed) ? [preferred] : [preferred,observed];
}
