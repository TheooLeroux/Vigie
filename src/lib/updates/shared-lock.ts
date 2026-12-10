import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { parse } from "yaml";
import { valid } from "semver";
import { hostingStorage, readCatalogReports } from "../hosting-storage";
import { workspaceLockCovers } from "./workspace-monitor";

export type SharedLock = {
  deployment: string; commit: string; repository: string; serviceRoot: string; manager: "npm" | "pnpm"; member: string; name: string;
  members: string[]; lockHash: string; node: string; pnpm?: string;
};
export const lockNameFor = (manager: SharedLock["manager"]) => manager === "npm" ? "package-lock.json" : "pnpm-lock.yaml";
export const workspacePath = (path: string) => /^[\w-]+(?:\/[\w.-]+)+$/.test(path) && path.split("/").every(p => p !== "." && p !== ".." && p !== "node_modules");
export const lockHash = (raw: string) => createHash("sha256").update(raw).digest("hex");

export async function inspectSharedLock(dir: string, names: string[], manager: SharedLock["manager"], selector: string, byName: boolean) {
  const root = JSON.parse(await readFile(join(dir, "package.json"), "utf8"));
  const lockName = lockNameFor(manager);
  const raw = await readFile(join(dir, lockName), "utf8");
  const lock = manager === "npm" ? JSON.parse(raw) : parse(raw);
  const workspace = manager === "npm" ? root.workspaces : parse(await readFile(join(dir,"pnpm-workspace.yaml"),"utf8"))?.packages;
  if (!Array.isArray(workspace) || !workspace.length || !workspace.every(p => typeof p === "string" && /^[\w-]+(?:\/[\w-]+)*\/(?:\*|[\w-]+)$/.test(p)))
    throw new Error("Les déclarations de membres du workspace ne sont pas reconnues.");
  if (manager === "npm" ? ![2,3].includes(lock.lockfileVersion) || !lock.packages?.[""] : !lock.importers?.["."])
    throw new Error("Le verrou ne décrit pas la racine du workspace.");
  function assertManifest(path: string, pkg: Record<string,any>) {
    const rootKey = path || (manager === "pnpm" ? "." : "");
    const entry = manager === "npm" ? lock.packages[rootKey] : lock.importers[rootKey];
    if (!entry || !workspaceLockCovers(lockName,raw,rootKey,pkg,root) || ["dependencies","devDependencies","optionalDependencies"].some(section =>
      Object.keys(entry[section] || {}).some(n => !Object.hasOwn(pkg[section] || {},n)))) throw new Error("Manifeste différent du verrou : " + (path || "."));
  }
  assertManifest("",root);
  const members = Object.keys(manager === "npm" ? lock.packages : lock.importers).filter(k => k && k !== "." && !k.split("/").includes("node_modules")).sort();
  const declared = names.filter(f => f.endsWith("/package.json")).map(f => f.slice(0,-13)).filter(p =>
    workspace.some(pattern => pattern.endsWith("/*") ? p.slice(0,p.lastIndexOf("/")) === pattern.slice(0,-2) : p === pattern)).sort();
  if (!members.length || members.length > 100 || members.some(p => !workspacePath(p)) || JSON.stringify(members) !== JSON.stringify(declared))
    throw new Error("Les membres du verrou et les manifestes de la révision diffèrent.");
  let member: string | undefined, name: string | undefined;
  const seen = new Set<string>();
  for (const path of members) {
    const pkg = JSON.parse(await readFile(join(dir, path, "package.json"), "utf8"));
    assertManifest(path,pkg);
    if (typeof pkg.name !== "string" || seen.has(pkg.name)) throw new Error("Nom de membre absent ou dupliqué : " + path);
    seen.add(pkg.name);
    if ((byName ? pkg.name : path) !== selector) continue;
    if (!/^(?:@[\w.-]+\/)?[a-z0-9][\w.-]*$/.test(pkg.name) || !pkg.scripts?.[manager === "npm" ? "vercel-build" : "build"])
      throw new Error("Le script de construction du membre déployé est absent.");
    member = path; name = pkg.name;
  }
  if (!member || !name) throw new Error("Le membre déployé est absent du verrou partagé.");
  const pnpm = manager === "pnpm" ? root.packageManager?.match(/^pnpm@(\d+\.\d+\.\d+)(?:\+.*)?$/)?.[1] : undefined;
  if (manager === "pnpm" && !valid(pnpm)) throw new Error("La version de pnpm du workspace doit être explicite.");
  return { manager, member, name, members, pnpm, lockHash: lockHash(raw) };
}

const key = (id: string, deployment: string) => "dependency:shared-lock:v1:" + id + ":" + deployment;
export async function saveSharedLock(id: string, profile: SharedLock) {
  const db = await hostingStorage();
  const data = JSON.stringify(profile), expiry = "9999-12-31T23:59:59Z";
  await db.prepare("INSERT INTO wordpress_catalog(cache_key,data,expires_at) VALUES(?,?,?),(?,?,?) ON CONFLICT(cache_key) DO UPDATE SET data=excluded.data,expires_at=excluded.expires_at")
    .run(key(id,profile.deployment),data,expiry,key(id,"qualified"),data,expiry);
}
export async function sharedLocks(ids: { id: string; deployment: string }[]) {
  const rows = await readCatalogReports<SharedLock>(ids.flatMap(t => [key(t.id,t.deployment),key(t.id,"qualified")]));
  return { exact: new Map(ids.map(t => [t.id,rows.get(key(t.id,t.deployment))])), previous: new Map(ids.map(t => [t.id,rows.get(key(t.id,"qualified"))])) };
}
