import type { ProjectObservationDetail } from "./types";
import type { UpdateCheck, UpdateTarget, UpdateState } from "./updates/types";
import { railwayPublicationHandoff, railwayPublicationPending, railwayRuntimeDeployments } from "./railway-status";
import { wordpressSecurityVersions } from "./updates/wordpress-security-key";
import { deployedImageReference, normalizeImageDigest } from "./image-reference";
import type { VercelDeployment } from "./vercel-types";
import { deploymentObservationIsUsable, vercelProductionPending, vercelProductionPublished } from "./production-observation";
import { controlInterval, observationIsFresh, wordpressObservationLifetime } from "./observation-freshness";

export { controlInterval };
export const controlRenewalInterval = controlInterval - 10 * 60_000;
export type DeprecatedPackage = { name: string; version: string; kind: "direct" | "indirect" | "latest" | "build" };
export type SecurityCoverageDetails = {
  deprecatedPackages?: DeprecatedPackage[];
  reproducedLock?: { digest: string; entries: number; publicationAudit?: import("./vercel-npm-audit").VercelNpmAudit };
  vercelBuild?: { manager: "npm" | "pnpm"; node: string; instances: number; lockDigest?: string; publicationAudit?: import("./vercel-npm-audit").VercelNpmAudit };
  directVersions?: Record<string, string>;
  functionAudit?: { versions: number; sharedOnly: number };
  functionPackages?: import("./updates/vercel-function-packages").FunctionPackages[];
  scope: "dependencies" | "wordpress" | "image" | "sources";
  limitations: string[];
  packages?: number;
  source?: "github" | "vercel" | "hosting" | "railway";
  deploymentId?: string;
  files?: number;
  filesRead?: string[];
  inventory?: { name: string; version: string; origin: string }[];
  staticSite?: { languages: string[]; resourceWarnings: string[]; packageStatus: string;
    verifiedFiles?: { path: string; sha256: string; bytes: number }[]; localReferences?: number; externalReferences?: number };
  astroSite?: {
    host: string; pages: number; languages: string[]; stylesheets: number; scripts: number;
    components: { name: string; version: string; origin: string; advisories: number }[];
    resources: string[];
  };
  nextSite?: {
    trace?: ReturnType<typeof import("./updates/next-trace-versions").nextTraceVersions>;
    host: string; path: string;
    limitations: string[];
    components: { name: string; version: string; origin: "build" | "browser"; advisories: number | null }[];
    node: { configured?: string; build?: string; runtime?: { version: string; region: string; checkedAt: string; securityUpdate: boolean | null; latestVersion: string | null } };
  };
  viteSite?: {
    host: string; files: string[]; limitations: string[];
    components: { name: string; version: string; origin: "build" | "browser" | "css"; asset?: string; advisories: number | null }[];
  };
  craSite?: {
    host: string; files: string[]; limitations: string[]; unverified: string[];
    components: { name: string; version: string; origin: "browser" | "css"; asset: string; proof: "marker" | "lock-and-map"; advisories: number | null }[];
  };
  workspaceLock?: {
    root: string; sha256: string; direct: { name: string; version: string }[]; packages: { name: string; version: string }[];
  };
  lockVersions?: { name: string; version: string }[];
  observations?: string[];
  npmAudit?: import("./vercel-npm-audit").VercelNpmAudit;
  railwayNpm?: "runtime" | "build" | "release-lock";
  railwayCaddy?: { version: string; commit: string; modules: number; imageDigest: string };
};
export type AutomaticControl = {
  incident?: import("./watch-incident").WatchIncident;
  sourceDigest?: string;
  securityCoverage?: SecurityCoverageDetails;
  sourceQualification?: import("./updates/capabilities").SourceQualification;
  targetId: string;
  identity: string;
  attemptedAt: string;
  attemptRevision?: string;
  checkedAt?: string;
  checks: UpdateCheck[];
  updates: string[];
  warnings: string[];
  error?: string;
  coverage?: "partial";
};
export type AutomaticControlSchedule = Pick<AutomaticControl, "identity" | "attemptedAt" | "attemptRevision" | "checkedAt" | "error" | "incident"> & { retryAt?: string };

function observedVercelProject(target: UpdateTarget, detail: ProjectObservationDetail, now: number) {
  return detail.vercel?.find(project => project.id === target.remoteId && project.connectionId === target.connectionId &&
    !project.excluded && deploymentObservationIsUsable(project, now));
}

function observedRailwayService(target: UpdateTarget, detail: ProjectObservationDetail, now: number) {
  return detail.railway?.filter(project => project.connectionId === target.connectionId && deploymentObservationIsUsable(project, now))
    .flatMap(project => project.services).find(service => service.id === target.remoteId && service.environmentId === target.environmentId);
}

