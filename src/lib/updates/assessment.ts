import { automaticControlFresh, controlSource } from "../automatic-control-state";
import type { ProjectObservationDetail } from "../types";
import { verifiedImageNoChange } from "./image-policy";
import { remainingNpmFindings, type UpdateResult, type UpdateRun, type UpdateState, type UpdateTarget } from "./types";

export const assessmentInterval = 24 * 60 * 60_000;
export const noAssessmentTargetMessage = "Aucun service admissible au bilan. Consultez les blocs à qualifier ou les services rattachés au projet.";

export function assessmentHasNoTarget(run: UpdateRun) {
  return run.purpose === "assessment" && run.stage === "completed" && run.targets.length === 0 && run.results.length === 0;
}

export function finishAssessment(result: UpdateResult, changes: string[], limitation?: string) {
  result.assessment = { changes: [...new Set(changes)], ...(limitation ? { limitation } : {}) };
  result.stage = "completed";
  result.message = changes.length ? "Une proposition stable a passé les contrôles avant installation." : "Aucune meilleure combinaison stable retenue par le parcours de maintenance.";
  if (remainingNpmFindings(result).length) result.message += " Des failles npm restent à corriger. Le détail des alertes et du gain est disponible dans les contrôles.";
}

export function currentAssessmentEvidence(detail: ProjectObservationDetail, state?: UpdateState | null, now = Date.now()) {
  const run = state?.assessment;
  if (!run || run.purpose !== "assessment" || !["completed", "failed"].includes(run.stage)) return [];
  const age = now - Date.parse(run.updatedAt);
  if (!Number.isFinite(age) || age < 0 || age >= assessmentInterval) return [];
  return run.results.filter(result => {
    const target = state!.targets.find(target => target.id === result.targetId);
    if (!target || !run.assessmentSources?.[target.id]) return false;
    if (result.review) {
      const control = state!.automaticControls?.find(c => c.targetId === target.id);
      if (!run.reviewOnlyIds?.includes(target.id) || !control || control.identity !== run.assessmentSources[target.id] ||
          !automaticControlFresh(control, now) || result.review.blocker !== target.unavailable) return false;
    }
    if (state!.runs.some(update => Date.parse(update.updatedAt) > Date.parse(run.createdAt) && update.targets.some(selected => selected.id === target.id))) return false;
    const source = controlSource(target, detail, now);
    if (result.assessment?.sourceCommit && target.repository && source?.commit !== result.assessment.sourceCommit) return false;
    return source?.identity === run.assessmentSources[target.id];
  });
}

export function currentAssessmentResults(detail: ProjectObservationDetail, state?: UpdateState | null, now = Date.now()) {
  return currentAssessmentEvidence(detail, state, now).filter(result => result.stage === "completed" && !result.preflightOnly && !result.review && result.assessment);
}

export function failedWordPressInspections(detail: ProjectObservationDetail, state: UpdateState) {
  return currentAssessmentEvidence(detail, state)
    .filter(result => result.stage === "failed" && /contrôle WordPress.*command_failed/i.test(result.message) &&
      state.targets.some(t => t.id === result.targetId && t.mode === "wordpress"))
    .map(result => result.targetId);
}

// Report only manifest version declarations and known version files. No source
// code, registry credentials or environment values enter the public assessment.
export function nodeAssessmentChanges(target: UpdateTarget, before: Record<string, any>, after: Record<string, any>, paths: string[]) {
  const prefix = target.root ? target.root + "/" : "";
  const selected = paths.filter(path => path.startsWith(prefix) && !path.slice(prefix.length).includes("/"));
  const changes: string[] = [];
  for (const section of ["dependencies", "devDependencies", "optionalDependencies", "engines"])
    for (const [name, version] of Object.entries(after[section] || {})) {
      const previous = before[section]?.[name];
      const safeVersion = (value: string) => /^[v~^<>= *|\d][\dA-Za-z v~^<>=.*+|_-]{0,99}$/.test(value) ? value : "déclaration modifiée";
      if (typeof previous === "string" && typeof version === "string" && previous !== version) changes.push(`${name} : ${safeVersion(previous)} → ${safeVersion(version)} (déclaration ${section})`);
    }
  if (selected.some(path => /(^|\/)(package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|yarn\.lock)$/.test(path))) changes.push("Verrou des dépendances actualisé et validé.");
  for (const path of selected.filter(path => /(^|\/)(Dockerfile|\.nvmrc|\.node-version)$/.test(path))) changes.push(`${path.slice(prefix.length)} : version de l’environnement actualisée et validée.`);
  if (selected.length && !changes.length) changes.push(`Fichiers de versions actualisés et validés : ${selected.map(path => path.slice(prefix.length)).join(", ")}.`);
  return changes;
}

export function assessmentResultIsSafe(result: UpdateResult) {
  if (result.preflightOnly || result.review) return false;
  if (result.assessment?.changes.length === 0 && verifiedImageNoChange(result)) return true;
  const finalScans = new Map(result.checks?.filter(check => check.phase === "candidate" && ["OSV", "Trivy"].includes(check.tool)).map(check => [check.tool, check]));
  return result.stage === "completed" && !!result.assessment && !result.commit && !result.deploymentId && !result.backup
    && !!result.checks?.some(check => check.phase === "candidate")
    && !result.checks.some(check => check.status === "blocked" && (check.phase !== "candidate" || (finalScans.get(check.tool) || check) === check));
}

export function wordpressAssessmentChanges(plan: { removePlugins?: string[]; wordpress: { current: string; target: string }; plugins: { slug: string; current: string; target: string }[]; themes: { slug: string; current: string; target: string }[] }) {
  return [
    ...(plan.wordpress.current !== plan.wordpress.target ? [`WordPress : ${plan.wordpress.current} → ${plan.wordpress.target}`] : []),
    ...[...plan.plugins, ...plan.themes].filter(item => item.current !== item.target).map(item => `${item.slug} : ${item.current} → ${item.target}`),
    ...(plan.removePlugins || []).map(slug => `Retrait autorisé de ${slug}`),
  ];
}
