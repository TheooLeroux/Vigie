import { randomUUID } from "node:crypto";
import { z } from "zod";
import { auditActor, withAuditActor } from "../audit-context";
import { log, requireProject, transaction } from "../db";
import { ApiError } from "../http";
import { dispatchAssessment, dispatchUpdate, githubRequest, updateRunner } from "./github";
import { readUpdateHistory, readUpdateRun, readUpdateSource, updateStorage, writeUpdateRun, writeUpdateSource } from "./storage";
import { projectTargetSnapshot, updateScope, updateTargets } from "./targets";
import { applySourceBlocks, previewTargets } from "./preview-targets";
import { selectedActions } from "./project-actions";
import { servicePublication } from "./publication-status";
import { savedPreviews, startProductionUpdate } from "./preview-service";
import { activeUpdateStages, type UpdateRun, type UpdateState } from "./types";
import { currentSourceDeployment } from "./providers";
import { isPostgres } from "../storage";
import { cpanelAgentFiles, assertAgentRunStopped } from "./wordpress-agent";
import { withHostingCredentials } from "../hosting-connections";
import type { SourceSettings } from "./types";
import { currentWordPressSecurity } from "./wordpress-current-security";
import { readAutomaticControl, readAutomaticControls } from "../automatic-control-storage";
import { allowsAutomaticMaintenance, wordpressSuspended, vercelNodeSuspended } from "./capabilities";
import { refreshProjectHosting } from "./refresh-hosting";
import { observedProjectDetail } from "../project-observations";
import { controlSource } from "../automatic-control-state";
import { railwayTrackingState } from "../railway";
import { railpackImageIdentity } from "./railpack-image-report";
import { projectRailpackReports } from "./railpack-image-control";
import { assessmentHasNoTarget, noAssessmentTargetMessage, failedWordPressInspections } from "./assessment";
import type { ProjectObservationDetail } from "../types";
import { catalogRevision, changedBlockedSource, deferRepeatedAssessment, assessmentInputsChanged } from "./assessment-retry";
import { reviewKind } from "./review-eligibility";
import { assessmentSchedule } from "./assessment-schedule";

function eligibleForAssessment(detail: ProjectObservationDetail, targets: UpdateState["targets"]) {
  const hosted = previewTargets(detail.project, detail, { targets }, true, true);
  return targets.filter(t => allowsAutomaticMaintenance(t) ||
    (t.provider === "vercel" && !t.sharedLock && !t.sourceBlock && t.unavailable === vercelNodeSuspended &&
      hosted.some(h => h.connectionId === t.connectionId && h.remoteId === t.remoteId && !h.reason)));
}

function attentionScopes(run: UpdateRun) {
  const targets = run.targets || [];
  const uncertain = targets.filter(target => run.results?.some(result => result.targetId === target.id && result.stage === "attention"));
  return (uncertain.length ? uncertain : targets).map(updateScope);
}

