import type { AutomaticControl } from "../automatic-control-state";
import type { UpdateTarget } from "./types";
import { ApiError } from "../api-error";

export function qualifiedDependencies(target: UpdateTarget, control?: AutomaticControl) {
  const q = control?.sourceQualification;
  if (!q) return;
  if (target.mode !== "git" || q.family !== "node" || (q.sharedLock && !(q.lock === "pnpm-lock.yaml" && !target.root && target.standalonePnpm?.commit === q.commit)) || !q.scripts.includes("build") ||
      !q.manifests.includes("package.json") || !["package-lock.json", "npm-shrinkwrap.json", "pnpm-lock.yaml"].includes(q.lock ?? "")) return;
  const [id, project, connection, repository, root, deployments] = JSON.parse(control!.identity);
  if (control!.error || id !== target.id || project !== target.projectId || connection !== target.connectionId ||
      repository !== q.repository || repository.toLowerCase() !== target.repository?.toLowerCase() ||
      root !== target.root || root !== q.root || !Array.isArray(deployments) || deployments.length !== 1 ||
      deployments[0][1] !== q.commit || !/^[a-f0-9]{40}$/.test(q.commit))
    throw new ApiError("La récolte ne correspond plus aux sources de ce service.", 409);
  return { manager: q.lock === "pnpm-lock.yaml" ? "pnpm" as const : "npm" as const,
    framework: q.staticFramework, commit: q.commit, deploymentId: String(deployments[0][0]) };
}
