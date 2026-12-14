import type { VercelProjectView } from "../vercel-types";
import type { Project, ProjectObservationDetail } from "../types";
import type { UpdateState } from "./types";
import { qualifiedDependencies } from "./qualified-dependencies";
import type { AutomaticControl } from "../automatic-control-state";

export type PreviewRun = {
  requestId: string;
  environment?: "production" | "preview";
  productionId: string;
  commit: string;
  startedAt: string;
  nextCheckAt?: string;
  productionObservation?: { id: string; at: string };
  stopPhase?: "before" | "after";
  diagnostic?: string;
  previewId?: string; // Records written before production builds were introduced.
  deploymentId?: string;
  state: "starting" | "building" | "ready" | "built" | "failed";
  message: string;
  url?: string;
  lockDigest?: string;
  previousLockDigest?: string;
  sourceIncompatible?: boolean;
  configurationIncompatible?: boolean;
  databaseChecks?: import("./types").UpdateCheck[];
  manager?: "npm" | "pnpm";
  nodeVersion?: string;
  autoPromote?: boolean;
  hostedRoutes?: number;
  runtimeProfile?: string;
  archiveTree?: string;
  staticFramework?: "astro" | "vite" | "create-react-app";
  expectedVersions?: Record<string, string>;
  npmAllowances?: import("./hosted-npm-plan").HostedNpmPlan["allowances"];
  npmOverrides?: import("./hosted-npm-plan").HostedNpmPlan["overrides"];
  changes?: { name: string; from: string; to: string }[];
};
export type PreviewTarget = {
  remoteId: string; connectionId: string; name: string; reason: string; run?: PreviewRun;
};

export function sourceBlock(run: PreviewRun | undefined, commit?: string | null, deploymentId?: string | null) {
  return run?.environment === "production" && run.state === "failed" && run.sourceIncompatible &&
    (run.archiveTree ? !deploymentId || deploymentId === run.productionId : !commit || commit === run.commit) && (!run.configurationIncompatible || !deploymentId || deploymentId === run.productionId) ? run.message : undefined;
}

export const qualificationPending = "Le dernier contrôle des dépendances ne correspond pas au déploiement actif. Actualisez les relevés avant de relancer le bilan ou la mise à jour.";

// Provider refresh can finish before the dependency scan for a new build.
function staleQualification(target: UpdateState["targets"][number], remote?: VercelProjectView, control?: AutomaticControl) {
  const production = remote?.production;
  if (!production || production.state !== "READY" || target.sharedLock || target.vercelArchive ||
      target.mode !== "git" || !control?.sourceQualification) return false;
  // Older static reports identify the deployment directly. Check both fields
  // here and keep the provider's full preflight mandatory before publication.
  if (control.identity === production.id) return !!control.error || control.sourceQualification.commit !== production.commit;
  try {
    const profile = qualifiedDependencies(target, control);
    return !!profile && (profile.commit !== production.commit || profile.deploymentId !== production.id);
  } catch { return true; }
}

export function applySourceBlocks(targets: UpdateState["targets"], remotes: readonly VercelProjectView[], saved: { connection_id: string; remote_id: string; data: string }[], controls: readonly (AutomaticControl | null)[] = []) {
  for (const target of targets) {
    if (target.provider !== "vercel") continue;
    const row = saved.find(s => s.connection_id === target.connectionId && s.remote_id === target.remoteId);
    const remote = remotes.find(r => r.connectionId === target.connectionId && r.id === target.remoteId);
    const reason = (row && sourceBlock(JSON.parse(row.data), remote?.production?.commit, remote?.production?.id)) ||
      (!target.sharedLock && remote && buildConfigurationConflict(remote)) ||
      (!target.sourceBlock && staleQualification(target, remote, controls.find(c => c?.targetId === target.id) ?? undefined) && qualificationPending);
    if (reason) { target.sourceBlock = reason; target.unavailable = reason; }
  }
}

export function buildConfigurationConflict(remote: Pick<VercelProjectView, "nodeBranch" | "production" | "requiresBuildQualification">) {
  if (remote.requiresBuildQualification || remote.production?.requiresBuildQualification)
    return "Le script build:vercel doit être qualifié séparément avant de lancer un candidat de production.";
  const active = remote.production?.nodeBranch;
  return active && remote.nodeBranch && active !== remote.nodeBranch
    ? `Node ${active} en production et ${remote.nodeBranch} dans les paramètres Vercel. Alignez les versions puis actualisez le relevé.`
    : undefined;
}

function reason(project: Project, remote: VercelProjectView, staticFramework?: string, archive = false, assessment = false) {
  if (project.lifecycle !== "active") return "Projet archivé.";
  if (!remote.configured || remote.missingSince || remote.connectionError) return "Connexion Vercel à actualiser.";
  const framework = remote.framework ?? remote.production?.framework;
  const mixed = framework === "vite" || framework === "create-react-app";
  if (staticFramework ? framework && framework !== staticFramework : framework !== "nextjs" && !mixed) return remote.framework
    ? `Framework ${remote.framework}. Le moteur prend en charge Next.js.`
    : "Framework du projet à confirmer dans Vercel.";
  if (remote.rootDirectory || remote.customBuildSettings && !mixed) return "Configuration de build personnalisée à qualifier.";
  if (remote.production?.state !== "READY" || (!archive && (!remote.production.commit || !remote.repository ||
      remote.repository.toLowerCase() !== remote.production.repository?.toLowerCase()))) return "Source de la production à confirmer dans Vercel.";
  const conflict = buildConfigurationConflict(remote);
  if (conflict) return conflict;
  if (!assessment && process.env.VIGIE_UPDATES_ENABLED !== "1") return "Mises à jour désactivées.";
  return "";
}

export function previewTargets(project: Project, detail: ProjectObservationDetail | null, updates: Pick<UpdateState, "targets"> | null, includeStatic = false, assessment = false): PreviewTarget[] {
  const staticTarget = (id: string, connection: string) => includeStatic && updates?.targets.find(t => t.remoteId === id && t.connectionId === connection && !t.unavailable && t.capability?.adapter === "node-static")?.capability?.staticFramework || undefined;
  return (detail?.vercel ?? []).filter(remote => !remote.excluded && updates?.targets.some(t =>
    t.remoteId === remote.id && t.connectionId === remote.connectionId && t.provider === "vercel" &&
    !t.sharedLock && t.capability?.family === "node" && (t.capability.workload === "web" || staticTarget(remote.id, remote.connectionId))))
    .map(remote => ({ remoteId: remote.id, connectionId: remote.connectionId, name: remote.name,
      reason: updates?.targets.find(t => t.provider === "vercel" && t.remoteId === remote.id && t.connectionId === remote.connectionId)?.sourceBlock || (detail?.routing?.held?.includes(`vercel:${remote.id}`) ? "Ce service ne correspond plus à la destination publique confirmée." : reason(project, remote, staticTarget(remote.id, remote.connectionId), updates?.targets.some(t => t.connectionId === remote.connectionId && t.remoteId === remote.id && t.vercelArchive?.kind === "vite"), assessment)) }));
}
