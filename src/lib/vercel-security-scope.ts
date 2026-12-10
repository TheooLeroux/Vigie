import { automaticControlFresh, controlSource, type AutomaticControl } from "./automatic-control-state";
import type { ProjectObservationDetail } from "./types";
import type { UpdateTarget } from "./updates/types";
import { matchesInstalledDeployment } from "./vercel-installed-packages";

export const sharedWorkspaceFinding = "Signalement dans le verrou partagé du dépôt ; applicabilité à ce service à confirmer.";
export const sharedWorkspaceCoverage = [
  "Versions du workspace résolues dans le verrou.",
  "Analyse du verrou partagé du dépôt,",
];
export const astroScopeLimitation = "Les avis sur les générateurs concernent la construction du site. Les dépendances embarquées sans signature et les chargements conditionnels restent à confirmer.";
export const unversionedGoogleFonts = "Feuille de style Google Fonts référencée, sans version publiée.";
export const packageVersionKey = ({ name, version }: { name: string; version: string }) => `${name}@${version}`;

export function installedWorkspaceVersions(target: UpdateTarget, detail: ProjectObservationDetail, control?: AutomaticControl) {
  const manifest = detail.vercelInstalled?.manifest;
  const evidence = control?.securityCoverage;
  if (target.provider !== "vercel" || !manifest?.packages.length || !control || control.coverage === "partial" ||
      !control.sourceQualification?.sharedLock || !evidence?.nextSite || !evidence.lockVersions?.length ||
      !control.checks.some(check => check.tool === "OSV" && check.status !== "blocked" && check.scope === "Verrou partagé du dépôt · " + target.root) ||
      !automaticControlFresh(control)) return undefined;
  const source = controlSource(target, detail);
  if (!source?.deploymentId || !source.commit || source.identity !== control.identity ||
      evidence.deploymentId !== source.deploymentId ||
      !matchesInstalledDeployment(manifest, { projectId: target.remoteId, deploymentId: source.deploymentId, commit: source.commit })) return undefined;
  const scanned = new Set(evidence.lockVersions.map(packageVersionKey));
  const installed = new Set(manifest.packages.map(packageVersionKey));
  if ([...installed].every(version => scanned.has(version))) return installed;
}
