"use client";
import type { Ref } from "react";
import { projectHealth } from "@/lib/project-health";
import { projectObservations } from "@/lib/observation-freshness";
import { productionTargetHeld } from "@/lib/production-observation";
import type { ProjectDetail } from "@/lib/types";
import type { UpdateState } from "@/lib/updates/types";
import { ProjectSecurityPanel } from "./project-security-panel";
import { DailyUpdateAssessment } from "./daily-update-assessment";
import { MaintenanceDetails } from "./project-updates";

type ProjectHealthProps = { detail: ProjectDetail; updates?: UpdateState | null };

export function ProjectHealthSummary({ detail, updates, updatesUnavailable = false, updateActionRef }: ProjectHealthProps & { updatesUnavailable?: boolean; updateActionRef?: Ref<HTMLDivElement> }) {
  return <section className="project-health-summary" aria-label="Failles du projet" aria-live="polite">
    <ProjectSecurityPanel detail={detail} updates={updates} health={projectHealth(detail, updates)} unavailable={updatesUnavailable} updateActionRef={updateActionRef} />
  </section>;
}

export function ProjectMaintenanceSummary({ detail, updates }: ProjectHealthProps) {
  const health = projectHealth(detail, updates);
  const wordpress = detail.hosting?.some(site => site.kind === "wordpress" && !productionTargetHeld(detail, "o2switch", site.id)) ||
    updates?.targets.some(target => target.mode === "wordpress" && !productionTargetHeld(detail, target.provider, target.remoteId));
  const manualLabels = new Set(health.manualUpdates.map(item => item.label));
  const security = health.security.length > 0;
  const manualFixes = new Set(health.manualSecurityFixes);
  const automaticFixes = health.securityFixes.filter(item => !manualFixes.has(item));
  const pendingUpdates = [...automaticFixes, ...health.updates.filter(item => !manualLabels.has(item))];
  const available = pendingUpdates.length > 0;
  const observationsIncomplete = projectObservations(detail).some(item => item.status !== "fresh" || item.expiredCatalogs > 0);
  const quietTitle = observationsIncomplete ? "Relevés à vérifier" : health.assessedServices > 0 ? "Aucune meilleure version validée" : health.versionsKnown ? "Aucune mise à jour signalée" : "Versions à vérifier";
  const unavailableTargets = updates?.targets.filter(target => target.unavailable) || [];
  const pendingTitle = updates?.assessment ? health.unvalidatedUpdates > 0 ? "Versions détectées à valider" : "Propositions validées avant installation" : "Mises à jour disponibles";
  const pendingDescription = updates?.assessment
    ? `${health.validatedUpdateServices} bloc(s) avec une proposition stable validée avant installation.${health.unvalidatedUpdates ? ` ${health.unvalidatedUpdates} version(s) ou correctif(s) restent à valider.` : ""}`
    : `${pendingUpdates.length} correctif(s) ou mise(s) à jour à examiner.`;
  const wordpressTitle = updates && !updates.enabled ? "Maintenance non activée" : updates?.targets.length && unavailableTargets.length === updates.targets.length ? "Vérification technique requise" : automaticFixes.length ? "Correctifs de sécurité à valider" : available ? pendingTitle : health.manualUpdates.length ? "Interventions manuelles requises" : security ? "Sécurité à traiter" : quietTitle;
  const status = health.running ? "Mise à jour en cours" : health.attention ? "Vérification requise" : wordpress ? wordpressTitle : automaticFixes.length ? "Correctifs de sécurité à valider" : available ? pendingTitle : health.manualUpdates.length ? "Mises à jour à traiter séparément" : security ? "Sécurité non résolue" : quietTitle;
  const unvalidated = updates?.assessment ? health.unvalidatedUpdates : pendingUpdates.length;
  const manual = health.manualUpdates.length;
  const count = unvalidated && !health.running && !health.attention && status !== "Maintenance non activée" && status !== "Vérification technique requise"
    ? updates?.assessment || automaticFixes.length
      ? unvalidated === 1 ? "1 version ou correctif à valider" : `${unvalidated} versions ou correctifs à valider`
      : unvalidated === 1 ? "1 mise à jour disponible" : `${unvalidated} mises à jour disponibles`
    : status;
  return <MaintenanceDetails label="Versions et correctifs" status={manual ? `${count} · ${manual} à traiter manuellement` : count}>
    <div className="project-maintenance-details">
      {count !== status && <strong>{status}</strong>}
      <p>{wordpress && updates && !updates.enabled ? updates.disabledReason || "L’exécuteur de maintenance doit être configuré et activé." : wordpress && updates?.targets.length && unavailableTargets.length === updates.targets.length ? "Le contrôle de l’agent ou de la configuration doit être renouvelé avant un lancement." : available ? pendingDescription : health.manualUpdates.length ? `${health.manualUpdates.length} composant(s) à mettre à jour ou à vérifier manuellement.` : health.attention ? "Le résultat du dernier traitement reste à vérifier." : security ? "Aucun correctif compatible validé pour les alertes signalées." : health.versionsKnown ? "Selon les versions relevées." : "Actualisez les relevés pour vérifier les versions."}</p>
      {wordpress && health.manualUpdates.length > 0 && <small>{health.manualUpdates.length} composant(s) à traiter manuellement. Ils ne bloquent pas les autres mises à jour compatibles.</small>}
      {available && health.attention && <small>Le dernier traitement attend une vérification ; son succès n’est pas confirmé.</small>}
      {observationsIncomplete && <small>Voir les relevés dans « Services et configuration ».</small>}
      <DailyUpdateAssessment detail={detail} state={updates} />
      {health.assessedServices > 0 && <small>{health.assessedServices} bloc(s) vérifié(s) : leurs propositions proviennent du bilan préalable, et remplacent la simple comparaison des catalogues. Les autres blocs restent à valider.</small>}
      {(available || health.manualUpdates.length > 0) && <details className="health-details">
        <summary>Voir les composants concernés</summary>
        {available && <ul>{pendingUpdates.map(item => <li key={item}>{item}</li>)}</ul>}
        {health.manualUpdates.length > 0 && <><p>À traiter séparément du bouton automatique :</p><ul>{health.manualUpdates.map(item => <li key={item.label}>{item.label} {item.reason}</li>)}</ul></>}
        {health.manualSecurityFixes.length > 0 && <><p>Correctifs de sécurité à traiter manuellement :</p><ul>{health.manualSecurityFixes.map(item => <li key={item}>{item}</li>)}</ul></>}
      </details>}
    </div>
  </MaintenanceDetails>;
}