export function deploymentSecurityPending(target: UpdateTarget, detail: ProjectObservationDetail, now = Date.now()) {
  if (target.provider === "vercel") return vercelProductionPending(observedVercelProject(target, detail, now)?.production);
  if (target.provider === "railway") {
    const service = observedRailwayService(target, detail, now);
    if (!service) return false;
    if (railwayPublicationPending(service)) return true;
    // Platform observations and the publication receipt are saved independently.
    return target.mode === "git" && railwayPublicationHandoff(service, now) && !controlSource(target, detail, now);
  }
  return false;
}

export function unavailableControlReason(target: UpdateTarget, detail: ProjectObservationDetail, now = Date.now()) {
  if (target.provider === "railway") {
    const service = observedRailwayService(target, detail, now);
    if (service?.activeDeployments.some(d => d.status === "CRASHED")) {
      return service.cronSchedule
        ? "Railway signale un arrêt en erreur de la tâche planifiée (CRASHED). Vérifiez son journal et le résultat de la dernière exécution."
        : "Railway signale un arrêt en erreur (CRASHED). Vérifiez le journal du déploiement actif.";
    }
  }
  return "Le relevé de l’hébergeur ou l’inventaire actuel est manquant, périmé ou non vérifiable.";
}

// Include deployment IDs as well as commits: redeploying the same sources also
// invalidates the previous observation. Never substitute the branch head.
type ControlSource = {
  identity: string;
  commit: string | null;
  image?: string;
  deploymentId?: string;
  hosting?: boolean;
  dependencyBuild?: VercelDeployment["dependencyBuild"];
  prebuilt?: true;
  nextHost?: string;
  viteHost?: string;
  craHost?: string;
  railwayPublication?: RailwayPublication;
};

export type RailwayPublication = { deploymentId: string; imageDigest: string };

export function controlSource(target: UpdateTarget, detail: ProjectObservationDetail, now = Date.now()): ControlSource | null {
  const root = (value?: string | null) => (value || "").replace(/^\/+|\/+$/g, "");
  const recent = (at?: string | null) => observationIsFresh(at, wordpressObservationLifetime, now);
  let commit: string | null = null;
  let image: string | undefined;
  let deploymentId: string | undefined;
  let dependencyBuild: VercelDeployment["dependencyBuild"];
  let prebuilt: true | undefined;
  let nextHost: string | undefined;
  let viteHost: string | undefined;
  let craHost: string | undefined;
  let hosting: boolean | undefined;
  let deployments: unknown[] = [];
  if (target.mode === "wordpress") {
    const site = detail.hosting?.find(site => site.id === target.remoteId && site.connectionId === target.connectionId && site.documentRoot === target.root && !site.missingSince && !site.ignored);
    if (!site?.inventory || site.inventory.error || !recent(site.inventory.observedAt)) return null;
    deployments = [wordpressSecurityVersions(site.inventory)];
  } else if (target.provider === "vercel") {
    const project = observedVercelProject(target, detail, now);
    const deployment = project?.production;
    if (!project || !vercelProductionPublished(deployment) || root(deployment.rootDirectory ?? project.rootDirectory) !== target.root) return null;
    // A CLI deployment can expose its own sources without Git metadata.
    // Only a matching repository attests a commit for the Git reader.
    if (deployment.repository && deployment.repository.toLowerCase() !== target.repository?.toLowerCase()) return null;
    commit = deployment.repository ? deployment.commit : null;
    deploymentId = deployment.id;
    dependencyBuild = deployment.dependencyBuild;
    prebuilt = deployment.prebuilt;
    const host = project.domains.find(domain => domain.verified && !domain.redirect && domain.environment === "production")?.name;
    if (deployment.framework === "nextjs") nextHost = host;
    if (deployment.framework === "create-react-app") craHost = host;
    if (deployment.framework === "vite" || !deployment.framework && deployment.analysis?.technologies.some(item => item.name === "vite"))
      viteHost = host;
    deployments = [dependencyBuild
      ? [deployment.id, commit, dependencyBuild.requestId, dependencyBuild.audit?.lockDigest ?? null]
      : [deployment.id, commit]];
  } else if (target.provider === "railway") {
    const service = observedRailwayService(target, detail, now);
    const active = service && railwayRuntimeDeployments(service);
    if (service?.image && !target.repository) {
      if (!active?.length || active.some(deployment => deployment.status !== "SUCCESS")) return null;
      const digest = active[0].evidence?.imageDigest;
      const reference = deployedImageReference(service.image, digest);
      if (!reference || active.some(deployment => deployedImageReference(service.image!, deployment.evidence?.imageDigest) !== reference)) return null;
      image = reference;
      deployments = active.map(deployment => [deployment.id, reference]).sort((a, b) => a[0].localeCompare(b[0]));
      return { commit, image, identity: JSON.stringify([target.id, target.projectId, target.connectionId, target.repository, target.root, deployments]) };
    }
    const deployment = active?.length === 1 ? active[0] : undefined;
    const evidence = deployment?.evidence;
    const digest = normalizeImageDigest(evidence?.imageDigest);
    if (deployment?.status === "SUCCESS" && evidence && digest && !evidence.commit && !evidence.repository &&
      target.repository && service?.repository === target.repository && root(evidence.rootDirectory) === target.root &&
      root(service.rootDirectory) === target.root && target.npmDeploymentId === deployment.id) {
      return { commit: null, deploymentId: deployment.id, railwayPublication: { deploymentId: deployment.id, imageDigest: digest },
        identity: JSON.stringify([target.id, target.projectId, target.connectionId, target.repository, target.root, [[deployment.id, null, digest]]]) };
    }
    if (!active?.length || active.some(deployment => deployment.status !== "SUCCESS" || deployment.evidence?.repository !== target.repository || root(deployment.evidence?.rootDirectory) !== target.root)) return null;
    commit = active[0].evidence?.commit || null;
    if (active.length === 1) deploymentId = active[0].id;
    if (active.some(deployment => deployment.evidence?.commit !== commit)) return null;
    deployments = active.map(deployment => [deployment.id, deployment.evidence?.commit, deployment.evidence?.imageDigest]).sort((a, b) => String(a[0]).localeCompare(String(b[0])));
  } else if (target.provider === "o2switch") {
    const site = detail.hosting?.find(site => site.id === target.remoteId && site.connectionId === target.connectionId && site.documentRoot === target.root && !site.ignored && !site.missingSince && !site.inspectionError);
    if (!site || !recent(site.observedAt)) return null;
    // Freshness and content changes are checked separately from source identity.
    hosting = true; deployments = [site.kind];
  } else return null;
  return { commit, image, deploymentId, hosting, ...(prebuilt && { prebuilt }), ...(dependencyBuild && { dependencyBuild }), ...(nextHost && { nextHost }), ...(viteHost && { viteHost }), ...(craHost && { craHost }), identity: JSON.stringify([target.id, target.projectId, target.connectionId, target.repository, target.root, deployments]) };
}

