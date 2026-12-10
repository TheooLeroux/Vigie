import { gt, major, satisfies, valid } from "semver";
import { safeVersions } from "./advisories";
import { npmGraph } from "./remediation";
import { packageCatalog, stableVersion } from "./versions";
import type { Alert, Files } from "./npm-proposal";

export type ScopedOverride = { from: string; to: string; parents: string[] };

function selectorName(selector: string) {
  const at = selector.indexOf("@", 1);
  return at < 0 ? selector : selector.slice(0, at);
}

// Keep the developer's rule for the child even when it uses a version selector.
function mentionsChild(rules: Record<string, unknown>, child: string): boolean {
  return Object.entries(rules).some(
    ([key, value]) =>
      selectorName(key) === selectorName(child) ||
      (!!value && typeof value === "object" && mentionsChild(value as Record<string, unknown>, child))
  );
}

export function pinnedParents(files: Files, child: string, from: string) {
  const graph = npmGraph(files.lock);
  const rules = JSON.parse(files.manifest).overrides || {};
  const result = new Set<string>();
  for (const [path, node] of graph.nodes) {
    if (!path || !stableVersion(node.version)) continue;
    const parent = path.split("node_modules/").at(-1)!;
    if (node.name && node.name !== parent) continue;
    const declared = node.optionalDependencies?.[child] ?? node.dependencies?.[child];
    if (!declared || valid(declared) !== from) continue;
    const target = graph.nodes.get(graph.resolve(path, child) || "");
    if (target?.version !== from || (target.name && target.name !== child)) continue;
    const version = node.version;
    const selector = parent + "@" + version;
    const conflict = Object.entries(rules).some(([key, value]) => {
      if (selectorName(key) === child) return true;
      if (selectorName(key) !== parent) return false;
      if (key !== selector) return key === parent || satisfies(version, key.slice(parent.length + 1));
      return !value || typeof value !== "object" || mentionsChild(value as Record<string, unknown>, child);
    });
    if (!conflict) result.add(selector);
  }
  return [...result].sort();
}

export function scopedLockMatches(before: string, after: string, child: string, rule: ScopedOverride) {
  const original = npmGraph(before);
  const candidate = npmGraph(after);
  const verified = new Set<string>();
  for (const [path, entry] of candidate.nodes) {
    const parent = path.split("node_modules/").at(-1) + "@" + entry.version;
    if (rule.parents.includes(parent)) {
      if (candidate.nodes.get(candidate.resolve(path, child) || "")?.version !== rule.to) return false;
      verified.add(parent);
    }
  }
  // npm may hoist packages or apply an inherited override further down the tree.
  for (const [path, entry] of original.nodes) {
    if (!entry.dependencies?.[child] && !entry.optionalDependencies?.[child] && !entry.peerDependencies?.[child])
      continue;
    const previous = original.nodes.get(original.resolve(path, child) || "")?.version;
    if (!previous || previous === rule.from || !candidate.nodes.has(path)) continue;
    if (candidate.nodes.get(candidate.resolve(path, child) || "")?.version !== previous) return false;
  }
  return verified.size === rule.parents.length;
}

export async function scopedCandidates(files: Files, child: string, alerts: Alert[], node: string) {
  const requests: [string, ScopedOverride][] = [];
  const versions = new Set(alerts.filter((a) => a.name === child).flatMap((a) => a.affectedVersions || []));
  for (const from of versions) {
    if (!stableVersion(from)) continue;
    const parents = pinnedParents(files, child, from);
    if (!parents.length) continue;
    const candidates = (await packageCatalog(child)).filter(
      (item) =>
        major(item.version) === major(from) &&
        gt(item.version, from) &&
        (!item.engines?.node || satisfies(node, item.engines.node))
    );
    for (const { version: to } of await safeVersions(child, candidates)) requests.push([child, { from, to, parents }]);
  }
  return requests;
}
