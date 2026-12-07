import type { ProjectObservationDetail } from "./types";
import { railwayRuntimeDeployments } from "./railway-status";
import { deploymentObservationLifetime, observationIsFresh, wordpressInventoryIsFresh, wordpressObservationLifetime } from "./observation-freshness";
import type { RailwayService } from "./railway-types";
import type { VercelDeployment } from "./vercel-types";

export function deploymentObservationIsUsable(item: {
  configured: boolean; observedAt: string; connectionError: string | null; missingSince: string | null;
}, now = Date.now()) {
  return item.configured !== false && !item.connectionError && !item.missingSince &&
    observationIsFresh(item.observedAt, deploymentObservationLifetime, now);
}

export function vercelProductionPublished(deployment: VercelDeployment | null | undefined): deployment is VercelDeployment {
  return !!deployment && deployment.state === "READY" && deployment.publication !== "pending";
}

const vercelInProgress = new Set(["QUEUED", "INITIALIZING", "BUILDING"]);
export function vercelProductionPending(deployment: VercelDeployment | null | undefined) {
  return !!deployment && (vercelInProgress.has(deployment.state) ||
    deployment.state === "READY" && deployment.publication === "pending");
}

export function railwayProductionServices(services: RailwayService[], environmentId?: string | null) {
  if (environmentId === null) return [];
  return services.filter(service => environmentId ? service.environmentId === environmentId : service.environmentName.toLowerCase() === "production");
}

export function productionTargetHeld(detail: Pick<ProjectObservationDetail, "routing">, provider: string, remoteId: string) {
  return detail.routing?.held?.includes(`${provider}:${remoteId}`) ?? false;
}

type ObservedComponent = { name: string; version: string | null; source: string };
type VersionObservation = { id: string; name: string; provider: string; at?: string | null; components: ObservedComponent[] };

export function productionVersions(detail: ProjectObservationDetail, now = Date.now()): VersionObservation[] {
  const versions: VersionObservation[] = [];
  for (const project of detail.vercel || []) {
    if (project.excluded || productionTargetHeld(detail, "vercel", project.id)) continue;
    const valid = deploymentObservationIsUsable(project, now) && vercelProductionPublished(project.production);
    const deployment = valid ? project.production : null;
    const analysis = deployment?.analysis;
    const components: ObservedComponent[] = [];
    if (deployment?.nodeBranch) components.push({ name: "Node.js", version: null, source: `Branche configurée ${deployment.nodeBranch}` });
    if (analysis?.status === "observed" && !analysis.refreshFailed)
      for (const technology of analysis.technologies)
        components.push({ name: technology.name, version: technology.version, source: "Journal de build" });
    versions.push({ id: `vercel:${project.connectionId}:${project.id}`, name: project.name, provider: "Vercel",
      at: deployment ? project.observedAt : null, components });
  }
  for (const project of detail.railway || []) for (const service of railwayProductionServices(project.services, project.productionEnvironmentId)) {
    if (productionTargetHeld(detail, "railway", service.id)) continue;
    const active = deploymentObservationIsUsable(project, now) ? railwayRuntimeDeployments(service) : [];
    const components = active.flatMap(deployment => (deployment.evidence?.packages || []).map(pkg => ({
      name: pkg.name === "node" ? "Node.js" : pkg.name, version: pkg.version,
      source: pkg.usage === "runtime" ? "Exécution selon le build" : "Métadonnées de build",
    })));
    versions.push({ id: `railway:${project.connectionId}:${service.id}:${service.environmentId}`, name: service.name, provider: "Railway",
      at: active.length ? project.observedAt : null, components });
  }
  for (const site of detail.hosting || []) {
    if (site.ignored || productionTargetHeld(detail, "o2switch", site.id)) continue;
    const components: ObservedComponent[] = [];
    const inventory = site.kind === "wordpress" && wordpressInventoryIsFresh(site, now) ? site.inventory : null;
    const fileVersion = !site.missingSince && !site.inspectionError && observationIsFresh(site.observedAt, wordpressObservationLifetime, now) ? site.version : null;
    if (site.kind === "wordpress") {
      components.push({ name: "WordPress", version: inventory?.wordpress?.version ?? fileVersion,
        source: inventory?.wordpress && inventory.source === "wordpress-observer" ? "Inventaire WordPress" : "Fichiers de l’hébergement" });
      components.push({ name: "PHP", version: inventory?.php?.version ?? null, source: "PHP web" });
      if (inventory?.database) components.push({ name: "Base de données", version: inventory.database.version, source: "Inventaire WordPress" });
    } else if (fileVersion) {
      components.push({ name: site.kind === "dolibarr" ? "Dolibarr" : "Application", version: fileVersion, source: "Fichiers de l’hébergement" });
    }
    versions.push({ id: `o2switch:${site.id}`, name: site.domains[0] || detail.project.name, provider: "o2switch",
      at: inventory?.observedAt ?? (fileVersion ? site.observedAt : null), components });
  }
  for (const observation of versions)
    observation.components = [...new Map(observation.components.map(component => [JSON.stringify(component), component])).values()];
  return versions;
}
