import { randomUUID } from "node:crypto";
import { bilanRailway, francofilRailway, nesRailway } from "../../scripts/platform-backup-targets";
import { activityDay } from "./activity-model";
import { list, log } from "./db";
import { claimDaily, scheduledSite } from "./daily-schedule";
import { ApiError } from "./http";
import { backupSiteOptions } from "./manual-backup";
import { readProjectObservationBatch } from "./project-observation-batch";
import type { Project } from "./types";
import { allowsAutomaticMaintenance } from "./updates/capabilities";
import { applySourceBlocks, previewTargets } from "./updates/preview-targets";
import { savedPreviews, startProductionUpdate } from "./updates/preview-service";
import { startProjectUpdate } from "./updates/service";
import { updateRunner } from "./updates/github";
import { activeUpdateStages } from "./updates/types";

type Backup = { scope: string; site: string };
export async function dailyTargets(projectId?: string) {
  const projects = await list<Project>("projects", "live");
  const active = projects.filter(p => p.lifecycle === "active" && (!projectId || p.id === projectId));
  const [inventory, options] = await Promise.all([readProjectObservationBatch(active, projects), backupSiteOptions()]);
  const profiles = { nes: nesRailway, bilan: bilanRailway, francofil: francofilRailway };
  const saved = await savedPreviews(active.filter(p => inventory.get(p.id)?.detail.vercel?.length).map(p => p.id));
  return active.map(p => {
    const row = inventory.get(p.id);
    const backups: Backup[] = options.filter(option => option.projectId === p.id).map(option => {
      const [scope, site] = option.value.split(":");
      return { scope, site };
    });
    for (const [scope, profile] of Object.entries(profiles)) {
      if (p.id === profile.projectId && row?.detail.railway?.some(r => r.id === profile.remoteId && r.configured && !r.missingSince && !r.connectionError))
        backups.push({ scope, site: "" });
    }
    const updates = row?.updates;
    if (updates) applySourceBlocks(updates.targets, row?.detail.vercel ?? [], saved.filter(r => r.project_id === p.id), updates.automaticControls);
    const previews = previewTargets(p, row?.detail ?? null, updates ?? null);
    const matching = (t: {connectionId:string;remoteId:string}, other: {connectionId:string;remoteId:string}) =>
      t.remoteId === other.remoteId && t.connectionId === other.connectionId;
    const hosted = previews.filter(p => !p.reason && !updates?.targets.some(t => t.browserValidation && matching(t,p)));
    const regular = updates?.enabled ? updates.targets.filter(t => allowsAutomaticMaintenance(t) &&
      (!t.browserValidation || previews.some(p => matching(t,p) && !p.reason)) &&
      !hosted.some(h => t.provider === "vercel" && h.remoteId === t.remoteId && h.connectionId === t.connectionId)).map(t => t.id) : [];
    const busy = updates?.runs.some(run => activeUpdateStages.includes(run.stage) || run.stage === "attention");
    return { projectId: p.id, name: p.name, backups, hosted, regular, busy: !!busy };
  });
}
export async function dailyCatalog() {
  const runner = !!updateRunner();
  return (await dailyTargets()).map(t => ({ projectId: t.projectId, name: t.name, backup: runner && !!t.backups.length,
    update: runner && !!(t.hosted.length || t.regular.length) })).sort((a,b) => a.name.localeCompare(b.name, "fr"));
}
export async function runDailyPhase(phase: "prepare" | "update", slot: string, revision: string, projectId: string) {
  const site = await scheduledSite(slot, revision, projectId);
  if (!site || (phase === "update" && !site.update)) return { proceed: false, backups: [] };
  const target = (await dailyTargets(projectId))[0];
  if (!target) return { proceed: false, backups: [] };
  const day = activityDay(slot);
  // Recheck consent after inventory reads, just before claiming external work.
  if (!await scheduledSite(slot, revision, projectId)) return { proceed: false, backups: [] };
  if (phase === "prepare") {
    if (site.backup && !target.backups.length) throw new ApiError("Aucune sauvegarde disponible pour ce site.", 409);
    const proceed = await claimDaily("prepare:" + projectId, day);
    return { proceed, update: proceed && site.update, backups: proceed && site.backup ? target.backups : [] };
  }
  if (target.busy) throw new ApiError("Une maintenance est en cours ou demande une vérification.", 409);
  if (!target.hosted.length && !target.regular.length) throw new ApiError("Aucun service éligible à la mise à jour.", 409);
  if (!await claimDaily("update:" + projectId, day)) return { proceed: false };
  for (const hosted of target.hosted) {
    const run = await startProductionUpdate({ projectId, connectionId: hosted.connectionId, remoteId: hosted.remoteId }, randomUUID());
    if (!run) throw new ApiError("Le lancement Vercel reste à vérifier.", 502);
    if (run.state === "failed") throw new ApiError(run.message, 409);
  }
  if (target.regular.length) {
    const run = await startProjectUpdate({ projectId, targetIds: target.regular });
    if (run.stage === "failed") throw new ApiError(run.message, 409);
  }
  await log("live", "updates.daily_requested", "Mise à jour quotidienne demandée.", projectId);
  return { proceed: true };
}
