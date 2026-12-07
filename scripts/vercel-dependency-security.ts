import { readFileSync, writeFileSync } from "node:fs";
import { satisfies, validRange } from "semver";
import { safeVersions } from "../src/lib/updates/advisories";
import { packageCatalog, stableVersion } from "../src/lib/updates/versions";
import { audit, compareLocks, npm, strict, type Finding } from "./vercel-dependency-lock";

type Packages = Record<string, { name?: string; version?: string; dependencies?: Record<string, string>; optionalDependencies?: Record<string, string> }>;
type Alert = { name: string; severity: "critical" | "high"; ranges: string[]; nodes: string[] };

export function priorityAlerts(findings: Record<string, Finding>): Alert[] {
  const alerts: Alert[] = [];
  for (const [name, finding] of Object.entries(findings)) {
    const causes = finding.via.filter(v => typeof v !== "string" && v.dependency === name);
    const ranges: string[] = [];
    let severity: Alert["severity"] | undefined;
    for (const cause of causes) {
      if (typeof cause === "string" || !validRange(cause.range)) continue;
      ranges.push(cause.range);
      if (cause.severity === "critical" || (!severity && cause.severity === "high")) severity = cause.severity;
    }
    if (severity) alerts.push({ name, severity, ranges, nodes: finding.nodes });
  }
  return alerts.sort((a, b) => a.severity === b.severity ? a.name.localeCompare(b.name) : a.severity === "critical" ? -1 : 1);
}

function resolvedPath(packages: Packages, parent: string, child: string) {
  while (true) {
    const path = (parent ? parent + "/" : "") + "node_modules/" + child;
    if (Object.hasOwn(packages, path)) return path;
    if (!parent) return;
    parent = parent.slice(0, parent.lastIndexOf("node_modules/")).replace(/\/$/, "");
  }
}

// Match actual consumers even when npm hoists the affected package.
export function affectedParents(packages: Packages, alert: Alert) {
  const parents = [];
  for (const [path, entry] of Object.entries(packages)) {
    if (!path || !stableVersion(entry.version)) continue;
    const constraint = entry.optionalDependencies?.[alert.name] ?? entry.dependencies?.[alert.name];
    if (!constraint || !validRange(constraint)) continue;
    const child = resolvedPath(packages, path, alert.name);
    if (!child || !alert.nodes.includes(child)) continue;
    const version = packages[child].version;
    if (!stableVersion(version) || !alert.ranges.some(range => satisfies(version, range))) continue;
    const parentName = path.split("node_modules/").at(-1)!;
    if (entry.name && entry.name !== parentName) continue;
    parents.push({ scope: parentName + "@" + entry.version, path, version });
  }
  return parents;
}

function hasOverride(value: unknown, names: string[]): boolean {
  if (!value || typeof value !== "object") return false;
  return Object.entries(value).some(([key, children]) =>
    names.some(name => key === name || key.startsWith(name + "@")) || hasOverride(children, names));
}

export async function improveSecurity(file: string, direct: Record<string, string>, qualify: () => void) {
  let manifest = readFileSync("package.json", "utf8");
  const originalOverrides = JSON.parse(manifest).overrides;
  let lock = readFileSync(file, "utf8");
  let report = audit(["--package-lock-only"]);
  const tried = new Set<string>();
  for (let attempt = 0; attempt < 8; attempt++) {
    const alert = priorityAlerts(report.findings).find(a => !Object.hasOwn(direct, a.name) && !tried.has(a.name));
    if (!alert) break;
    tried.add(alert.name);
    const packages: Packages = JSON.parse(lock).packages;
    const parents = affectedParents(packages, alert);
    if (!parents.length) continue;
    const proposed = JSON.parse(manifest);
    const names = [alert.name, ...parents.map(p => p.scope.slice(0, p.scope.lastIndexOf("@")))];
    if (hasOverride(originalOverrides, names)) continue;
    console.log("Vigie priorité sécurité", alert.severity, alert.name, "via", [...new Set(parents.map(p => p.scope))].join(", "));
    const compatible = (await packageCatalog(alert.name)).filter(v =>
      parents.every(p => satisfies(v.version, "^" + p.version)) &&
      !alert.ranges.some(range => satisfies(v.version, range)) &&
      (!v.engines?.node || satisfies(process.versions.node, v.engines.node)));
    const [target] = await safeVersions(alert.name, compatible.slice(0, 8));
    if (!target) continue;
    proposed.overrides ??= {};
    for (const { scope } of parents) {
      proposed.overrides[scope] ??= {};
      proposed.overrides[scope][alert.name] = target.version;
    }
    const nextManifest = JSON.stringify(proposed, null, 2) + "\n";
    let installed = false, accepted = false;
    try {
      writeFileSync("package.json", nextManifest);
      npm(["install", "--package-lock-only", "--ignore-scripts", "--no-audit", ...strict]);
      const nextLock = readFileSync(file, "utf8");
      const next: Packages = JSON.parse(nextLock).packages;
      if (!parents.every(p => next[resolvedPath(next, p.path, alert.name) ?? ""]?.version === target.version) ||
          !Object.entries(direct).every(([name, v]) => next["node_modules/" + name]?.version === v))
        throw new Error("Versions résolues différentes de la proposition.");
      const nextReport = audit(["--package-lock-only"]);
      if (compareLocks({ counts: nextReport.counts, changes: 0 }, { counts: report.counts, changes: 0 }) >= 0)
        throw new Error("Aucun gain de sécurité vérifié.");
      installed = true;
      qualify();
      if (nextLock !== readFileSync(file, "utf8") || nextManifest !== readFileSync("package.json", "utf8"))
        throw new Error("Le projet a modifié le verrou ou le manifeste pendant ses contrôles.");
      console.log("Vigie correction vérifiée", alert.name, target.version, JSON.stringify(report.counts), "→", JSON.stringify(nextReport.counts));
      manifest = nextManifest;
      lock = nextLock;
      report = nextReport;
      accepted = true;
    } catch (error) {
      console.log("Vigie exception écartée", alert.name, target.version, error instanceof Error ? error.message.split("\n")[0] : "");
    } finally {
      if (!accepted) {
        writeFileSync("package.json", manifest);
        writeFileSync(file, lock);
        if (installed) qualify();
      }
    }
  }
  if (readFileSync(file, "utf8") !== lock || readFileSync("package.json", "utf8") !== manifest)
    throw new Error("Le manifeste ou le verrou final diffère de la sélection qualifiée.");
  console.log("Vigie audit final", JSON.stringify(report.counts));
}