export function updatesEnabled() {
  return process.env.VIGIE_UPDATES_ENABLED === "1" && !!updateRunner();
}
export function updatesDisabledReason() {
  if (process.env.VIGIE_UPDATES_ENABLED !== "1") return "Les mises à jour ne sont pas activées sur cette instance de Vigie.";
  if (!updateRunner()) return "L’exécuteur de maintenance n’est pas connecté à cette instance de Vigie.";
}
export async function projectUpdates(projectId: string): Promise<UpdateState> {
  const railway = railwayTrackingState({ projectIds: [projectId] });
  const [{ detail, targets }, { projects }] = await Promise.all([projectTargetSnapshot(projectId, railway), railway]);
  const db = await updateStorage();
  const { runs, assessment } = (await readUpdateHistory([projectId])).get(projectId)!;
  const pendingRows = await db.prepare("SELECT data FROM update_runs WHERE project_id=? AND stage='attention' ORDER BY json_extract(data,'$.createdAt') DESC").all(projectId) as { data: string }[];
  const pending = pendingRows.map(row => JSON.parse(row.data) as UpdateRun);
  const blockedScopes = new Set(pending.flatMap(attentionScopes));
  const identities = targets.map(target => railpackImageIdentity(target, projects)).filter(identity => identity !== null);
  const wordpressTargets = targets.filter(target => target.mode === "wordpress");
  const [railpackImageReports, automaticControls, currentSecurity, saved] = await Promise.all([
    projectRailpackReports(projectId, identities, runs),
    Promise.all(targets.map(target => readAutomaticControl(target.id))),
    Promise.all(wordpressTargets.map(target => currentWordPressSecurity(target, { cacheOnly: true }))),
    savedPreviews(targets.some(t => t.provider === "vercel") ? [projectId] : []),
  ]);
  applySourceBlocks(targets, detail.vercel, saved, automaticControls);
  const previews = previewTargets(detail.project, detail, { targets });
  for (const row of saved) {
    const target = previews.find(p => p.connectionId === row.connection_id && p.remoteId === row.remote_id);
    if (target) target.run = JSON.parse(row.data);
  }
  const publications = targets.flatMap(target => {
    const row = saved.find(s => target.provider === "vercel" && s.connection_id === target.connectionId && s.remote_id === target.remoteId);
    const status = servicePublication(target,detail,runs,row && JSON.parse(row.data));
    return status ? [status] : [];
  });
  const wordpressSettings = wordpressTargets.map(target => {
    const history = [...runs, ...(assessment ? [assessment] : [])].flatMap(run => run.results.filter(result => result.targetId === target.id));
    const licenses = history.flatMap(result => result.wordpressLicenses ? [result.wordpressLicenses] : [])
      .sort((first, second) => second.checkedAt.localeCompare(first.checkedAt))[0];
    return { targetId: target.id, licenses };
  });
  const eligible = eligibleForAssessment(detail, targets);
  const assessmentTargetIds = targets.filter((t, i) => !blockedScopes.has(updateScope(t)) &&
    (eligible.includes(t) || reviewKind(t, detail, automaticControls[i]))).map(t => t.id);
  return { assessment, assessmentTargetIds, partialPublicationEnabled:process.env.VIGIE_UPDATES_ENABLED==="1", failedInspectionIds: failedWordPressInspections(detail, {targets, assessment, runs, enabled: updatesEnabled()}),
    wordpressSettings, publications, enabled: updatesEnabled(), disabledReason: updatesDisabledReason(), targets, previews, railpackImageReports, automaticControls: automaticControls.filter(item => item !== null), currentSecurity, runs,
    blockedTargetIds: targets.filter(target => blockedScopes.has(updateScope(target))).map(target => target.id),
    pendingRuns: pending.map(({ id, stage, updatedAt, message }) => ({ id, stage, updatedAt, message })),
  };
}
const projectRequest = z.object({ projectId: z.uuid(), requestId: z.uuid() }).strict();
export async function startManualAssessment(raw: unknown, dispatch = dispatchAssessment) {
  const { projectId, requestId } = projectRequest.parse(raw);
  if (!updatesEnabled()) throw new ApiError(updatesDisabledReason() || "Bilan indisponible.", 503);
  const state = await projectUpdates(projectId);
  if (state.previews?.some(t => t.run && ["starting","building"].includes(t.run.state)))
    throw new ApiError("Une publication Vercel est en cours.", 409);
  const targetIds = state.assessmentTargetIds;
  if (!targetIds?.length) throw new ApiError(noAssessmentTargetMessage, 409);
  const run = await startProjectUpdate({ projectId, targetIds }, dispatch, { assessment: true, requestId });
  return { id: run.id, stage: run.stage, message: run.message };
}
export async function startPartialPublication(raw:unknown) {
  const {approvalSchema,prepareCatalogPublication}=await import("./catalog-publication");
  const approval=approvalSchema.parse(raw);
  if (process.env.VIGIE_UPDATES_ENABLED!=="1") throw new ApiError("Publication désactivée.",503);
  const state=await projectUpdates(approval.projectId);
  if (state.blockedTargetIds?.includes(approval.targetId))
    throw new ApiError("Une opération sur ce service reste à vérifier.",409);
  const {target,plan}=await prepareCatalogPublication(approval);
  const run=await startProductionUpdate(target,approval.requestId,plan,target.browserValidation,approval);
  if (!run || run.requestId!==approval.requestId || run.catalogReview?.approval.deployment!==approval.deployment)
    throw new ApiError("Une autre opération occupe ce service. Consultez le suivi de publication.",409);
  return {state:run.state,message:run.message};
}