export function automaticControlFresh(control: AutomaticControl, now = Date.now()) {
  const age = now - Date.parse((control.securityCoverage?.nextSite || control.securityCoverage?.viteSite || control.securityCoverage?.craSite
    ? control.checkedAt : control.securityCoverage?.npmAudit?.checkedAt ?? control.checkedAt) ?? "");
  return !control.error && Number.isFinite(age) && age >= 0 && age < controlInterval;
}
export function controlMatches(control: AutomaticControl, target: UpdateTarget, detail: ProjectObservationDetail) {
  const source = controlSource(target, detail);
  return source?.identity === control.identity || control.coverage === "partial" && control.identity === "unavailable" && !source;
}

export function automaticControlDue(previous: AutomaticControlSchedule | null, identity: string, now = Date.now(), force = false, forceRevision?: string) {
  if (!previous || previous.identity !== identity || force && (!forceRevision || previous.attemptRevision !== forceRevision)) return true;
  // Existing reports can predate the persisted incident deadline.
  const next = Date.parse(previous.retryAt || previous.incident?.retryAt || "");
  if (previous.error && Number.isFinite(next)) return now >= next;
  const age = now - Date.parse(previous.attemptedAt);
  const checkedAge = now - Math.max(Date.parse(previous.checkedAt || ""), Date.parse(previous.attemptedAt) || 0);
  return previous.error ? !Number.isFinite(age) || age < 0 || age >= 5 * 60_000
    : !Number.isFinite(checkedAge) || checkedAge < 0 || checkedAge >= controlRenewalInterval;
}

export function hasVerifiedSecurityControl(detail: ProjectObservationDetail, state: UpdateState) {
  return state.automaticControls?.some(control => {
    const target = state.targets.find(target => target.id === control.targetId);
    return target && automaticControlFresh(control) && controlSource(target, detail)?.identity === control.identity && control.checks.some(check => ["OSV", "WPScan", "WPVulnerability", "Trivy", "npm audit"].includes(check.tool));
  }) || false;
}
