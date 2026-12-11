import type { ProjectObservationDetail } from "../types";
import type { PreviewRun } from "./preview-targets";
import type { UpdateTarget, UpdateRun } from "./types";

export type PublicationStatus = {
  targetId: string;
  name: string;
  status: string;
  tracksDeployment: boolean;
  activeId?: string;
  observedAt?: string;
  reason?: string;
  diagnostic?: string;
};

type Observation = { id: string; at: string };

export function servicePublication(target: UpdateTarget, detail: ProjectObservationDetail, runs: UpdateRun[], preview?: PreviewRun): PublicationStatus | undefined {
  const regular = runs.find(r => !r.purpose && r.results.some(result => result.targetId === target.id));
  const result = regular?.results.find(r => r.targetId === target.id);
  const hosted = target.provider === "vercel" && preview?.environment === "production" && (!regular || preview.requestId === regular.id ||
    Date.parse(preview.startedAt) >= Date.parse(regular.createdAt)) ? preview : undefined;
  if (!hosted && !result) return;
  const lastCheck = hosted?.databaseChecks?.findLast(c => c.phase === "after");
  const since = Date.parse(lastCheck?.checkedAt ?? hosted?.startedAt ?? regular!.updatedAt);
  let current: Observation | undefined = hosted?.productionObservation;
  function observe(id: string | undefined, at: string) {
    if (id && Date.parse(at) >= since && (!current || Date.parse(at) >= Date.parse(current.at))) current = { id, at };
  }
  if (target.provider === "vercel") {
    const remote = detail.vercel?.find(v => v.id === target.remoteId && v.connectionId === target.connectionId);
    if (remote?.configured && !remote.missingSince && !remote.connectionError && remote.production?.state === "READY" && remote.production.publication !== "pending")
      observe(remote.production.id, remote.observedAt);
  }
  if (target.provider === "railway") {
    const project = detail.railway?.find(r => r.connectionId === target.connectionId &&
      r.services.some(s => s.id === target.remoteId && s.environmentId === target.environmentId));
    const service = project?.services.find(s => s.id === target.remoteId && s.environmentId === target.environmentId);
    if (project?.configured && !project.connectionError && !project.missingSince && service?.activeDeployments.length === 1 && service.activeDeployments[0].status === "SUCCESS")
      observe(service.activeDeployments[0].id, project.observedAt);
  }
  const candidate = hosted ? hosted.deploymentId : result?.deploymentId;
  const previous = hosted ? hosted.productionId : result?.previousDeploymentId;
  const stopped = hosted ? hosted.state === "failed" : result?.stage === "failed" || result?.stage === "attention";
  const after = hosted ? hosted.stopPhase === "after" || hosted.databaseChecks?.some(c => c.phase === "after" && c.status === "blocked") :
    result?.stopPhase === "after" || result?.checks?.some(c => c.phase === "after" && c.status === "blocked");
  // A snapshot taken between start and promotion cannot confirm a rollback.
  const publishedAt = candidate && hosted?.productionObservation?.id === candidate ? hosted.productionObservation.at :
    after ? (lastCheck?.checkedAt ?? regular?.updatedAt) : undefined;
  const observedAfterPublication = current && publishedAt && Date.parse(current.at) > Date.parse(publishedAt);
  const before = hosted
    ? hosted.stopPhase === "before" || (hosted.sourceIncompatible && !hosted.configurationIncompatible)
    : result?.stopPhase === "before" || result?.checks?.some(check => check.phase === "before" && check.status === "blocked");
  const restored = current && (
    (!hosted && result?.imageUpdate?.rollbackDeploymentId === current.id) ||
    (observedAfterPublication && previous === current.id && previous !== candidate)
  );
  const message = hosted?.message ?? result!.message;
  let status = message;
  if (restored) status = "Version précédente restaurée";
  else if (after) status = "Publié avec un contrôle en échec";
  else if (current && current.id === candidate && stopped) status = "Candidat en production après un arrêt";
  else if (stopped && before) status = "Bloqué avant publication";
  else if (stopped) status = "Mise à jour arrêtée, publication à vérifier";
  else if (current && previous && current.id !== previous && candidate && current.id !== candidate)
    status = "Autre version en production";
  else if (candidate && candidate !== previous && target.provider !== "o2switch" &&
      (hosted?.state === "ready" || (!hosted && result?.stage === "completed")))
    status = current && current.id !== candidate
      ? "Version candidate distincte de la version observée"
      : "Publication confirmée au moment de la tentative";
  return {
    targetId: target.id, name: target.name, status, tracksDeployment: target.provider !== "o2switch",
    activeId: current?.id, observedAt: current?.at, reason: stopped ? message : undefined, diagnostic: hosted?.diagnostic,
  };
}