export async function startFullProjectUpdate(raw: unknown) {
  const { projectId, requestId, targetIds } = projectRequest.extend({targetIds:z.array(z.string().min(1).max(300)).min(1).max(30).optional()}).parse(raw);
  const state = await projectUpdates(projectId);
  if (state.assessment && activeUpdateStages.includes(state.assessment.stage)) throw new ApiError("Un bilan préalable est en cours.", 409);
  if (state.runs.some(run => activeUpdateStages.includes(run.stage) && run.requestId !== requestId) ||
      state.previews?.some(t => t.run && ["starting", "building"].includes(t.run.state) && t.run.requestId !== requestId)) {
    throw new ApiError("Une mise à jour est déjà en cours.", 409);
  }
  const { hosted, regular, reasons } = selectedActions(state, targetIds);
  if (!hosted.length && !regular.length) throw new ApiError(reasons.values().next().value || "Aucun service éligible.", 409);

  const launches = hosted.map(async ({ connectionId, remoteId }) => {
    const run = await startProductionUpdate({ projectId, connectionId, remoteId }, requestId);
    if (!run || run.state === "failed") throw new ApiError(run?.message || "Lancement Vercel à vérifier.", 409);
  });
  if (regular.length) launches.push((async () => {
    const run = await startProjectUpdate({ projectId, targetIds: regular }, dispatchUpdate, { requestId });
    if (run.stage === "failed") throw new ApiError(run.message, 409);
  })());
  const results = await Promise.allSettled(launches);
  const names = hosted.map(t => t.name);
  if (regular.length) names.push(state.targets.filter(t => regular.includes(t.id)).map(t => t.name).join(", "));
  return { ...(targetIds && { accepted: names.filter((_,i) => results[i].status === "fulfilled") }),
    errors: results.flatMap((result,i) => result.status === "rejected" ?
      [(targetIds ? names[i] + " · " : "") + (result.reason instanceof ApiError ? result.reason.message : "Le lancement d’un service reste à vérifier.")] : []) };
}

