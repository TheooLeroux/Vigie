import { z } from "zod";
import { deploymentEvidence } from "./connectors/railway-evidence";
import { list } from "./db";
import { claimHostingObservation, hostingStorage, readCatalogReports } from "./hosting-storage";
import { deployedImageReference, normalizeImageDigest } from "./image-reference";
import { deploymentObservationIsUsable, productionTargetHeld, railwayProductionServices } from "./production-observation";
import { readProjectRoutings } from "./production-routing";
import { railwayTrackingState } from "./railway";
import { railwayRuntimeDeployments } from "./railway-status";
import type { Project } from "./types";
import { mapConcurrent } from "./updates/planning";
import { readRailwayInstance } from "./updates/providers";
import { readRailpackScans } from "./updates/railpack-image-control";
import { readRailwayContainerVersions, readRailwayImageVersions, readRailwayStaticVersions } from "./updates/railway-version-evidence";

const keyPrefix = "production:versions:railway:1:";
const lifetime = 60 * 60_000;
const partialLifetime = 15 * 60_000;
const runtimeStatuses = ["SUCCESS", "CRASHED", "SLEEPING", "REMOVING"];
const instanceSchema = z.object({
  service: z.object({ projectId: z.string() }),
  serviceInstance: z.object({
    source: z.object({ image: z.string().nullish() }).nullish(),
    activeDeployments: z.array(z.object({ id: z.string(), status: z.string(), meta: z.unknown() })),
  }),
});

function stamp(deployments: { id: string; status: string; imageDigest: string | null }[]) {
  return JSON.stringify(deployments.map(({ id, status, imageDigest }) => [id, status, imageDigest]).sort((a, b) => a[0]!.localeCompare(b[0]!)));
}

async function railwayVersionTargets(projectId?: string) {
  const [inventory, allProjects] = await Promise.all([railwayTrackingState(), list<Project>("projects", "live")]);
  const projects = allProjects.filter(project => project.lifecycle === "active" && (!projectId || project.id === projectId));
  const active = new Set(projects.map(project => project.id));
  const routing = await readProjectRoutings(projects);
  const targets = inventory.projects.flatMap(project => {
    const linked = project.projectId;
    if (!linked || !active.has(linked) || !deploymentObservationIsUsable(project)) return [];
    return railwayProductionServices(project.services, project.productionEnvironmentId)
      .filter(service => !productionTargetHeld({ routing: routing.get(linked) }, "railway", service.id))
      .map(service => {
        const deployments = railwayRuntimeDeployments(service).map(deployment => {
          const imageDigest = normalizeImageDigest(deployment.evidence?.imageDigest);
          const manifest = deployment.evidence?.packages.map(({ name, version, usage }) => ({ name, version, usage })) ?? [];
          return {
            id: deployment.id, status: deployment.status, imageDigest, manifest,
            railpackVersion: deployment.evidence?.railpackVersion ?? null,
            staticSite: deployment.evidence?.staticSite ?? false,
            image: service.image ? deployedImageReference(service.image, imageDigest) : null,
          };
        });
        const targetId = `railway:${project.connectionId}:${service.id}:${service.environmentId}`;
        return {
          key: `${keyPrefix}${project.connectionId}:${service.id}:${service.environmentId}`,
          targetId,
          provider: "railway" as const, connectionId: project.connectionId, remoteId: service.id, environmentId: service.environmentId,
          projectId: linked, railwayProjectId: project.id, root: service.rootDirectory, cron: !!service.cronSchedule,
          image: service.image, deployments, revision: stamp(deployments),
        };
      });
  });
  const scans = await readRailpackScans(targets.map(target => target.targetId));
  return targets.map(target => {
    const scan = scans.get(target.targetId);
    const deployments = target.deployments.map(deployment => ({
      ...deployment,
      minimalStatic: scan?.caddy === "minimal-static" && !!scan.report && scan.projectId === target.projectId &&
        scan.deploymentId === deployment.id && !!deployment.imageDigest && scan.imageDigest === deployment.imageDigest,
    }));
    return { ...target, deployments, staticRevision: deployments.filter(deployment => deployment.minimalStatic).map(deployment => deployment.id).sort().join(",") };
  });
}

