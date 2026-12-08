import { productionVersions } from "./production-observation";
import type { ProjectObservationDetail } from "./types";

export function fleetProjectVersions(detail: ProjectObservationDetail) {
  const targets = productionVersions(detail);
  const withVersion = targets.filter(target => target.components.some(component => !!component.version));
  return {
    id: detail.project.id, name: detail.project.name,
    observed: withVersion.length, expected: targets.length,
    oldestAt: withVersion.map(target => target.at).filter(Boolean).sort()[0] || null,
    missing: targets.filter(target => !withVersion.includes(target)).map(target => target.name),
  };
}

export type FleetProjectVersions = ReturnType<typeof fleetProjectVersions>;
