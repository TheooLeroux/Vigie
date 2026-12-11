import { allowsAutomaticMaintenance } from "./capabilities";
import type { PreviewTarget } from "./preview-targets";
import type { UpdateState } from "./types";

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
