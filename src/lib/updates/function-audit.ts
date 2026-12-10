import type { AutomaticControl } from "../automatic-control-state";
import { queryKnownPackages } from "./browser-dependencies";
import { securityCheck } from "./security";
import type { FunctionPackages } from "./vercel-function-packages";

type Observation = Pick<AutomaticControl, "checks" | "updates" | "warnings" | "sourceQualification" | "securityCoverage" | "coverage" | "sourceDigest">;
const key = (pkg: { name: string; version: string }) => pkg.name + "@" + pkg.version;

export async function auditCabinesFunction(site: Observation, functions: FunctionPackages[], deploymentId: string, root: string, query = queryKnownPackages): Promise<Observation> {
  const coverage = { scope: "dependencies" as const, limitations: [], ...site.securityCoverage, functionPackages: functions, deploymentId };
  const shared = site.checks.find(c => c.tool === "OSV" && c.phase === "before" && c.scope === "Verrou partagé du dépôt · " + root);
  const versions = new Map<string, { name: string; version: string; origin: string }>();
  const all = new Set<string>();
  const limits: string[] = [];
  for (const fn of functions) {
    const internal = new Set(fn.privatePackages);
    for (const pkg of [...fn.packages, ...fn.javascript?.bundled ?? []]) {
      all.add(key(pkg));
      if (!internal.has(key(pkg))) versions.set(key(pkg), { ...pkg, origin: "Fonction /" + fn.route });
    }
    const js = fn.javascript;
    if (!js) limits.push("La provenance du JavaScript de la fonction /" + fn.route + " reste à qualifier.");
    else {
      if (js.opaque.length) limits.push(fn.route + " · " + js.opaque.length + " fichiers JavaScript distribués ou regroupés sans carte vérifiée. Leurs modules internes restent à identifier.");
      if (js.unidentified) limits.push(fn.route + " · " + js.unidentified + " fichiers JavaScript dont la provenance reste inconnue.");
    }
  }
  const packages = [...versions.values()];
  const findings: Awaited<ReturnType<typeof query>> = [];
  try {
    for (let i = 0; i < packages.length; i += 250) findings.push(...await query(packages.slice(i, i + 250)));
  } catch {
    const limitation = "Les avis OSV sur les versions de la fonction publiée sont indisponibles.";
    return { ...site, coverage: "partial", warnings: [...site.warnings, limitation], securityCoverage: { ...coverage, limitations: [...coverage.limitations, ...limits, limitation] } };
  }
  const sharedLimit = (s: string) => !!shared && (s.startsWith("Versions du workspace résolues dans le verrou.") || s.startsWith("Analyse du verrou partagé du dépôt,"));
  const limitations = [...coverage.limitations.filter(s => !sharedLimit(s)), ...limits];
  // Project summaries select evidence by the deployment root. Keep the route
  // as the provenance and the application root as the finding's scope.
  const check = securityCheck("OSV", "before", "Paquets des fonctions Vercel publiées",
    findings.map(finding => ({ ...finding, scope: root, explanation: "Version confirmée dans le livrable Vercel · " + finding.scope })));
  return { ...site, warnings: [...site.warnings.filter(s => !sharedLimit(s)), ...limits],
    checks: [...site.checks.filter(c => c !== shared), check],
    securityCoverage: { ...coverage, limitations, functionAudit: { versions: packages.length,
      sharedOnly: shared?.findings.filter(f => !all.has(f.package + "@" + f.version)).length ?? 0 } } };
}
