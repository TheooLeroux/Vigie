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
  const limitations = ["Les paquets installés pendant le build peuvent différer de ceux exécutés en production."];
  const warnings = manifest.graph ? [manifest.graph === "divergent"
    ? "Les manifestes installés divergent du SBOM npm. Seuls les paquets observés sur disque sont listés."
    : "Le graphe des dépendances est indisponible. Seuls les paquets observés sur disque sont listés."] : [];
  limitations.push(...warnings);
  const securityCoverage = { scope: "dependencies" as const, source: "vercel" as const,
    deploymentId: expected.deploymentId, packages: inventory.length, inventory, limitations,
    vercelBuild: { manager: manifest.manager, node: manifest.nodeVersion, instances: manifest.installedCount } };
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
