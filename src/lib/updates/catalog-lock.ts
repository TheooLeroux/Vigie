import { createHash } from "node:crypto";
import { parse } from "yaml";
import { valid, validRange, satisfies, gt, major } from "semver";
import type { CatalogPin } from "./types";
import { publicLock } from "./isolated-review";
import { npmPeerConflicts, runCommand } from "./process";
import { stableVersion } from "./versions";
import type { PackageIdentity } from "./advisories";

export type Manager = "npm" | "pnpm";
export type Versions = Record<string, string>;
type Conflict = { name: string; range?: string };
export type Resolution = { packages: PackageIdentity[]; hash: string; npmLock?: string; pnpmLock?: string } |
  { reason: string; conflicts: Conflict[]; implicit?: string[] };
const namePattern = /^(?:@[a-z0-9][\w.-]*\/)?[a-z0-9][\w.-]*$/i;
const isPackage = (name: string) => name.length <= 214 && namePattern.test(name) && !Object.hasOwn(Object.prototype, name);

export function catalogManifest(versions: Versions) {
  const entries = Object.entries(versions);
  if (!entries.length || entries.length > 250 ||
      entries.some(([name, version]) => !isPackage(name) || !stableVersion(version) || !valid(version))) throw new Error("Catalogue non vérifié");
  return JSON.stringify({ private: true, name: "vigie-catalog-check", version: "1.0.0", dependencies: versions });
}

// A lock computed from the observed direct inventory is only a simulation.
// Reject incomplete roots, renamed packages, foreign registries and loose inputs.
export function readCatalogLock(raw: string, manager: Manager, versions: Versions): Resolution {
  catalogManifest(versions);
  if (!publicLock(raw)) throw new Error("Provenance du verrou non confirmée");
  const pnpm = manager === "pnpm";
  const lock = pnpm ? parse(raw, { maxAliasCount: 20, uniqueKeys: true }) : JSON.parse(raw);
  const root = pnpm ? lock.importers?.["."] : lock.packages?.[""];
  if (!root?.dependencies || Object.keys(root.dependencies).length !== Object.keys(versions).length ||
      Object.keys(root.devDependencies || {}).length || Object.keys(root.optionalDependencies || {}).length) throw new Error("Racine différente");
  for (const [name, version] of Object.entries(versions)) {
    const declared = root.dependencies[name];
    const actual = pnpm ? declared?.version?.split("(")[0] : lock.packages["node_modules/" + name]?.version;
    if ((pnpm ? declared?.specifier : declared) !== version || actual !== version) throw new Error("Version directe différente");
  }
  const packages = new Map<string, PackageIdentity>();
  for (const [location, value] of Object.entries(lock.packages) as [string, { name?:string; version?:string; link?:boolean; integrity?:string; resolved?:string; inBundle?:boolean }][]) {
    if (!location && !pnpm) continue;
    const split = location.lastIndexOf("@");
    const name = pnpm ? location.slice(0, split) : value.name || location.split("node_modules/").at(-1)!;
    const version = pnpm ? location.slice(split + 1) : value.version;
    if (!isPackage(name) || !version || !valid(version) || value.link ||
        !pnpm && (!location.startsWith("node_modules/") || !value.inBundle && (!value.resolved || !value.integrity))) throw new Error("Inventaire non vérifiable");
    packages.set(name + "@" + version, { name, version });
  }
  if (packages.size > 15000 || Object.entries(versions).some(([name, v]) => !packages.has(name + "@" + v))) throw new Error("Inventaire incomplet");
  return { packages: [...packages.values()], hash: createHash("sha256").update(raw).digest("hex"), ...(pnpm ? {pnpmLock:raw} : {npmLock:raw}) };
}

// Exact parent selectors only. Neither manager receives global overrides.
export function pinnedInput(manager:Manager, versions:Versions, pins:CatalogPin[]) {
  const manifest = JSON.parse(catalogManifest(versions));
  const npm:Record<string,Versions> = {}, pnpm:Versions = {};
  if (!pins.length || pins.length>12) throw new Error("Nombre de règles incorrect.");
  for (const {parent,child,from,to} of pins) {
    const split = parent.lastIndexOf("@"), version = parent.slice(split+1);
    if (split<1 || !isPackage(parent.slice(0,split)) || !isPackage(child) || Object.hasOwn(versions,child) ||
        ![version,from,to].every(v=>stableVersion(v)&&!!valid(v)) || !gt(to,from) || major(to)!==major(from) ||
        Object.hasOwn(pnpm,parent+">"+child)) throw new Error("Règle indirecte invalide.");
    (npm[parent]??={})[child]=to;
    pnpm[parent+">"+child]=to;
  }
  return manager==="npm" ? JSON.stringify({...manifest,overrides:npm}) :
    JSON.stringify({overrides:pnpm})+"\n"+JSON.stringify(manifest);
}