const startSchema = z.object({ projectId: z.string().uuid(), targetIds: z.array(z.string().max(300)).min(1).max(30).optional() });
export async function startProjectUpdate(raw: unknown, dispatch = dispatchUpdate, options: { assessment?: boolean; retryAssessment?: boolean; scheduledAssessment?: boolean; requestId?: string; replacement?: { runId: string; identity: string } } = {}) {
  if (options.scheduledAssessment && (!options.assessment || options.requestId || options.retryAssessment || options.replacement))
    throw new ApiError("Renouvellement réservé aux bilans automatiques.", 409);
  const input = startSchema.parse(raw);
  if (!options.assessment && !updatesEnabled()) throw new ApiError("Le service de mise à jour n’est pas encore activé.", 503);
  await refreshProjectHosting(input.projectId);
  const { targets: all, detail } = await projectTargetSnapshot(input.projectId);
  const vercelIds = all.filter(t => t.provider === "vercel").map(t => t.id);
  const [controls, saved] = await Promise.all([
    readAutomaticControls(options.assessment ? all.map(t => t.id) : vercelIds),
    vercelIds.length ? savedPreviews([input.projectId]) : [],
  ]);
  if (vercelIds.length) applySourceBlocks(all, detail.vercel, saved, [...controls.values()]);
  const standard = options.assessment ? eligibleForAssessment(detail, all) : all.filter(allowsAutomaticMaintenance);
  const reviews = options.assessment ? all.filter(t => !standard.includes(t) && reviewKind(t, detail, controls.get(t.id))) : [];
  const eligible = [...standard, ...reviews];
  const targets = input.targetIds ? input.targetIds.map(id => {
    const target = all.find(target => target.id === id);
    if (!target) throw new ApiError("Ce service ne fait pas partie de ce projet.", 404);
    return target;
  }) : eligible;
  if (!options.assessment && !targets.length && all.length === 1 && all[0].unavailable) throw new ApiError(all[0].unavailable, 409);
  const blocked = targets.find(t => !eligible.includes(t));
  if ((!targets.length && !options.assessment) || targets.length > 30 || new Set(targets.map(target => target.id)).size !== targets.length || blocked) throw new ApiError(blocked?.unavailable || "Choisissez entre 1 et 30 services distincts pouvant être mis à jour.");
  const now = new Date().toISOString();
  const candidate: UpdateRun = { ...(options.requestId && { requestId: options.requestId }), id: randomUUID(), projectId: input.projectId, stage: "queued", createdAt: now, updatedAt: now, actor: auditActor() || { name: "Équipe Vigie", email: "" }, targets, results: [], excludedTargets: all.filter(target => !targets.some(selected => selected.id === target.id)).map(target => ({ targetId: target.id, name: target.name, reason: target.unavailable || (input.targetIds ? "Service non sélectionné pour cette maintenance." : target.capability?.reason) || "Service non sélectionné." })), message: "La mise à jour des services compatibles va démarrer." };
  const db = await updateStorage();
  if (options.assessment) {
    candidate.purpose = "assessment";
    if (/^[a-f0-9]{40}$/.test(process.env.GITHUB_SHA ?? "")) candidate.assessmentEngine = process.env.GITHUB_SHA;
    const reviewOnlyIds = targets.filter(t => reviews.some(review => review.id === t.id)).map(t => t.id);
    if (reviewOnlyIds.length) candidate.reviewOnlyIds = reviewOnlyIds;
    if (options.requestId && !options.replacement) candidate.assessmentOrigin = "manual";
    else candidate.actor = { name: "Bilan quotidien Vigie", email: "" };
    candidate.message = options.requestId ? "Bilan demandé, sans installation." : "Recherche quotidienne de versions stables, sans installation.";
    if (targets.length) {
      const detail = await observedProjectDetail(input.projectId, "live");
      candidate.assessmentSources = Object.fromEntries(targets.flatMap(target => {
        const source = controlSource(target, detail);
        return source ? [[target.id, source.identity]] : [];
      }));
      const catalogs = targets.flatMap(target => {
        const revision = catalogRevision(controls.get(target.id), candidate.assessmentSources?.[target.id], Date.parse(now));
        return revision ? [[target.id, revision]] : [];
      });
      if (catalogs.length) candidate.assessmentCatalogs = Object.fromEntries(catalogs);
    } else {
      candidate.stage = "completed";
      candidate.message = noAssessmentTargetMessage;
    }
    if (options.replacement && (targets.length !== 1 || reviewOnlyIds.length ||
        candidate.assessmentSources?.[targets[0].id] !== options.replacement.identity))
      throw new ApiError("Le relevé Vercel a encore changé.", 409);
  }
  const { run, created } = await transaction(async () => {
    if (isPostgres()) await db.prepare("SELECT id FROM projects WHERE id=? FOR UPDATE").get(input.projectId);
    const project = await requireProject(input.projectId, "live");
    if (project.lifecycle !== "active") throw new ApiError("Projet archivé.", 409);
    const rows = await db.prepare("SELECT data FROM update_runs WHERE project_id=?").all(input.projectId) as { data: string }[];
    const recorded = rows.map(row => JSON.parse(row.data) as UpdateRun);
    const replay = options.requestId && recorded.find(run => run.requestId === options.requestId);
    if (replay && Boolean(replay.purpose === "assessment") !== Boolean(options.assessment))
      throw new ApiError("Cette demande correspond à un autre type d’opération.", 409);
    if (replay && !options.assessment && (replay.targets.length !== targets.length || targets.some(t => !replay.targets.some(old => old.id === t.id))))
      throw new ApiError("Cette demande correspond à une autre sélection.", 409);
    if (replay && options.replacement) throw new ApiError("Ce bilan a déjà été repris.", 409);
    if (replay) return { run: replay, created: false };
    if (options.replacement) {
      const latest = recorded.slice().sort((a,b) => b.createdAt.localeCompare(a.createdAt))[0];
      if (!options.assessment || latest?.id !== options.replacement.runId || latest.purpose !== "assessment" || latest.stage !== "failed")
        throw new ApiError("Un autre traitement a remplacé le bilan interrompu.", 409);
    }
    const existing = recorded.find(run => activeUpdateStages.includes(run.stage));
    if (existing && options.scheduledAssessment) throw new ApiError("Un traitement est déjà en cours.", 409);
    if (existing && options.requestId && existing.requestId !== options.requestId)
      throw new ApiError(existing.purpose ? "Un bilan préalable est en cours." : "Une mise à jour est déjà en cours.", 409);
    if (existing?.purpose === "assessment" && !options.assessment) throw new ApiError("Un bilan préalable est en cours. Attendez sa fin avant de lancer une installation.", 409);
    if (existing) return { run: existing, created: false };
    if (options.assessment && !options.requestId) {
      const assessments = recorded.filter(run => run.purpose === "assessment")
        .sort((left, right) => right.createdAt.localeCompare(left.createdAt));
      const history = assessments.filter(run => run.assessmentOrigin !== "maintenance");
      // Recheck under the project lock. Another worker or an operator may
      // have completed a report since the fleet was read.
      if (options.scheduledAssessment) {
        const latest = assessments[0];
        const decision = assessmentSchedule(latest, Date.parse(now));
        if (decision === "wait") return { run: latest, created: false };
        if (decision === "retry") candidate.assessmentRetry = { previousId: latest.id, attempt: (latest.assessmentRetry?.attempt ?? 0) + 1 };
      }
      const today = !options.scheduledAssessment && history.find(run => run.createdAt.slice(0, 10) === now.slice(0, 10));
      if (!today && !options.retryAssessment && deferRepeatedAssessment(candidate, history)) {
        // A replay of today's planner must not inflate the number of skipped builds.
        const id = "assessment-deferred:" + project.id + ":" + now.slice(0,10);
        await db.prepare("INSERT INTO activity(id,workspace,project_id,data) VALUES(?,'live',?,?) ON CONFLICT(id) DO NOTHING")
          .run(id, project.id, JSON.stringify({ id, projectId: project.id, projectName: project.name, createdAt: now,
            action: "updates.assessment_deferred", detail: "Bilan reporté après deux échecs identiques sur les mêmes sources." }));
        return { run: history[0], created: false };
      }
      if (today) {
        const canRetry = today.stage === "failed" || (assessmentHasNoTarget(today) && targets.length > 0);
        const changed = (canRetry && assessmentInputsChanged(today, candidate)) || changedBlockedSource(today, candidate);
        if (!changed && (!options.retryAssessment || !canRetry)) return { run: today, created: false };
      }
    }
    const scopes = [...new Set(targets.map(updateScope))].sort();
    const pending = recorded.some(previous => previous.stage === "attention" && attentionScopes(previous).some(scope => scopes.includes(scope)));
    if (pending) throw new ApiError("Une publication précédente utilise ces sources et doit être vérifiée avant de relancer.", 409);
    await db.prepare("INSERT INTO update_runs(id,project_id,stage,data) VALUES(?,?,?,?)").run(candidate.id, candidate.projectId, candidate.stage, JSON.stringify(candidate));
    for (const scope of scopes) {
      const lock = await db.prepare("INSERT INTO update_locks(scope,run_id) VALUES(?,?) ON CONFLICT(scope) DO NOTHING").run(scope, candidate.id);
      if (!lock.changes) throw new ApiError("Une mise à jour utilise déjà ces sources. Son suivi reste disponible sur le projet concerné.", 409);
    }
    if (!options.assessment) await log("live", "updates.started", "Mise à jour du projet demandée.", input.projectId);
    else if (options.requestId && targets.length) await log("live", "updates.assessment_started", "Bilan demandé sans installation pour " + targets.map(t => t.name).join(", ") + ".", input.projectId);
    return { run: candidate, created: true };
  });
  if (created && run.stage === "queued") {
    try { await dispatch(run.id); }
    catch (error) {
      run.stage = "queued";
      run.message = "Le lancement n’a pas été confirmé. Vérifiez l’exécuteur avant de relancer.";
      if (error instanceof ApiError && /GitHub refuse/.test(error.message)) {
        run.stage = "failed";
        run.message = "Le service de mise à jour n’a pas pu démarrer. Vérifiez sa configuration GitHub Actions.";
      }
      await transaction(async () => {
        const changed = await db.prepare("UPDATE update_runs SET stage=?,data=? WHERE id=? AND stage='queued'").run(run.stage, JSON.stringify(run), run.id);
        if (changed.changes && run.stage === "failed") {
          await db.prepare("DELETE FROM update_locks WHERE run_id=?").run(run.id);
          if (run.purpose === "assessment") await withAuditActor(run.actor, () => log("live", "updates.assessment_failed", run.message, run.projectId));
        }
      });
    }
  }
  return (await readUpdateRun(run.id))!;
}
const settingsSchema = z.object({
  targetId: z.string().min(1).max(300),
  archive: z.string().max(2_800_000).regex(/^[A-Za-z0-9+/]*={0,2}$/).optional(),
  filename: z.string().max(120).optional(),
});
export async function configureUpdateSource(projectId: string, raw: unknown, readDeployment = currentSourceDeployment) {
  const input = settingsSchema.parse(raw);
  const target = (await updateTargets(projectId)).find(target => target.id === input.targetId);
  if (!target) throw new ApiError("Service introuvable.", 404);
  if (target.provider === "o2switch" && target.mode !== "wordpress") throw new ApiError("Cette application demande un parcours de maintenance dédié ; ses sources ne sont pas traitées comme une archive Node.", 422);
  if (target.provider === "vercel" && target.capability?.family === "node" && target.capability.workload === "web") throw new ApiError(vercelNodeSuspended, 409);
  if (target.mode === "git") throw new ApiError("Les sources de ce service sont gérées par GitHub.");
  if (target.mode === "image") throw new ApiError("L’image et ses accès sont gérés par le connecteur Railway ; aucune archive source n’est nécessaire.", 422);
  if (target.mode === "wordpress") throw new ApiError(wordpressSuspended, 409);
  const archive = Buffer.from(input.archive || "", "base64");
  if (archive.length > 2_000_000 || !archive.subarray(0, 2).equals(Buffer.from("PK"))) throw new ApiError("Fournissez une archive ZIP des sources, limitée à 2 Mo, sans node_modules ni secrets.");
  const scope = updateScope(target), db = await updateStorage();
  const previous = await readUpdateSource(target.id);
  const settings: SourceSettings = { archive: input.archive, filename: input.filename || "sources.zip", deploymentId: await readDeployment(target) };
  await transaction(async () => {
    if (isPostgres()) {
      await db.prepare("SELECT id FROM projects WHERE id=? FOR UPDATE").get(projectId);
      await db.prepare("SELECT target_id FROM update_sources WHERE target_id=? FOR UPDATE").get(target.id);
    }
    if (await db.prepare("SELECT scope FROM update_locks WHERE scope=?").get(scope)) throw new ApiError("Attendez la fin de la mise à jour avant de modifier ses accès ou ses sources.", 409);
    if ((await readUpdateSource(target.id))?.revision !== previous?.revision) throw new ApiError("La configuration vient de changer. Rechargez avant de réessayer.", 409);
    await writeUpdateSource(target.id, projectId, settings);
    await log("live", "updates.source_configured", `Accès de mise à jour configuré pour ${target.name}.`, projectId);
  });
  return { configured: true };
}
export async function closeInterruptedUpdate(id: string, raw: unknown) {
  z.object({ confirmed: z.literal(true) }).parse(raw);
  const run = await readUpdateRun(id);
  if (!run) throw new ApiError("Mise à jour introuvable.", 404);
  await requireProject(run.projectId, "live");
  if (["completed", "failed"].includes(run.stage)) return run;
  if (Date.now() - Date.parse(run.updatedAt) < 30 * 60_000) throw new ApiError("La mise à jour peut encore être en cours. Attendez avant de clôturer son suivi.", 409);
  const runner = updateRunner();
  if (!runner) throw new ApiError("Accès à l’exécuteur manquant.", 503);
  const remote = await githubRequest(`/repos/${runner.repository}/actions/workflows/vigie-updates.yml/runs?event=workflow_dispatch&per_page=100`, runner.token);
  const matches = remote.workflow_runs.filter((item: { display_title: string }) => item.display_title === `vigie-update-${id}`);
  if (!matches.length || matches.some((item: { status: string }) => item.status !== "completed")) throw new ApiError("L’arrêt de l’exécuteur n’est pas confirmé. Vérifiez GitHub Actions.", 409);
  for (const target of run.targets.filter(target => target.mode === "wordpress")) {
    const settings = (await readUpdateSource(target.id))?.settings.localAgent;
    if (settings) await withHostingCredentials(target.connectionId, connection => assertAgentRunStopped(cpanelAgentFiles(connection, settings.directory), settings, target.root, run.id));
  }
  await transaction(async () => {
    const current = await readUpdateRun(id);
    if (current?.updatedAt !== run.updatedAt) throw new ApiError("Le traitement vient de reprendre. Rechargez son suivi.", 409);
    run.stage = "failed";
    run.message = "Suivi clôturé après vérification manuelle de l’hébergement. Les modifications déjà publiées sont conservées.";
    await writeUpdateRun(run);
    await (await updateStorage()).prepare("DELETE FROM update_locks WHERE run_id=?").run(id);
    await log("live", "updates.closed", run.message, run.projectId);
  });
  return run;
}