type VersionTarget = Awaited<ReturnType<typeof railwayVersionTargets>>[number];
type ImageInventory = Awaited<ReturnType<typeof readRailwayImageVersions>>;
type Binding = Pick<VersionTarget, "projectId" | "railwayProjectId" | "root" | "image" | "revision">;
type CurrentReport = Binding & {
  expiresAt: string;
  staticRevision?: string;
  deployments: { image: string | null; imageInventory: ImageInventory | null }[];
};
function sameTarget(report: (Binding & { staticRevision?: string }) | undefined, target: VersionTarget) {
  return report?.projectId === target.projectId && report.railwayProjectId === target.railwayProjectId &&
    report.root === target.root && report.image === target.image && report.revision === target.revision &&
    (report.staticRevision ?? "") === target.staticRevision;
}

async function pendingRailwayVersions(projectId?: string) {
  const targets = await railwayVersionTargets(projectId);
  const reports = await readCatalogReports<CurrentReport>(targets.map(target => target.key));
  const now = new Date().toISOString();
  const due = targets.filter(target => {
    const report = reports.get(target.key);
    return !report || report.expiresAt <= now || !sameTarget(report, target);
  });
  const images = new Map<string, ImageInventory>();
  for (const report of reports.values()) {
    for (const { image, imageInventory } of report.deployments) {
      if (image && imageInventory?.packages.length) images.set(image, imageInventory);
    }
  }
  return { due, images, deferred: targets.length - due.length };
}

export async function planRailwayVersions(projectId?: string) {
  const { due, images } = await pendingRailwayVersions(projectId);
  return { needed: due.length > 0, images: due.some(target => target.deployments.some(deployment =>
    deployment.minimalStatic || deployment.image && !images.has(deployment.image))) };
}

const defaultReaders = { container: readRailwayContainerVersions, image: readRailwayImageVersions, instance: readRailwayInstance, staticVersions: readRailwayStaticVersions };