export function catalogConflict(raw: string, versions: Versions): Extract<Resolution, {reason:string}> | undefined {
  const clean = raw.replace(/\u001b\[[0-9;]*m/g, "");
  if (!/\b(?:ERESOLVE|ERR_PNPM_PEER_DEP_ISSUES)\b/.test(clean)) return;
  const conflicts = new Map<string,Conflict>();
  const reasons = new Set<string>();
  const peers = npmPeerConflicts(clean);
  for (const {peer,range,consumer,version} of peers) {
    if (Object.hasOwn(versions,peer) && !satisfies(versions[peer],range)) {
      conflicts.set(peer, { name:peer, range });
      reasons.add(consumer+" "+version+" exige "+peer+" "+range+".");
    }
  }
  for (const match of clean.matchAll(/unmet peer ((?:@[\w.-]+\/)?[\w.-]+)(?:@"?([0-9xXvV.*^~<>=| +\-]{1,160}))?/gi)) {
    const name = match[1];
    if (!Object.hasOwn(versions,name)) continue;
    const range = match[2]?.trim();
    conflicts.set(name,{name,...(range && validRange(range) ? {range} : {})});
    reasons.add("Contrainte de pair non satisfaite pour "+name+" "+versions[name]+".");
  }
  // npm often ends with a chain of optional consumers. They provide context,
  // not the version constraint that caused the resolver to stop.
  if (!reasons.size) {
    const required = npmPeerConflicts(clean.replace(/^.*\bpeerOptional\s+.*$/gm,""));
    const last = required.findLast(p=>validRange(p.range)!=="*" && !Object.hasOwn(versions,p.peer));
    if (last) reasons.add(last.consumer+" "+last.version+" exige "+last.peer+" "+last.range+".");
  }
  const implicit = [...new Set(peers.map(p=>p.peer).filter(n=>isPackage(n) && !Object.hasOwn(versions,n)))];
  return { conflicts:[...conflicts.values()], implicit, reason:[...reasons].slice(0,2).join(" ") || "Conflit de dépendances homologues lors de la résolution stricte." };
}

// No source tree, configuration file, credentials, hooks or writable host mount.
// Only exact, public package coordinates enter the disposable container.
export async function resolveCatalogLock(manager: Manager, node: string, versions: Versions, execute = runCommand, seed?: Versions, pins?: CatalogPin[]): Promise<Resolution> {
  let input = catalogManifest(versions);
  if (!stableVersion(node) || !valid(node)) throw new Error("Moteur non confirmé");
  const npm = "npm install --package-lock-only --ignore-scripts --strict-peer-deps --engine-strict --no-audit --no-fund";
  const pnpm = "npx --yes --ignore-scripts --package=pnpm@11.25.0 -- pnpm install --lockfile-only --ignore-scripts --no-frozen-lockfile --strict-peer-dependencies --config.engine-strict=true";
  // Give npm a starting lock with the observed implicit peers. Resolve again
  // with the original roots and no overrides. Never reuse the first output.
  let prepare = "";
  if (pins) {
    if (seed) throw new Error("Hypothèses incompatibles.");
    input = pinnedInput(manager,versions,pins);
    if (manager==="pnpm") prepare = 'IFS= read -r config && printf "%s" "$config" >pnpm-workspace.yaml && ';
  }
  if (seed) {
    if (manager!=="npm" || Object.keys(seed).some(n=>Object.hasOwn(versions,n))) throw new Error("Amorce invalide");
    input = catalogManifest({...versions,...seed})+"\n"+input;
    prepare = 'IFS= read -r first && printf "%s" "$first" >package.json && '+npm+' </dev/null >&2 && ';
  }
  const command = "mkdir /tmp/plan && cd /tmp/plan && "+prepare+"cat >package.json && " +
    (manager === "pnpm" ? pnpm+" >&2 && cat pnpm-lock.yaml" : npm+" >&2 && cat package-lock.json");
  let refusal: ReturnType<typeof catalogConflict>;
  try {
    const raw = await execute("docker", ["run","--rm","--init","-i","--read-only","--cap-drop=ALL","--security-opt=no-new-privileges",
      "--pids-limit=256","--cpus=2","--memory=3g","--user=node","--tmpfs","/tmp:rw,exec,size=2g",
      "-e","HOME=/tmp","-e","CI=true","-e","npm_config_ignore_scripts=true","-e","npm_config_registry=https://registry.npmjs.org",
      "node:"+node+"-bookworm","sh","-ec",command], {
      input, timeout:180000, failureDiagnostic(lines) {
        refusal = catalogConflict([...lines].reverse().join("\n"),{...versions,...seed});
        return refusal?.reason;
      }
    });
    return readCatalogLock(raw,manager,versions);
  } catch (error) {
    if (refusal) return refusal;
    throw error;
  }
}
