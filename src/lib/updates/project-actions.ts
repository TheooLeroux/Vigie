import { allowsAutomaticMaintenance } from "./capabilities";
import type { PreviewTarget } from "./preview-targets";
import type { UpdateState } from "./types";

type UpdateChoice = { id: string; label: string } & (
  { preview: PreviewTarget } | { targetIds: string[] }
);

export function projectUpdateActions(state: UpdateState | null) {
  const choices: UpdateChoice[] = [];
  const regular: string[] = [];
  const images: UpdateChoice[] = [];
  const reasons = new Map<string, string>();
  for (const target of state?.targets ?? []) {
    const preview = target.provider === "vercel" && state?.previews?.find(item =>
      item.connectionId === target.connectionId && item.remoteId === target.remoteId);
    if (state?.blockedTargetIds?.includes(target.id)) {
      reasons.set(target.id, "La dernière publication doit être vérifiée.");
    } else if (preview && !preview.reason) {
      choices.push({ id: target.id, label: target.name + " · Vercel", preview });
    } else if (state?.enabled && allowsAutomaticMaintenance(target)) {
      regular.push(target.id);
      if (target.mode === "image") images.push({ id: target.id, label: "Image " + target.name, targetIds: [target.id] });
    } else {
      reasons.set(target.id, (preview && preview.reason) || target.unavailable || state?.disabledReason || target.capability?.reason || "Mise à jour indisponible.");
    }
  }
  if (regular.length) {
    choices.unshift({ id: "services", label: choices.length ? "Autres services éligibles" : "Tous les services éligibles", targetIds: regular });
    if (regular.length > 1) choices.push(...images);
  }
  return { choices, reasons };
}
