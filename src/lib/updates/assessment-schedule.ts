import { assessmentInterval } from "./assessment";
import type { UpdateRun } from "./types";

const hour = 3600_000;
// Leave room for a late scheduler, the two-worker queue and the build itself.
export const renewalAge = assessmentInterval - 3 * hour;
const retryDelays = [30 * 60_000, 3 * hour];
export const interruptedAssessment = "Bilan préalable interrompu : aucun résultat actuel confirmé, aucune installation effectuée.";

export function unavailableNpmPackage(message: string) {
  return /^Catalogue npm de ((?:@[a-z0-9._-]+\/)?[a-z0-9._-]+) temporairement indisponible \(HTTP (?:408|429|500|502|503|504)\)\.$/i.exec(message)?.[1];
}

function temporaryDelay(run: UpdateRun) {
  if (run.stage !== "failed" || run.assessmentOrigin === "maintenance" ||
      run.results.some(r => r.commit || r.deploymentId || r.backup || r.stage === "attention")) return;
  if (run.message === interruptedAssessment) return 0;
  const failed = run.results.filter(r => r.stage !== "completed");
  if (!failed.length) return;
  let delay = 0;
  for (const result of failed) {
    if (result.stage !== "failed") return;
    const seconds = result.retryReadAfterSeconds;
    if (seconds !== undefined && Number.isFinite(seconds) && seconds >= 0) delay = Math.max(delay, seconds * 1000);
    // Older reports have no structured retry field. Do not match generic
    // HTTP errors: a 500 on a candidate homepage is a functional failure.
    else if (!unavailableNpmPackage(result.message)) return;
  }
  return delay;
}

export function assessmentSchedule(last?: UpdateRun | null, now = Date.now()) {
  if (!last) return "renew";
  if (last.purpose !== "assessment" || !["completed", "failed"].includes(last.stage)) return "wait";
  const age = now - Date.parse(last.updatedAt);
  if (last.stage === "completed") return age >= renewalAge ? "renew" : "wait";
  const delay = temporaryDelay(last);
  if (delay !== undefined && age < delay) return "wait";
  if (age >= assessmentInterval) return "renew";
  const backoff = retryDelays[last.assessmentRetry?.attempt ?? 0];
  return delay !== undefined && backoff !== undefined && age >= backoff ? "retry" : "wait";
}
