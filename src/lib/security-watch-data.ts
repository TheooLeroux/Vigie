import { publicAdvisoriesForDashboard } from "./public-advisory-store";
import { automaticControlFresh, controlInterval, controlMatches } from "./automatic-control-state";
import { reconcileWatchFindings, type WatchScan } from "./security-watch-history";
import { activeRailpackImageReport } from "./updates/railpack-image-report";
import { list } from "./db";
import { fillMissingAdvisoryTitles } from "./security-watch-titles";
import { readProjectObservationBatch } from "./project-observation-batch";
import { readFleetAvailability } from "./fleet-availability";
import { fleetProjectVersions } from "./fleet-versions";
import { projectHealth } from "./project-health";
import { projectObservations } from "./observation-freshness";
import { assessmentInterval, currentAssessmentResults } from "./updates/assessment";
import { lastRecordedSecurity, projectSecurity } from "./project-security";
import { rankSecurityWatch, type ProjectFinding, type SecurityWatch, type WatchProject } from "./security-watch";
import { railwayRuntimeDeployments } from "./railway-status";
import type { Project, Service, Workspace } from "./types";

async function readProjectFindings(workspace: Workspace, signal: AbortSignal) {
  const workspaceProjects = await list<Project>("projects", workspace);
  const projects = workspaceProjects.filter(project => project.lifecycle === "active");
  const activeProjects = new Set(projects.map(project => project.id));
  if (!projects.length) return { projects: 0, projectStates: [], fullyCovered: 0, findings: [], scans: [], activeProjects, versions: [] };
  const [batch, services] = await Promise.all([
    readProjectObservationBatch(projects, workspaceProjects, signal),
    list<Service>("services", workspace),
  ]);
  if (signal.aborted || ![...batch.values()].some(observation => observation.updates)) {
    throw new Error("Les relevés de sécurité du parc sont indisponibles.");
  }
  const serviceLabels = new Map<string, Set<string>>();
  for (const service of services) {
    const labels = serviceLabels.get(service.projectId) ?? new Set<string>();
    labels.add(service.technology).add(service.runtime);
    serviceLabels.set(service.projectId, labels);
  }
  const results = projects.map(project => {
    const observation = batch.get(project.id);
    if (!observation?.updates) return null;
    const { detail, updates } = observation;
    try {
      const health = projectHealth(detail, updates);
      const security = projectSecurity(detail, updates, health);
      const monitored = new Set(security.services.filter(service => service.status === "covered" || service.status === "partial").map(service => service.id));
      const unverifiedServices = security.services.filter(service => service.status !== "covered" && service.status !== "partial");
      const lastKnown = security.lastKnown ?? lastRecordedSecurity(detail.project.id, unverifiedServices, updates);
      const historical = lastKnown?.vulnerabilities ?? [];
      const historicalKeys = new Set(historical.map(finding => finding.key));
      const now = Date.now();
      const current = security.vulnerabilities.filter(finding => {
        const age = now - Date.parse(finding.checkedAt);
        return age >= 0 && age < controlInterval && monitored.has(finding.targetId) && !historicalKeys.has(finding.key);
      });
      const projectRef = { id: detail.project.id, name: detail.project.name };
      const projectState: WatchProject = { ...projectRef };
      const observations = projectObservations(detail, now);
      const securityUntil = Math.min(Date.parse(security.checkedAt ?? "") + controlInterval,
        ...observations.filter(item => item.at).map(item => Date.parse(item.at!) + item.lifetime));
      if (security.known && !security.vulnerabilities.length && securityUntil > now) projectState.clearUntil = securityUntil;
      if (health.running) projectState.maintenance = "running";
      else if (health.updates.length || health.manualUpdates.length || health.securityFixes.length) projectState.maintenance = "pending";
      else if (security.known && securityUntil > now && !health.attention && updates.assessment &&
        observations.every(item => item.status === "fresh" && !item.expiredCatalogs)) {
        const assessed = new Set(currentAssessmentResults(detail, updates, now).map(result => result.targetId));
        if (security.services.every(service => assessed.has(service.id))) {
          projectState.upToDateUntil = Math.min(securityUntil, Date.parse(updates.assessment.updatedAt) + assessmentInterval);
        }
      }
      const projectLabels = [project.client, ...project.tags, ...(serviceLabels.get(project.id) ?? [])];
      const targetLabels = new Map(updates.targets.map(target => {
        const vercel = detail.vercel?.find(item => target.provider === "vercel" && item.id === target.remoteId && item.connectionId === target.connectionId);
        const railway = detail.railway?.find(item => target.provider === "railway" && item.connectionId === target.connectionId && item.services.some(service => service.id === target.remoteId && service.environmentId === target.environmentId))
          ?.services.find(service => service.id === target.remoteId && service.environmentId === target.environmentId);
        const hosting = detail.hosting?.find(item => target.provider === "o2switch" && item.id === target.remoteId);
        const evidence = railway ? railwayRuntimeDeployments(railway).flatMap(item => item.evidence ? [item.evidence] : []) : [];
        const labels = [vercel?.production?.framework ?? vercel?.framework, vercel?.production?.nodeBranch ? "Node.js" : null, railway?.image, hosting?.kind,
          ...evidence.flatMap(item => [item.framework, ...item.packages.map(pkg => pkg.name)])];
        return [target.id, labels.filter((label): label is string => !!label)];
      }));
      const providers = new Map(security.services.map(service => [service.id, service.provider]));
      const searchable = (finding: ProjectFinding["finding"], historical = false): ProjectFinding => ({
        project: projectRef, finding, historical,
        searchLabels: [...projectLabels, providers.get(finding.targetId) || "", ...(targetLabels.get(finding.targetId) ?? [])],
      });
      const scans: WatchScan[] = [];
      for (const target of updates.targets) {
        const service = security.services.find(s => s.id === target.id);
        if (!service) continue;
        const control = updates.automaticControls?.find(c => c.targetId === target.id);
        const scope = [target.id, project.id, target.connectionId, target.repository, target.root];
        const currentControl = control && monitored.has(target.id) && automaticControlFresh(control) && controlMatches(control, target, detail);
        // A past deployment of the same target can establish where a finding was seen.
        // Only a current deployment can establish that it has been cleared.
        if (control && (currentControl || control.identity.startsWith(JSON.stringify(scope).slice(0, -1) + ","))) {
          for (const check of control.checks) {
            const imageScan = control.securityCoverage?.scope === "image" && check.tool === "Trivy";
            const key = JSON.stringify([...scope, control.securityCoverage?.scope, check.tool, imageScan ? "image" : check.scope]);
            scans.push({ projectId: project.id, targetId: target.id, key, check, recordedOnly: !currentControl,
              complete: service.status === "covered" && control.coverage !== "partial" && !control.securityCoverage?.limitations.length });
          }
        }
        const image = activeRailpackImageReport(target, detail, updates);
        if (image && !image.error && monitored.has(target.id)) scans.push({ projectId: project.id, targetId: target.id,
          key: JSON.stringify([...scope, "railpack-image", image.check.tool]), check: image.check, complete: true });
      }
      return { projectState, known: security.known, scans, findings: [
        ...current.map(finding => searchable(finding)),
        ...historical.map(finding => searchable(finding, true)),
      ] };
    } catch {
      // Count a project whose data is unavailable as a gap in coverage.
      return null;
    }
  });
  if (!results.some(result => result !== null)) {
    throw new Error("Les relevés de sécurité du parc sont indisponibles.");
  }
  return { projects: projects.length, projectStates: projects.map(({ id, name }, index) => results[index]?.projectState ?? { id, name }),
    fullyCovered: results.filter(result => result?.known).length, findings: results.flatMap(result => result?.findings ?? []),
    scans: results.flatMap(result => result?.scans ?? []), activeProjects,
    versions: projects.flatMap(project => {
      const observation = batch.get(project.id);
      return observation ? [fleetProjectVersions(observation.detail, observation.updates)] : [];
    }) };
}