export async function collectRailwayProductionVersions(projectId?: string, readers: Omit<typeof defaultReaders, "staticVersions"> & Partial<Pick<typeof defaultReaders, "staticVersions">> = defaultReaders) {
  const { due, images: cachedImages, deferred } = await pendingRailwayVersions(projectId);
  const images = new Map<string, Promise<ImageInventory>>([...cachedImages].map(([image, inventory]) => [image, Promise.resolve(inventory)]));
  function imagePackages(image: string) {
    const previous = images.get(image);
    if (previous) return previous;
    const pending = readers.image(image);
    images.set(image, pending);
    return pending;
  }
  const result = await mapConcurrent(due, 3, async target => {
    try {
      const release = await claimHostingObservation(target.key);
      if (!release) return "deferred";
      try {
        const checkedAt = new Date().toISOString();
        const fresh = await readCatalogReports<CurrentReport>([target.key], checkedAt);
        if (sameTarget(fresh.get(target.key), target)) return "deferred";
        const deployments = [];
        for (const deployment of target.deployments) {
          const issues: string[] = [];
          let imageInventory: ImageInventory | null = null;
          let staticBinary: Awaited<ReturnType<typeof readRailwayStaticVersions>> | null = null;
          let instances: Awaited<ReturnType<typeof readRailwayContainerVersions>> = [];
          if (deployment.image) {
            try { imageInventory = await imagePackages(deployment.image); }
            catch { issues.push("Inventaire de l’image publique indisponible par empreinte."); }
            if (imageInventory && !imageInventory.packages.length) issues.push("Aucune version de paquet exposée par l’image publique.");
          }
          if (deployment.status === "SUCCESS" && deployment.minimalStatic) {
            try {
              staticBinary = await (readers.staticVersions ?? readRailwayStaticVersions)(target, deployment.id);
              if (!staticBinary.packages.some(pkg => pkg.ecosystem === "golang" &&
                /^(?:github\.com\/caddyserver\/)?caddy(?:\/v2)?$/.test(pkg.name))) {
                issues.push("Version exacte de Caddy non déclarée dans le binaire actif.");
              }
            } catch { issues.push("Inventaire du binaire statique actif indisponible par SFTP."); }
          } else if (deployment.status === "SUCCESS" && deployment.imageDigest) {
            try { instances = await readers.container(target, deployment.id); }
            catch {
              issues.push(target.cron ? "Conteneur de la tâche planifiée indisponible au moment de la lecture." : "Versions du conteneur actif non confirmées par Railway.");
            }
          } else {
            issues.push("Lecture du conteneur indisponible pour cet état ou cette empreinte de déploiement.");
          }
          if (imageInventory?.truncated || staticBinary?.truncated || instances.some(instance => instance.truncated || instance.nodePackages === "partial")) {
            issues.push("Inventaire des paquets partiel.");
          }
          if (!deployment.staticSite && instances.some(instance =>
            instance.runtimes.some(runtime => runtime.name === "node") && instance.nodePackages === "missing")) {
            issues.push("Dépendances Node installées non visibles dans les répertoires applicatifs inspectés.");
          }
          if (!deployment.manifest.length && !imageInventory?.packages.length && !staticBinary?.packages.length &&
            !instances.some(instance => instance.packages.length || instance.runtimes.length)) {
            issues.push("Aucune version de composant attestée pour ce déploiement.");
          }
          deployments.push({ ...deployment, imageInventory, staticBinary, instances, issues });
        }

        const raw = instanceSchema.parse(await readers.instance(target));
        const actual = raw.serviceInstance.activeDeployments.filter(deployment => runtimeStatuses.includes(deployment.status))
          .map(({ id, status, meta }) => ({ id, status, imageDigest: normalizeImageDigest(deploymentEvidence(meta)?.imageDigest) }));
        const current = (await railwayVersionTargets(target.projectId)).find(item => item.key === target.key);
        if (raw.service.projectId !== target.railwayProjectId || (raw.serviceInstance.source?.image ?? null) !== target.image ||
          stamp(actual) !== target.revision || !current || !sameTarget(current, target)) return "deferred";

        const issues = deployments.length ? [] : ["Aucun déploiement Railway actif identifié."];
        const partial = issues.length > 0 || deployments.some(deployment => deployment.issues.length);
        const expiresAt = new Date(Date.parse(checkedAt) + (partial ? partialLifetime : lifetime)).toISOString();
        const report = {
          projectId: target.projectId, railwayProjectId: target.railwayProjectId, serviceId: target.remoteId, expiresAt,
          environmentId: target.environmentId, root: target.root, image: target.image, revision: target.revision,
          staticRevision: target.staticRevision, checkedAt,
          deployments, issues,
        };
        await (await hostingStorage()).prepare(`INSERT INTO wordpress_catalog(cache_key,data,expires_at) VALUES(?,?,?)
          ON CONFLICT(cache_key) DO UPDATE SET data=excluded.data,expires_at=excluded.expires_at
          WHERE json_extract(wordpress_catalog.data,'$.checkedAt')<json_extract(excluded.data,'$.checkedAt')`).run(
          target.key, JSON.stringify(report), expiresAt,
        );
        return partial ? "limited" : "checked";
      } finally {
        await release();
      }
    } catch {
      return "failed";
    }
  });
  return {
    checked: result.filter(status => status === "checked" || status === "limited").length,
    failed: result.filter(status => status === "failed").length,
    known: 0,
    deferred: deferred + result.filter(status => status === "deferred").length,
    limited: result.filter(status => status === "limited").length,
  };
}
