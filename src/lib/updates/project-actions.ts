import { allowsAutomaticMaintenance, executionGroup } from "./capabilities";
import { ApiError } from "../api-error";
import type { PreviewTarget } from "./preview-targets";
import type { UpdateState, UpdateTarget } from "./types";

export function projectUpdateActions(state: UpdateState | null) {
  const hosted: PreviewTarget[] = [];
  const regular: string[] = [];
  const reasons = new Map<string, string>();
  for (const target of state?.targets ?? []) {
    const preview = target.provider === "vercel" && state?.previews?.find(item =>
      item.connectionId === target.connectionId && item.remoteId === target.remoteId);
    if (target.sourceBlock) {
      reasons.set(target.id, target.sourceBlock);
    } else if (state?.blockedTargetIds?.includes(target.id)) {
      reasons.set(target.id, "La dernière publication doit être vérifiée.");
    } else if (target.mode === "wordpress" && state?.failedInspectionIds?.includes(target.id)) {
      reasons.set(target.id, "L’agent WordPress n’a pas terminé son inspection. Vérifiez PHP et WP-CLI dans les journaux de l’hébergement, puis relancez le bilan sans installation.");
    } else if (target.browserValidation) {
      if (preview && !preview.reason && state?.enabled && allowsAutomaticMaintenance(target)) regular.push(target.id);
      else reasons.set(target.id, (preview && preview.reason) || target.unavailable || state?.disabledReason || "La vérification navigateur est indisponible.");
    } else if (preview && !preview.reason) {
      hosted.push(preview);
    } else if (state?.enabled && allowsAutomaticMaintenance(target)) {
      regular.push(target.id);
    } else {
      reasons.set(target.id, (preview && preview.reason) || target.unavailable || state?.disabledReason || target.capability?.reason || "Mise à jour indisponible.");
    }
  }
  return { hosted, regular, reasons };
}

// Match the worker's dependency groups when a user selects part of a project.
export function updateGroups(state: UpdateState) {
  const { reasons } = projectUpdateActions(state);
  const groups = new Map<string, UpdateTarget[]>();
  for (const target of state.targets) {
    if (reasons.has(target.id)) continue;
    const key = executionGroup(target, state.automaticControls?.find(control => control.targetId === target.id)?.sourceQualification);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key)!.push(target);
  }
  return [...groups.values()];
}

export function selectedActions(state: UpdateState, targetIds?: string[]) {
  const actions = projectUpdateActions(state);
  if (!targetIds) return actions;
  const ids = new Set(targetIds);
  const selected = updateGroups(state).filter(group => group.some(t => ids.has(t.id))).flat();
  if (!ids.size || ids.size !== targetIds.length || selected.length !== ids.size || selected.some(t => !ids.has(t.id)))
    throw new ApiError("La sélection a changé ou sépare des services liés. Actualisez le projet et vérifiez les services sélectionnés.", 409);
  return { ...actions, regular: actions.regular.filter(id => ids.has(id)),
    hosted: actions.hosted.filter(p => selected.some(t => t.provider === "vercel" && t.remoteId === p.remoteId && t.connectionId === p.connectionId)) };
}
