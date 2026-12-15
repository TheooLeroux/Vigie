import { isDeepStrictEqual } from "node:util";
import { createHash } from "node:crypto";
import { automaticControlFresh, type AutomaticControl } from "../automatic-control-state";
import type { UpdateRun } from "./types";

// Ignore timestamps, ordering and non-actionable scanner output. A failed
// read is never treated as evidence of a newly available version.
export function catalogRevision(control: AutomaticControl | undefined, source: string | undefined, now: number) {
  if (!control || !source || source !== control.identity || !automaticControlFresh(control, now)) return;
  const fixes = control.checks.flatMap(check => check.findings.flatMap(finding =>
    finding.fixedVersions?.map(version => [finding.package, finding.id, version].join("@")) || []));
  return createHash("sha256").update(JSON.stringify([
    [...new Set(control.updates)].sort(), [...new Set(fixes)].sort(),
  ])).digest("hex");
}

export function assessmentInputsChanged(previous: UpdateRun, next: UpdateRun) {
  return previous.assessmentEngine !== next.assessmentEngine ||
    Object.entries(next.assessmentCatalogs || {}).some(([id, revision]) => previous.assessmentCatalogs?.[id] !== revision) ||
    !isDeepStrictEqual(previous.assessmentSources, next.assessmentSources) ||
    !isDeepStrictEqual(previous.targets, next.targets) ||
    !isDeepStrictEqual(previous.reviewOnlyIds, next.reviewOnlyIds) ||
    !isDeepStrictEqual(previous.excludedTargets, next.excludedTargets);
}

// A shared build can be postponed only if every target independently
// failed the same deterministic prerequisite on both attempts.
export function deferRepeatedAssessment(next: UpdateRun, history: UpdateRun[]) {
  const [last, before] = history;
  if (!last || !before || last.id === before.id || next.purpose !== "assessment" || next.requestId ||
      !next.assessmentEngine || next.reviewOnlyIds?.length || next.excludedTargets?.length ||
      !next.targets.length || new Set(next.targets.map(t => t.id)).size !== next.targets.length) return false;
  const elapsed = Date.parse(next.createdAt) - Date.parse(last.updatedAt);
  if (!(elapsed >= 0 && elapsed < 48 * 3600_000)) return false;
  if (![last, before].every(run => isDeepStrictEqual(run.assessmentCatalogs, next.assessmentCatalogs) && run.projectId === next.projectId && run.purpose === "assessment" &&
      run.stage === "failed" && run.results.length === next.targets.length && !assessmentInputsChanged(run, next))) return false;
  return next.targets.every(target => {
    if (!next.assessmentSources?.[target.id] || target.mode !== "git") return false;
    const a = last.results.find(r => r.targetId === target.id);
    const b = before.results.find(r => r.targetId === target.id);
    return a?.stage === "failed" && b?.stage === "failed" && !a.review && !b.review && a.message === b.message &&
      /ERR_PNPM_UNSUPPORTED_ENGINE|GIT_METADATA|EBADENGINE|Le script build:vercel doit être qualifié|La source de ce déploiement statique n’est pas celle du service sélectionné|configuration Vercel personnalisée|sortie hébergée contient des fonctions|commandes de construction personnalisées|constructeur actif NIXPACKS/.test(a.message);
  });
}

export function changedBlockedSource(previous: UpdateRun, candidate: UpdateRun) {
  return previous.stage === "completed" && previous.results.some(r => {
    const source = candidate.assessmentSources?.[r.targetId];
    if (!r.review?.blocker || !source || !previous.assessmentSources?.[r.targetId]) return false;
    const target = candidate.targets.find(t => t.id === r.targetId);
    if (!target) return false;
    const old = previous.targets.find(t => t.id === r.targetId);
    const revision = candidate.assessmentCatalogs?.[r.targetId];
    return previous.assessmentSources[r.targetId] !== source ||
      (!!candidate.assessmentEngine && previous.assessmentEngine !== candidate.assessmentEngine) ||
      (!!revision && previous.assessmentCatalogs?.[r.targetId] !== revision) ||
      !isDeepStrictEqual(old, target) ||
      !!previous.reviewOnlyIds?.includes(target.id) !== !!candidate.reviewOnlyIds?.includes(target.id);
  });
}
