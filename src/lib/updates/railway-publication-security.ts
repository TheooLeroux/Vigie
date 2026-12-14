import { valid } from "semver";
import type { AutomaticControl, RailwayPublication } from "../automatic-control-state";
import { ApiError } from "../http";
import { readRailwayCaddyInventory, readRailwayRuntimeNpm } from "../railway-version-observations";
import { packageAdvisories, packageIdentity } from "./advisories";
import { queryKnownPackages, type BrowserPackage } from "./browser-dependencies";
import { npmDependencyUsage } from "./dependency-usage";
import { npmLockReport } from "./npm-maintenance";
import { activeNpmReleaseSource, collectNpmReleaseBuild } from "./npm-release-source";
import { mapConcurrent } from "./planning";
import { mergeComponentFindings, securityCheck } from "./security";
import { scanSourceSnapshot } from "./source-snapshot";
import type { UpdateTarget } from "./types";

const readers = { release: activeNpmReleaseSource, runtime: readRailwayRuntimeNpm, scan: scanSourceSnapshot,
  advisories: packageAdvisories, details: queryKnownPackages, build: collectNpmReleaseBuild, caddy: readRailwayCaddyInventory };
type PublicationReaders = Omit<typeof readers, "build" | "caddy"> & Partial<Pick<typeof readers, "build" | "caddy">>;

export async function publicationFindings(packages: BrowserPackage[], ecosystem: "Go" | "npm", root: string, read: Pick<PublicationReaders, "advisories" | "details"> = readers) {
  const matches = (await read.advisories(packages, undefined, ecosystem)).filter(item => item.ids.length);
  const batches: BrowserPackage[][] = [];
  for (let offset = 0; offset < matches.length; offset += 250) {
    batches.push(matches.slice(offset, offset + 250).map(({ name, version }) => ({ name, version, origin: root })));
  }
  return (await mapConcurrent(batches, 2, batch => read.details(batch, undefined, ecosystem))).flat();
}

export async function scanRailwayPublication(target: UpdateTarget, publication: RailwayPublication, read: PublicationReaders = readers): Promise<
  Pick<AutomaticControl, "checks" | "updates" | "warnings" | "securityCoverage" | "coverage">
> {
  const { deploymentId } = publication;
  async function verifiedRelease() {
    const release = await read.release(target.id, publication);
    if (release?.deploymentId !== deploymentId || release.projectId !== target.projectId ||
      release.connectionId !== target.connectionId || release.repository !== target.repository || release.root !== target.root)
      throw new ApiError("Le reçu de publication ne correspond plus au service Railway actif.", 409);
    return release;
  }
  const [release, runtime] = await Promise.all([verifiedRelease(), read.runtime(target, publication)]);
  const installed = runtime?.length && runtime.length <= 5000 && runtime.every(pkg => valid(pkg.version) &&
    /^(?:@[a-z0-9._-]+\/)?[a-z0-9._-]+$/i.test(pkg.name))
    ? [...new Map(runtime.map(({ name, version }) => [packageIdentity({ name, version }), { name, version, origin: "Conteneur Railway actif" }])).values()] : [];
  const build = !installed.length && release.buildRequestId
    ? await read.build?.(target, deploymentId, publication.imageDigest).catch(() => undefined) : undefined;
  const buildPackages = build?.manifest.packages.map(({ name, version }) => ({ name, version, origin: "Installation du build Railway" }));
  const packages = buildPackages ?? installed;
  if (packages.length) {
    const findings = mergeComponentFindings((await publicationFindings(packages, "npm", target.root, read)).map(finding => ({
      ...finding, scope: target.root, usage: build ? "unknown" as const : "runtime" as const,
    })));
    let limitations = [build
      ? "Périmètre npm installé pendant le build. Les paquets système de l’image et le contenu du livrable restent à vérifier séparément."
      : "Périmètre npm du conteneur actif. Les paquets système et les dépendances réservées au build demandent un contrôle séparé."];
    const caddy = build && await read.caddy?.(target, publication);
    let railwayCaddy;
    let inventory = packages;
    if (caddy) {
      const modules = caddy.packages.map(({ name, version }) => ({ name, version, origin: "Binaire /caddy du conteneur Railway actif" }));
      try {
        findings.push(...mergeComponentFindings(await publicationFindings(modules, "Go", target.root, read)));
        inventory = [...packages, ...modules];
        railwayCaddy = { commit: caddy.commit, version: caddy.version, modules: modules.length, imageDigest: publication.imageDigest };
        limitations = [];
      } catch {
        limitations = ["Caddy " + caddy.version + " identifié dans l’image active. Le contrôle OSV de ses modules Go reste à compléter."];
      }
    }
    await verifiedRelease();
    const deprecatedPackages = !target.sharedLock && ["package-lock.json", "npm-shrinkwrap.json"].includes(release.lockName)
      ? npmLockReport(JSON.parse(release.files.manifest), release.files.lock, packages).deprecated : [];
    const scope = railwayCaddy ? "Paquets npm du build et modules Go de Caddy" : build ? "Paquets npm installés lors du build Railway" : "Paquets npm du conteneur Railway actif";
    return { checks: [securityCheck("OSV", "before", scope, findings)], updates: [], warnings: limitations,
      securityCoverage: { scope: "dependencies", source: "railway", railwayNpm: build ? "build" : "runtime", deploymentId,
        ...(deprecatedPackages.length && { deprecatedPackages }),
        packages: inventory.length, inventory: inventory.slice(0, 2000), railwayCaddy, limitations } };
  }

  if (!["package-lock.json", "npm-shrinkwrap.json"].includes(release.lockName) || target.sharedLock)
    throw new ApiError("Le verrou publié demande une analyse par service.", 422);
  const limitations = ["Le verrou a été vérifié lors de la publication. Les paquets effectivement installés au build et les paquets système restent à confirmer."];
  const report = await read.scan([
    { path: "package.json", content: release.files.manifest },
    { path: release.lockName, content: release.files.lock },
  ], { source: "railway", deploymentId, root: target.root, limitations });
  if (!report.securityCoverage || !report.checks.length) throw new ApiError("Le verrou de la publication Railway n’a pas pu être analysé.", 502);
  const checks = report.checks.map(check => ({ ...check, findings: mergeComponentFindings(check.findings.map(finding => ({
    ...finding, usage: npmDependencyUsage(release.files.lock, finding.package, finding.version),
  }))) }));
  await verifiedRelease();
  return { ...report, checks, securityCoverage: { ...report.securityCoverage, scope: "dependencies", railwayNpm: "release-lock" } };
}
