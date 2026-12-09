import { productionVersions } from "./production-observation";
import type { ProjectObservationDetail } from "./types";
import { automaticControlFresh, controlMatches } from "./automatic-control-state";
import type { UpdateState } from "./updates/types";

export function fleetProjectVersions(detail: ProjectObservationDetail, updates?: UpdateState | null) {
  const targets = productionVersions(detail);
  for (const report of updates?.automaticControls ?? []) {
    const coverage = report.securityCoverage;
    const site = coverage?.astroSite ?? coverage?.staticSite ?? coverage?.viteSite ?? coverage?.craSite;
    if (!site || !automaticControlFresh(report)) continue;
    const target = updates?.targets.find(t => t.id === report.targetId);
    const service = targets.find(t => t.id === report.targetId);
    if (!target || !service || !controlMatches(report, target, detail)) continue;
    for (const item of coverage?.viteSite?.components ?? coverage?.craSite?.components ?? coverage?.astroSite?.components ?? coverage?.inventory ?? [])
      service.components.push({ name: item.name, version: item.version, source: item.origin });
    if ("languages" in site && site.languages.includes("HTML moderne (doctype HTML5)"))
      service.components.push({ name: "HTML", version: "doctype HTML5", source: "Document servi" });
    service.at = report.checkedAt ?? service.at;
  }
  const withVersion = targets.filter(target => target.components.some(component => !!component.version));
  return {
    id: detail.project.id, name: detail.project.name,
    observed: withVersion.length, expected: targets.length,
    oldestAt: withVersion.map(target => target.at).filter(Boolean).sort()[0] || null,
    missing: targets.filter(target => !withVersion.includes(target)).map(target => target.name),
  };
}

export type FleetProjectVersions = ReturnType<typeof fleetProjectVersions>;
