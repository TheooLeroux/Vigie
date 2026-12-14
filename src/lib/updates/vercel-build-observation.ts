import type { AutomaticControl } from "../automatic-control-state";
import type { InstalledDeployment } from "../vercel-installed-packages";
import { readInstalledBuildLog } from "./vercel-installed-build-log";
import { publicationFindings } from "./railway-publication-security";
import { mergeComponentFindings, securityCheck } from "./security";

// The repository lock can predate the version selection made on Vercel.
// Only use a complete inventory bound to the confirmed publication.
export async function observeInstalledBuild(events: unknown, expected: InstalledDeployment, lockDigest: string,
  root: string, query = publicationFindings): Promise<Pick<AutomaticControl, "checks" | "updates" | "warnings" | "securityCoverage" | "coverage"> | undefined> {
  if (!Array.isArray(events) || !/^[a-f0-9]{64}$/.test(lockDigest)) return;
  const lines = events.flatMap(e => String(e?.text ?? e?.payload?.text ?? "").split(/\r?\n/).map(line => line.trim()));
  const locks = lines.filter(line => line.startsWith("VIGIE_NPM_LOCK "));
  if (locks.length !== 1 || locks[0] !== "VIGIE_NPM_LOCK " + lockDigest ||
      lines.filter(line => line === "VIGIE_NPM_OK").length !== 1) return;
  const { manifest } = readInstalledBuildLog(events, expected, "production", true);
  const inventory = manifest.packages.map(({ name, version }) => ({ name, version, origin: "Installation du build Vercel" }));
  // Logs may contain other build attempts and arbitrary text. Retain only the
  // package identity, and only if present in the confirmed final inventory.
  const deprecated = new Set<string>();
  for (const line of lines) {
    const warning = /^npm warn deprecated ((?:@[a-z0-9._-]+\/)?[a-z0-9._-]+@\d+\.\d+\.\d+):/i.exec(line);
    if (warning) deprecated.add(warning[1]);
  }
  const deprecatedPackages = inventory.filter(p => deprecated.has(p.name + "@" + p.version))
    .map(({name, version}) => ({ name, version, kind: "build" as const }));
  const limitations = ["Les paquets installés pendant le build peuvent différer de ceux exécutés en production."];
  const warnings = manifest.graph ? [manifest.graph === "divergent"
    ? "Les manifestes installés divergent du SBOM npm. Seuls les paquets observés sur disque sont listés."
    : "Le graphe des dépendances est indisponible. Seuls les paquets observés sur disque sont listés."] : [];
  limitations.push(...warnings);
  const securityCoverage = { scope: "dependencies" as const, source: "vercel" as const,
    ...(deprecatedPackages.length && { deprecatedPackages }),
    deploymentId: expected.deploymentId, packages: inventory.length, inventory, limitations,
    vercelBuild: { manager: manifest.manager, node: manifest.nodeVersion, instances: manifest.installedCount, lockDigest } };
  try {
    const findings = await query(inventory, "npm", root);
    const check = securityCheck("OSV", "before", "Paquets installés pendant le build Vercel",
      mergeComponentFindings(findings.map(f => ({ ...f, scope: root, usage: "unknown" as const }))));
    return { checks: [check], updates: [], warnings, securityCoverage, ...(warnings.length && { coverage: "partial" as const }) };
  } catch {
    const warning = "Inventaire du build confirmé. La vérification des avis sur ces versions reste incomplète.";
    limitations.push(warning);
    return { coverage: "partial", checks: [], updates: [], warnings: [...warnings, warning], securityCoverage };
  }
}
