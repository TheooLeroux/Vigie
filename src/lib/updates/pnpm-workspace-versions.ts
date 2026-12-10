import { createHash } from "node:crypto";
import { posix } from "node:path";
import { valid } from "semver";
import { parse } from "yaml";
import { pnpmImporterCovers } from "./workspace-monitor";

type Version = { name: string; version: string };
type Manifest = {
  name?: string; version?: string;
  dependencies?: Record<string, string>; devDependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>; peerDependencies?: Record<string, string>;
};
type Edges = Record<string, string | { specifier: string; version: string }>;
type Node = { dependencies?: Edges; optionalDependencies?: Edges };

const registryId = /^((?:@[a-z0-9._-]+\/)?[a-z0-9._-]+)@([^(@]+)(?:\(.*\))?$/i;
const sorted = (versions: Map<string, Version>) => [...versions.values()].sort((a, b) => a.name.localeCompare(b.name) || a.version.localeCompare(b.version));

export async function pnpmWorkspaceVersions(raw: string, root: string, manifest: Manifest, readManifest: (directory: string) => Promise<Manifest | undefined>) {
  let lock;
  try { lock = parse(raw, { maxAliasCount: 50, uniqueKeys: true }); } catch { return; }
  const format = String(lock?.lockfileVersion);
  if (!["9.0", "6.0"].includes(format)) return;
  const importers = lock.importers;
  const snapshots = format === "9.0" ? lock.snapshots : lock.packages;
  if (!importers || !Object.hasOwn(importers, root) || !pnpmImporterCovers(importers[root], manifest)) return;

  const packages = new Map<string, Version>(), direct = new Map<string, Version>();
  const visited = new Set<string>(), manifests = new Map<string, Manifest>([[root, manifest]]);
  const pending: { node: Node; importer?: string }[] = [{ node: importers[root], importer: root }];
  while (pending.length) {
    const { node, importer } = pending.pop()!;
    for (const section of [node.dependencies, node.optionalDependencies]) {
      if (section === undefined) continue;
      if (!section || typeof section !== "object" || Array.isArray(section)) return;
      for (const [alias, entry] of Object.entries(section)) {
        if (importer) {
          const owner = manifests.get(importer)!;
          if (![owner.dependencies, owner.optionalDependencies, owner.peerDependencies].some(deps => deps && Object.hasOwn(deps, alias))) return;
        }
        const ref = typeof entry === "string" ? entry : entry?.version;
        if (typeof ref !== "string") return;
        let item: Version;
        if (ref.startsWith("link:")) {
          if (!importer || !/^[\w@./-]+$/.test(ref.slice(5)) || posix.isAbsolute(ref.slice(5))) return;
          const path = posix.join(importer, ref.slice(5));
          if (path === ".." || path.startsWith("../") || !Object.hasOwn(importers, path)) return;
          let linked = manifests.get(path);
          if (!linked) {
            if (manifests.size >= 100) return;
            linked = await readManifest(path);
            if (!linked || !pnpmImporterCovers(importers[path], linked)) return;
            manifests.set(path, linked);
            pending.push({ node: importers[path], importer: path });
          }
          if (typeof linked.name !== "string" || !registryId.test(linked.name + "@0.0.0") || typeof linked.version !== "string" || !valid(linked.version)) return;
          if (path === root) continue;
          item = { name: linked.name, version: linked.version };
        } else {
          const prefix = format === "6.0" ? "/" : "";
          const entryKey = prefix + alias + "@" + ref;
          if (!snapshots) return;
          // Traverse the exact peer-qualified snapshot, even when another
          // context of the same name/version has already been reported.
          const key = Object.hasOwn(snapshots, entryKey) ? entryKey : prefix + ref.replace(/^\//, "");
          if (!Object.hasOwn(snapshots, key)) return;
          const match = registryId.exec(key.slice(prefix.length));
          if (!match || !valid(match[2]) || !snapshots[key] || typeof snapshots[key] !== "object" || Array.isArray(snapshots[key])) return;
          item = { name: match[1], version: match[2] };
          if (format === "9.0" && (!lock.packages || !Object.hasOwn(lock.packages, item.name + "@" + item.version))) return;
          if (!visited.has(key)) {
            visited.add(key);
            pending.push({ node: snapshots[key] });
          }
        }
        const id = item.name + "@" + item.version;
        packages.set(id, item);
        if (importer === root) direct.set(id, item);
      }
    }
  }
  return { root, sha256: createHash("sha256").update(raw).digest("hex"), direct: sorted(direct), packages: sorted(packages) };
}
