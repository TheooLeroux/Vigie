import { projectObservations } from "./observation-freshness";
import type { ServiceCoverage } from "./project-security";
import type { ProjectObservationDetail } from "./types";

export function wordpressWatchProject(detail: ProjectObservationDetail, services: ServiceCoverage[]) {
  const observations = projectObservations(detail);
  const sites = (detail.hosting ?? []).flatMap(site => {
    if (site.kind !== "wordpress" || site.ignored) return [];
    const observation = observations.find(item => item.id === `o2switch:${site.id}`);
    if (!observation) return [];
    const security = services.find(item => item.id === `wordpress:${site.id}`);
    return [{
      id: site.id, name: site.domains[0] || site.connectionName,
      version: site.inventory?.wordpress?.version ?? null,
      php: site.inventory?.php?.version ?? null,
      plugins: site.inventory?.plugins.length ?? null,
      themes: site.inventory?.themes.length ?? null,
      inventoryAt: observation.at ?? null, inventoryStatus: observation.status,
      securityAt: security?.checkedAt ?? null, securityStatus: security?.status ?? "pending" as const,
    }];
  });
  if (!sites.length) return null;
  const routing = detail.routing;
  return {
    project: { id: detail.project.id, name: detail.project.name },
    publicSite: routing && { host: routing.host, checkedAt: routing.checkedAt, availability: routing.availability },
    sites,
  };
}

export type WordPressWatchProject = NonNullable<ReturnType<typeof wordpressWatchProject>>;
