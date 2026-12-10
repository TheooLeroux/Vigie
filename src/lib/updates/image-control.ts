import { controlSource, type AutomaticControl } from "../automatic-control-state";
import { writeAutomaticControl } from "../automatic-control-storage";
import { observedProjectDetail } from "../project-observations";
import { railwayRuntimeDeployments } from "../railway-status";
import type { ProjectDetail } from "../types";
import type { UpdateResult, UpdateRun, UpdateTarget } from "./types";
import { normalizeImageDigest } from "../image-reference";
import { verifiedImageNoChange } from "./image-policy";

export function completedImageControl(target: UpdateTarget, result: UpdateResult, detail: ProjectDetail): AutomaticControl | null {
  const image = result.imageUpdate, source = controlSource(target, detail);
  const noChange = verifiedImageNoChange(result);
  const deploymentId = noChange ? result.previousDeploymentId : image?.verified?.deploymentId;
  const digest = noChange ? image?.digest : image?.verified?.digest;
  const check = result.checks?.findLast(check => check.tool === "Trivy" && check.phase === (noChange ? "before" : "after"));
  const service = detail.railway?.find(project => project.connectionId === target.connectionId)?.services.find(service => service.id === target.remoteId && service.environmentId === target.environmentId);
  const active = service && railwayRuntimeDeployments(service);
  if (result.stage !== "completed" || !deploymentId || !digest || !noChange && result.deploymentId !== deploymentId ||
      !source?.image || source.image !== image?.candidate || !check || check.scope !== source.image || check.status === "blocked" ||
      active?.length !== 1 || active[0].id !== deploymentId || normalizeImageDigest(active[0].evidence?.imageDigest) !== digest) return null;
  return { targetId: target.id, identity: source.identity, attemptedAt: check.checkedAt, checkedAt: check.checkedAt, checks: [check], updates: [], warnings: [...result.warnings], securityCoverage: { scope: "image", deploymentId, limitations: ["Paquets de l’image contrôlés. Les données, les volumes et les parcours métier restent hors de ce rapport."] } };
}
export async function recordCompletedImageControls(run: UpdateRun, dependencies = { detail: observedProjectDetail, write: writeAutomaticControl }) {
  const images = run.targets.filter(target => target.mode === "image" && run.results.some(result => result.targetId === target.id && result.stage === "completed" && (result.imageUpdate?.verified || verifiedImageNoChange(result))));
  if (!images.length) return [] as string[];
  // A synchronization failure cannot turn an old image's scan into proof for the
  // new one. The normal monitoring workflow will retry the missing observation.
  const pending: string[] = [];
  try {
    const detail = await dependencies.detail(run.projectId, "live");
    for (const target of images) {
      const control = completedImageControl(target, run.results.find(result => result.targetId === target.id)!, detail);
      try { if (control) await dependencies.write(control); else pending.push(target.id); }
      catch { pending.push(target.id); }
    }
  } catch { return images.map(target => target.id); }
  return pending;
}