export async function securityWatch(workspace: Workspace, signal: AbortSignal, previous: ProjectFinding[] = []): Promise<SecurityWatch & { tracking: ProjectFinding[] }> {
  const [feed, inventory, availability] = await Promise.allSettled([
    publicAdvisoriesForDashboard(), readProjectFindings(workspace, signal),
    workspace === "live" ? readFleetAvailability() : null,
  ]);
  const recent = feed.status === "fulfilled" ? feed.value : null;
  const park = inventory.status === "fulfilled" ? inventory.value : null;
  const findings = park ? reconcileWatchFindings(previous, park.findings, park.scans, park.activeProjects, Date.now(), recent?.items) : [];
  const watch = rankSecurityWatch(recent?.items ?? [], findings);
  await fillMissingAdvisoryTitles([...watch.detected, ...watch.resolved], signal).catch(() => {
    // A catalogue or cache outage must not hide findings from the scan.
  });
  return {
    ...watch,
    ...(availability.status === "fulfilled" && availability.value && { fleetAvailability: availability.value }),
    ...(park?.versions.length && { fleetVersions: park.versions }),
    ...(park && { projects: park.projectStates }),
    tracking: findings,
    feedCheckedAt: recent?.checkedAt ?? null,
    coverage: park && { projects: park.projects, fullyCovered: park.fullyCovered },
  };
}
