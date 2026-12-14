import { previewTargets } from "./updates/preview-targets";
import { projectHealth } from "./project-health";
import { projectCollection } from "./project-collection";
import { projectUpdateActions } from "./updates/project-actions";
import { failedWordPressInspections, currentAssessmentEvidence } from "./updates/assessment";
import { projectSecurity } from "./project-security";
import { controlInterval } from "./automatic-control-state";
import { projectObservations, wordpressInventoryIsFresh, wordpressObservationLifetime, observationIsFresh } from "./observation-freshness";
import { deploymentObservationIsUsable, productionTargetHeld, publicHosting, railwayProductionServices, vercelProductionPublished } from "./production-observation";
import { activeUpdateStages, type UpdateState } from "./updates/types";
import type { Project, ProjectObservationDetail } from "./types";
export function observedInventory(detail?: ProjectObservationDetail | null) {
  return !!(detail?.hosting?.some(site => !productionTargetHeld(detail, "o2switch", site.id) && (site.kind === "wordpress"
    ? wordpressInventoryIsFresh(site) && site.inventory?.collectionMode !== "early"
    : !site.ignored && !site.missingSince && !site.inspectionError && !!site.version && observationIsFresh(site.observedAt, wordpressObservationLifetime))) ||
    detail?.vercel?.some(project => !project.excluded && deploymentObservationIsUsable(project) && vercelProductionPublished(project.production)) ||
    detail?.railway?.some(project => deploymentObservationIsUsable(project) && railwayProductionServices(project.services, project.productionEnvironmentId)
      .some(service => service.activeDeployments.some(deployment => deployment.status === "SUCCESS"))));
}
export function summarizeProject(project: Project, detail: ProjectObservationDetail | null, updates: UpdateState | null) {
  const health = detail ? projectHealth(detail, updates) : null;
  const security = detail ? projectSecurity(detail, updates, health!) : null;
  const count = security?.count || 0, known = security?.known || false, partial = security?.partial || false;
  const active = !!updates?.runs[0] && activeUpdateStages.includes(updates.runs[0].stage);
  const now = Date.now();
  const observations = detail ? projectObservations(detail, now) : [];
  const refreshNeeded = project.lifecycle === "active" && observations.some(item => item.refreshable && ["stale", "error", "unverified"].includes(item.status));
  const deadlines = [
    ...observations.filter(item => item.status === "fresh" || item.status === "partial").map(item => Date.parse(item.at || "") + item.lifetime),
    ...(security?.services || []).filter(item => item.status === "covered" || item.status === "partial").map(item => Date.parse(item.checkedAt || "") + controlInterval),
  ].filter(Number.isFinite);
  const revalidateAfterMs = deadlines.length ? Math.max(0, Math.min(...deadlines) - now) : undefined;
  const attention = !!updates?.pendingRuns?.length || !!updates?.runs.some(run => run.stage === "attention");
  const assessing = !!updates?.assessment && activeUpdateStages.includes(updates.assessment.stage);
  const previews = previewTargets(project, detail, updates);
  const inspection = updates && detail ? failedWordPressInspections(detail, updates) : [];
  const { reasons } = projectUpdateActions(updates && { ...updates, previews, failedInspectionIds: inspection });
  const inProduction = updates?.targets.filter(t => !detail || !productionTargetHeld(detail, t.provider, t.remoteId)) || [];
  const eligible = inProduction.filter(t => !reasons.has(t.id)).length;
  const evidence = detail ? currentAssessmentEvidence(detail, updates) : [];
  const proposed = evidence.filter(r => r.stage === "completed" && r.assessment?.changes.length && !reasons.has(r.targetId)).length;
  const maintenanceLabel = assessing ? "Suivre le bilan" : inspection.length ? "Agent à vérifier" :
    updates?.assessment?.stage === "failed" ? "Bilan à revoir" :
    proposed ? (proposed === 1 ? "1 proposition" : proposed + " propositions") :
    eligible ? eligible + "/" + inProduction.length + " éligible" + (eligible > 1 ? "s" : "") :
    inProduction.length ? "Voir les conditions" : "Voir la fiche";
  const shopify = publicHosting(detail?.routing, now)?.provider === "Shopify" && !security?.totalServices;
  const disabledReason = project.lifecycle !== "active" ? "Projet archivé." : shopify ? "Maintenance Shopify indisponible." : !updates ? "Mise à jour indisponible." : eligible ? "" : !updates.enabled ? "Mises à jour désactivées." : "Aucun service éligible.";
  const unknownLabel = security?.label || "Contrôle indisponible";
  const signalCount = security?.signals.length || 0;
  const alertCount = (security?.alerts.length || 0) + (security?.buildAudits.filter(({ audit }) => audit.counts.total > 0).length || 0);
  const auditOnly = !!security?.auditOnly;
  const last = security?.lastKnown;
  const lastKnown = last ? { count: last.count, severityCounts: last.severityCounts, signalCount: last.signalCount, checkedAt: last.checkedAt, latestCheckedAt: last.latestCheckedAt, analyzedServices: last.analyzedServices, totalServices: last.totalServices, partial: last.partial } : undefined;
  const securityTitle = lastKnown ? `${lastKnown.count} vulnérabilité(s) relevée(s) lors des derniers contrôles enregistrés, à partir du ${lastKnown.checkedAt}. Résultat historique : le périmètre actuel reste à vérifier. ${unknownLabel}.` : `${count || known || partial && !auditOnly ? `${count} vulnérabilité(s) connue(s) sur les composants analysés.` : auditOnly ? "Audit des dépendances au moment de la publication." : "Le nombre de vulnérabilités ne peut pas encore être établi."} ${unknownLabel}. ${security?.coveredServices || 0}/${security?.totalServices || 0} service(s) au périmètre couvert. ${signalCount} signalement(s) à confirmer ; ${alertCount} autre(s) alerte(s).`;
  const maintenanceAlerts = [...new Set(health?.maintenanceNotices?.map(n => n.title))];
  return { collection: detail ? projectCollection(detail, updates, now) : undefined, maintenanceLabel, assessing, maintenanceAlerts,
    previews, count, known, partial, auditOnly, incomplete: !known, signalCount, alertCount, coverageStatus: security?.status || "error", coveredServices: security?.coveredServices || 0, totalServices: security?.totalServices || 0, checkedAt: security?.checkedAt, severityCounts: security?.severityCounts, active, attention, refreshNeeded, revalidateAfterMs, disabledReason, securityTitle, unknownLabel, lastKnown, observed: observedInventory(detail), inventoryKnown: !!detail };
}
export type ProjectSummary = ReturnType<typeof summarizeProject>;
