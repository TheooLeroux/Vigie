import type { VercelProjectView } from "../vercel-types";
import type { Project, ProjectObservationDetail } from "../types";
import type { UpdateState } from "./types";

export type PreviewRun = {
  requestId: string;
  environment?: "production" | "preview";
  productionId: string;
  commit: string;
  startedAt: string;
  nextCheckAt?: string;
  previewId?: string; // Records written before production builds were introduced.
  deploymentId?: string;
  state: "starting" | "building" | "ready" | "built" | "failed";
  message: string;
  url?: string;
  lockDigest?: string;
  previousLockDigest?: string;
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

function reason(project: Project, remote: VercelProjectView, staticFramework?: string, archive = false) {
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
  if (process.env.VIGIE_UPDATES_ENABLED !== "1") return "Mises à jour désactivées.";
  return "";
}

export function previewTargets(project: Project, detail: ProjectObservationDetail | null, updates: Pick<UpdateState, "targets"> | null, includeStatic = false): PreviewTarget[] {
  const staticTarget = (id: string, connection: string) => includeStatic && updates?.targets.find(t => t.remoteId === id && t.connectionId === connection && !t.unavailable && t.capability?.adapter === "node-static")?.capability?.staticFramework || undefined;
  return (detail?.vercel ?? []).filter(remote => !remote.excluded && updates?.targets.some(t =>
    t.remoteId === remote.id && t.connectionId === remote.connectionId && t.provider === "vercel" &&
    !t.sharedLock && t.capability?.family === "node" && (t.capability.workload === "web" || staticTarget(remote.id, remote.connectionId))))
    .map(remote => ({ remoteId: remote.id, connectionId: remote.connectionId, name: remote.name,
      reason: detail?.routing?.held?.includes(`vercel:${remote.id}`) ? "Ce service ne correspond plus à la destination publique confirmée." : reason(project, remote, staticTarget(remote.id, remote.connectionId), updates?.targets.some(t => t.connectionId === remote.connectionId && t.remoteId === remote.id && t.vercelArchive?.kind === "vite")) }));
}
