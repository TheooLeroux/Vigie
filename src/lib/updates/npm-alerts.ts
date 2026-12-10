import { satisfies } from "semver";
import type { Alert } from "./npm-proposal";

export function npmAlerts(report: any, lock: string): Alert[] {
  if (
    report.auditReportVersion !== 2 ||
    !report.vulnerabilities ||
    !Number.isSafeInteger(report.metadata?.vulnerabilities?.total) ||
    report.error
  )
    throw new Error("Rapport npm audit incomplet.");
  const packages = JSON.parse(lock).packages,
    alerts = new Map<string, Alert>();
  for (const [name, finding] of Object.entries(report.vulnerabilities) as [string, { nodes: string[]; via: any[] }][]) {
    for (const via of finding.via) {
      if (typeof via === "string") continue; // npm also reports the parent carrying a vulnerable dependency.
      if (
        !Number.isSafeInteger(via.source) ||
        !["critical", "high", "moderate", "low", "info"].includes(via.severity) ||
        via.dependency !== name ||
        !finding.nodes.length
      )
        throw new Error("Avis npm sans identité ou exposition vérifiable.");
      const affected = finding.nodes.filter((path) => {
        if (!packages[path]?.version) throw new Error("Emplacement npm absent du verrou.");
        return satisfies(packages[path].version, via.range, { includePrerelease: true });
      });
      if (!affected.length) continue;
      const key = name + ":" + via.source,
        previous = alerts.get(key);
      const usage =
        previous?.usage === "production" || affected.some((path) => !packages[path].dev) ? "production" : "development";
      const id = /^https:\/\/github\.com\/advisories\/(GHSA-[a-z0-9-]+)$/i.exec(via.url)?.[1] || "npm:" + via.source;
      const affectedVersions = [...new Set([...(previous?.affectedVersions || []), ...affected.map(path => packages[path].version as string)])].sort();
      alerts.set(key, { id, name, severity: via.severity, usage, affectedVersions });
    }
  }
  if (report.metadata.vulnerabilities.total > 0 && !alerts.size)
    throw new Error("Avis npm impossibles à rattacher au verrou.");
  return [...alerts.values()].sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
}
