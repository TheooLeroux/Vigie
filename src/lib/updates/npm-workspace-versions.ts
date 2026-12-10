import { createHash } from "node:crypto";
import { satisfies, valid, validRange } from "semver";

type Entry = {
  name?: string; version?: string; link?: boolean; resolved?: string;
  dependencies?: Record<string, string>; optionalDependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>; peerDependenciesMeta?: Record<string, { optional?: boolean }>;
};
type Version = { name: string; version: string };
const packageName = /^(?:@[a-z0-9._-]+\/)?[a-z0-9][a-z0-9._-]*$/i;

// Follow resolved installation locations in an npm v2/v3 lock. Only ordinary
// semver edges and repository-local workspace links are qualified here.
export function npmWorkspaceVersions(raw: string, root: string) {
  let lock;
  try { lock = JSON.parse(raw); } catch { return; }
  if (!lock || ![2, 3].includes(lock.lockfileVersion) || !root || !lock.packages?.[root]) return;
  const entries: Record<string, Entry> = lock.packages;
  const todo = [root], visited = new Set<string>();
  const all = new Map<string, Version>(), direct = new Map<string, Version>();
  while (todo.length) {
    const location = todo.pop()!;
    if (visited.has(location)) continue;
    visited.add(location);
    const entry = entries[location];
    if (!entry || typeof entry !== "object" || visited.size > 4000) return;
    const required = { ...entry.peerDependencies, ...entry.dependencies };
    for (const [name, range] of Object.entries({ ...required, ...entry.optionalDependencies })) {
      if (!packageName.test(name) || typeof range !== "string" || !validRange(range)) return;
      let parent = location, path = "";
      while (true) {
        const candidate = (parent ? parent + "/" : "") + "node_modules/" + name;
        if (!parent.endsWith("/node_modules") && parent !== "node_modules" && Object.hasOwn(entries, candidate)) { path = candidate; break; }
        if (!parent) break;
        parent = parent.split("/").slice(0, -1).join("/");
      }
      if (!path) {
        if (Object.hasOwn(entry.optionalDependencies ?? {}, name) ||
            !Object.hasOwn(entry.dependencies ?? {}, name) && entry.peerDependenciesMeta?.[name]?.optional) continue;
        return;
      }
      if (!entries[path]) return;
      if (entries[path].link) {
        const resolved = entries[path].resolved;
        if (!resolved || !/^[\w@.-]+(?:\/[\w@.-]+)*$/.test(resolved) ||
            resolved.split("/").some(part => part === "." || part === ".." || part === "node_modules") ||
            !Object.hasOwn(entries, resolved) || entries[resolved]?.name !== name) return;
        path = resolved;
      }
      const pkg = entries[path];
      if (pkg.link || pkg.name && pkg.name !== name || !pkg.version || !valid(pkg.version) || !satisfies(pkg.version, range)) return;
      const item = { name, version: pkg.version }, key = name + "@" + pkg.version;
      if (path !== root) all.set(key, item);
      if (location === root) direct.set(key, item);
      if (!visited.has(path)) todo.push(path);
    }
  }
  const sorted = (items: Map<string, Version>) => [...items.values()].sort((a, b) => a.name.localeCompare(b.name) || a.version.localeCompare(b.version));
  return { root, sha256: createHash("sha256").update(raw).digest("hex"), direct: sorted(direct), packages: sorted(all) };
}
