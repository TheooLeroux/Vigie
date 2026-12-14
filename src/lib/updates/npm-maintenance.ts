import { valid } from "semver";
import type { DeprecatedPackage } from "../automatic-control-state";

type Entry = { name?: string; version?: string; deprecated?: unknown; link?: boolean };
type Manifest = { dependencies?: Record<string, unknown>; devDependencies?: Record<string, unknown>; optionalDependencies?: Record<string, unknown> };
const packageName = /^(?:@[a-z0-9._-]+\/)?[a-z0-9._-]+$/i;

function entries(lock: string): Record<string, Entry> {
  if (!lock) return {};
  const parsed = JSON.parse(lock);
  return [2, 3].includes(parsed?.lockfileVersion) && parsed.packages &&
    typeof parsed.packages === "object" && !Array.isArray(parsed.packages) ? parsed.packages : {};
}

// A hoisted transitive copy can share the name of a direct dependency.
// Only the root resolution sets the minimum version for an npm application.
export function npmDirectVersions(manifest: Manifest, lock: string | Record<string, Entry>) {
  const packages = typeof lock === "string" ? entries(lock) : lock;
  const names = Object.keys({ ...manifest.dependencies, ...manifest.devDependencies, ...manifest.optionalDependencies });
  const result: Record<string, string> = Object.create(null);
  for (const name of names) {
    const item = packages["node_modules/" + name];
    if (!packageName.test(name) || !item || item.link || (item.name && item.name !== name)) continue;
    if (typeof item.version === "string" && valid(item.version)) result[name] = item.version;
  }
  return result;
}

// Never relay arbitrary deprecation messages, URLs or package scripts.
export function npmLockReport(manifest: Manifest, lock: string, inventory: { name: string; version?: string }[]) {
  const verified = new Set(inventory.map(p => p.name + "@" + p.version));
  const packages = entries(lock);
  const direct = npmDirectVersions(manifest, packages);
  const found = new Map<string, DeprecatedPackage>();
  for (const [path, entry] of Object.entries(packages)) {
    if (!path.startsWith("node_modules/") || !entry || entry.link ||
        typeof entry.deprecated !== "string" || !entry.deprecated.trim()) continue;
    const name = path.slice(path.lastIndexOf("node_modules/") + "node_modules/".length);
    const version = entry.version;
    if (name.length > 214 || !packageName.test(name) || (entry.name && entry.name !== name) ||
        typeof version !== "string" || !valid(version) || !verified.has(name + "@" + version)) continue;
    found.set(name + "@" + version, { name, version, kind: direct[name] === version ? "direct" : "indirect" });
  }
  return { direct, deprecated: [...found.values()] };
}
