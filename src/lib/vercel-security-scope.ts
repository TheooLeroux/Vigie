import { automaticControlFresh, controlSource, type AutomaticControl } from "./automatic-control-state";
import type { ProjectObservationDetail } from "./types";
import type { UpdateTarget } from "./updates/types";
import { matchesInstalledDeployment } from "./vercel-installed-packages";
import { sourceSnapshotScopeLimitation } from "./updates/source-files";

export const sharedWorkspaceFinding = "Signalement dans le verrou partagé du dépôt ; applicabilité à ce service à confirmer.";
export const sharedWorkspaceCoverage = [
  "Versions du workspace résolues dans le verrou.",
  "Analyse du verrou partagé du dépôt,",
];
export const astroScopeLimitation = "Les avis sur les générateurs concernent la construction du site. Les dépendances embarquées sans signature et les chargements conditionnels restent à confirmer.";
export const unversionedGoogleFonts = "Feuille de style Google Fonts référencée, sans version publiée.";
export const packageVersionKey = ({ name, version }: { name: string; version: string }) => `${name}@${version}`;

const apexProject = "prj_JCmCVnSFt2kHAztq9jVuAQ8l1rCy";
// This archive's two routes and shared module were inspected without running them.
const verifiedApexTree = "87a5d5e36811ff64cd11c559bf1f49da4424bce49be489f082e2e5644c69346e";

export function verifiedApexNodeBranch(target: UpdateTarget, detail: ProjectObservationDetail, control: AutomaticControl) {
  const archive = target.vercelArchive;
  const evidence = control.securityCoverage;
  if (target.provider !== "vercel" || target.remoteId !== apexProject || archive?.kind !== "empty" || archive.tree !== verifiedApexTree ||
      control.coverage || evidence?.source !== "vercel" || evidence.scope !== "sources" || evidence.deploymentId !== archive.deploy ||
      evidence.packages !== 0 || !evidence.limitations.every(limit => limit === sourceSnapshotScopeLimitation) ||
      !["api/book.js", "api/contact.js", "lib/submissions.js", "package.json", "package-lock.json"].every(path => evidence.filesRead?.includes(path)) ||
      !control.checks.some(check => check.tool === "OSV" && check.status === "passed") ||
      control.checks.some(check => check.status !== "passed" || check.findings.length)) return undefined;
  const production = detail.vercel?.find(project => project.id === target.remoteId && project.connectionId === target.connectionId)?.production;
  const analysis = production?.analysis;
  if (production?.id === archive.deploy && /^\d+\.x$/.test(production.nodeBranch ?? "") && analysis?.status === "observed" &&
      !analysis.truncated && !analysis.refreshFailed && analysis.runtimes.length === 1 &&
      analysis.runtimes[0].name === "nodejs" && analysis.runtimes[0].functions === 2) return production.nodeBranch;
}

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
