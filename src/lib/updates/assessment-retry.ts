import { isDeepStrictEqual } from "node:util";
import type { UpdateRun } from "./types";

export function assessmentInputsChanged(previous: UpdateRun, next: UpdateRun) {
  return previous.assessmentEngine !== next.assessmentEngine ||
    !isDeepStrictEqual(previous.assessmentSources, next.assessmentSources) ||
    !isDeepStrictEqual(previous.targets, next.targets) ||
    !isDeepStrictEqual(previous.reviewOnlyIds, next.reviewOnlyIds) ||
    !isDeepStrictEqual(previous.excludedTargets, next.excludedTargets);
}

// Only deterministic build prerequisites. Never postpone a network retry,
// an installation, a catalogue review or a second service in the same project.
export function deferRepeatedAssessment(next: UpdateRun, history: UpdateRun[]) {
  const [last, before] = history;
  if (!last || !before || next.purpose !== "assessment" || next.requestId || next.targets.length !== 1 ||
      !next.assessmentEngine || next.reviewOnlyIds?.length || next.excludedTargets?.length) return false;
  const target = next.targets[0];
  if (!next.assessmentSources?.[target.id] || target.mode !== "git") return false;
  const elapsed = Date.parse(next.createdAt) - Date.parse(last.updatedAt);
  if (!(elapsed >= 0 && elapsed < 48 * 3600_000)) return false;
  const reason = last.results[0]?.message;
  return !!reason && /ERR_PNPM_UNSUPPORTED_ENGINE|GIT_METADATA|configuration Vercel personnalisée|sortie hébergée contient des fonctions|commandes de construction personnalisées|constructeur actif NIXPACKS/.test(reason)
    && [last, before].every(run => run.projectId === next.projectId && run.purpose === "assessment" &&
      run.stage === "failed" && run.results.length === 1 && run.results[0].targetId === target.id &&
      run.results[0].stage === "failed" && run.results[0].message === reason && !assessmentInputsChanged(run, next));
}
