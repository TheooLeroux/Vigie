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
import { readRailwayDeploymentInstances, readRailwayInstance } from "./updates/providers";
import { awaitRailwayCronInstance, railwayCronWaitBudget } from "./updates/railway-cron-window";
import { readRailwayBinaryVersions, readRailwayContainerVersions, readRailwayImageVersions } from "./updates/railway-version-evidence";
import type { RailwayPublication } from "./automatic-control-state";
import type { UpdateTarget } from "./updates/types";
import { observationIsFresh } from "./observation-freshness";
import { caddyModule, readCaddyBuild, type CaddyBuild } from "./updates/railway-caddy-build";

const keyPrefix = "production:versions:railway:1:";
const lifetime = 60 * 60_000;
const partialLifetime = 15 * 60_000;
const cronRetryLifetime = 4 * 60_000;
const runtimeStatuses = ["SUCCESS", "CRASHED", "SLEEPING", "REMOVING"];
const deploymentInstanceSchema = z.object({ status: z.string() });
const instanceSchema = z.object({
  service: z.object({ projectId: z.string() }),
  serviceInstance: z.object({
    source: z.object({ image: z.string().nullish() }).nullish(),
    cronSchedule: z.string().nullable(),
    nextCronRunAt: z.iso.datetime().nullable(),
    activeDeployments: z.array(z.object({ id: z.string(), status: z.string(), meta: z.unknown(), instances: z.array(deploymentInstanceSchema) })),
  }),
});

function stamp(deployments: { id: string; status: string; imageDigest: string | null }[]) {
  return JSON.stringify(deployments.map(({ id, status, imageDigest }) => [id, status, imageDigest]).sort((a, b) => a[0]!.localeCompare(b[0]!)));
}

async function railwayVersionTargets(projectId?: string) {
  const [inventory, allProjects] = await Promise.all([railwayTrackingState(), list<Project>("projects", "live")]);
  const projects = allProjects.filter(project => project.lifecycle === "active" && (!projectId || project.id === projectId));
  const active = new Map(projects.map(project => [project.id, project.name]));
  const routing = await readProjectRoutings(projects);
  return inventory.projects.flatMap(project => {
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
        return {
          key: `${keyPrefix}${project.connectionId}:${service.id}:${service.environmentId}`,
          provider: "railway" as const, connectionId: project.connectionId, remoteId: service.id, environmentId: service.environmentId,
          projectId: linked, projectName: active.get(linked)!, railwayProjectId: project.id, root: service.rootDirectory,
          name: service.name, cronSchedule: service.cronSchedule,
          image: service.image, deployments, revision: stamp(deployments),
        };
      });
  });
}

type VersionTarget = Awaited<ReturnType<typeof railwayVersionTargets>>[number];
type ImageInventory = Awaited<ReturnType<typeof readRailwayImageVersions>>;
type ContainerInventory = Awaited<ReturnType<typeof readRailwayContainerVersions>>;
type BinaryInventory = Awaited<ReturnType<typeof readRailwayBinaryVersions>> & { caddyBuild?: CaddyBuild };
function reusableBinary(inventory?: BinaryInventory | null) {
  if (inventory?.truncated || inventory?.unidentifiedExecutables) return;
  if (inventory?.unversioned.includes(caddyModule) && inventory.minimalCaddy === undefined) return;
  return inventory;
}
type Binding = Pick<VersionTarget, "projectId" | "railwayProjectId" | "root" | "image" | "revision">;
type CurrentReport = Binding & {
  checkedAt: string;
  expiresAt: string;
  inventoryVersion?: number;
  cronSchedule?: string | null;
  nextCronRunAt?: string | null;
  deployments: {
    id: string;
    status: string;
    image: string | null;
    imageDigest: string | null;
    imageInventory: ImageInventory | null;
    binaryInventory?: BinaryInventory | null;
    instances?: ContainerInventory;
    containerAt?: string;
  }[];
};

type InventoryTarget = Pick<UpdateTarget, "projectId" | "connectionId" | "remoteId" | "environmentId" | "root">;
async function versionedDeployment(target: InventoryTarget, publication: RailwayPublication) {
  const key = keyPrefix + [target.connectionId, target.remoteId, target.environmentId].join(":");
  const report = (await readCatalogReports<CurrentReport & { serviceId: string; environmentId: string }>([key])).get(key);
  // An incomplete binary or OS inventory expires early. The independently complete npm read keeps its normal lifetime.
  if (report?.inventoryVersion !== 2 || report.projectId !== target.projectId || report.serviceId !== target.remoteId ||
    report.environmentId !== target.environmentId || (report.root || "").replace(/^\/+|\/+$/g, "") !== target.root ||
    !observationIsFresh(report.checkedAt, lifetime) || report.deployments.length !== 1) return;
  const [deployment] = report.deployments;
  if (deployment.id === publication.deploymentId && deployment.status === "SUCCESS" && deployment.imageDigest === publication.imageDigest) return deployment;
}

export async function readRailwayCaddyInventory(target: InventoryTarget, publication: RailwayPublication) {
  const inventory = (await versionedDeployment(target, publication))?.binaryInventory;
  if (inventory?.minimalCaddy && inventory.caddyBuild && !inventory.truncated && inventory.executables === 1 &&
    inventory.unidentifiedExecutables === 0 && !inventory.unversioned.length && inventory.packages.some(pkg => pkg.name === "stdlib") &&
    inventory.packages.some(pkg => pkg.name === caddyModule && pkg.version === inventory.caddyBuild?.version) &&
    inventory.packages.every(pkg => pkg.ecosystem === "golang")) return { ...inventory.caddyBuild, packages: inventory.packages };
}

export async function readRailwayRuntimeNpm(target: UpdateTarget, publication: RailwayPublication) {
  const deployment = await versionedDeployment(target, publication);
  if (!deployment?.instances?.length || deployment.instances.some(instance => instance.truncated || instance.nodePackages !== "read")) return;
  return deployment.instances.flatMap(instance => instance.packages.filter(pkg => pkg.ecosystem === "npm"));
}

function missingNodePackages(instances: ContainerInventory, staticSite: boolean) {
  return !staticSite && instances.some(instance => instance.nodePackages === "missing" &&
    instance.runtimes.some(runtime => runtime.name === "node"));
}

function incompleteContainerInventory(instances: ContainerInventory, staticSite: boolean) {
  return instances.some(instance => instance.truncated || instance.nodePackages === "partial") || missingNodePackages(instances, staticSite);
}
function sameTarget(report: Binding | undefined, target: VersionTarget) {
  return report?.projectId === target.projectId && report.railwayProjectId === target.railwayProjectId &&
    report.root === target.root && report.image === target.image && report.revision === target.revision;
}
function matchesDeployment(raw: z.infer<typeof instanceSchema>, target: VersionTarget) {
  const actual = raw.serviceInstance.activeDeployments.filter(deployment => runtimeStatuses.includes(deployment.status))
    .map(({ id, status, meta }) => ({ id, status, imageDigest: normalizeImageDigest(deploymentEvidence(meta)?.imageDigest) }));
  return raw.service.projectId === target.railwayProjectId && (raw.serviceInstance.source?.image ?? null) === target.image &&
    stamp(actual) === target.revision;
}

async function pendingRailwayVersions(projectId?: string) {
  const targets = await railwayVersionTargets(projectId);
  const reports = await readCatalogReports<CurrentReport>(targets.map(target => target.key));
  const now = new Date().toISOString();
  const due = targets.filter(target => {
    const report = reports.get(target.key);
    return report?.inventoryVersion !== 2 || report.expiresAt <= now || !sameTarget(report, target) ||
      target.cronSchedule !== (report.cronSchedule ?? null);
  });
  const images = new Map<string, ImageInventory>();
  for (const report of reports.values()) {
    for (const { image, imageInventory } of report.deployments) {
      if (image && report.inventoryVersion === 2 && imageInventory?.packages.length) images.set(image, imageInventory);
    }
  }
  return { due, images, reports, deferred: targets.length - due.length };
}

export async function planRailwayVersions(projectId?: string) {
  const { due, images, reports } = await pendingRailwayVersions(projectId);
  return { needed: due.length > 0, images: due.some(target => {
    const report = reports.get(target.key);
    return target.deployments.some(deployment => deployment.image ? !images.has(deployment.image) :
      deployment.status === "SUCCESS" && !!deployment.imageDigest &&
      !(sameTarget(report, target) && report?.deployments.some(item => item.id === deployment.id && reusableBinary(item.binaryInventory))));
  }) };
}

const defaultReaders = {
  container: readRailwayContainerVersions, image: readRailwayImageVersions, instance: readRailwayInstance,
  binaries: readRailwayBinaryVersions, cronInstances: readRailwayDeploymentInstances, cronWindow: awaitRailwayCronInstance,
};
type ObservationStatus = "checked" | "limited" | "deferred" | "failed";
type CronObservation = "running" | "cached" | "registry" | "outside-window" | "missed";
type AuditObservation = {
  service: string;
  project: string;
  status: ObservationStatus;
  cronSchedule?: string | null;
  nextCronRunAt?: string | null;
  deployments?: {
    registryPackages: number; containerPackages: number; binaryPackages: number; binaryExecutables: number;
    runtimes: { name: string; version: string }[]; containerAt: string | undefined;
    unversioned: string[]; cronObservation: CronObservation | undefined; issues: string[];
  }[];
};

export async function collectRailwayProductionVersions(
  projectId?: string, readers: typeof defaultReaders & { caddyBuild?: typeof readCaddyBuild } = defaultReaders, audit?: (row: AuditObservation) => void,
) {
  const deadline = Date.now() + railwayCronWaitBudget;
  const { due, images: cachedImages, reports, deferred } = audit
    ? { due: await railwayVersionTargets(projectId), images: new Map<string, ImageInventory>(), reports: new Map<string, CurrentReport>(), deferred: 0 }
    : await pendingRailwayVersions(projectId);
  const images = new Map<string, Promise<ImageInventory>>([...cachedImages].map(([image, inventory]) => [image, Promise.resolve(inventory)]));
  function imagePackages(image: string) {
    const previous = images.get(image);
    if (previous) return previous;
    const pending = readers.image(image);
    images.set(image, pending);
    return pending;
  }
  async function observe(target: VersionTarget): Promise<ObservationStatus> {
    function finish(status: ObservationStatus, row: Omit<AuditObservation, "service" | "project" | "status"> = {}) {
      audit?.({ service: target.name, project: target.projectName, status, ...row });
      return status;
    }
    try {
      const release = audit ? undefined : await claimHostingObservation(target.key);
      if (!audit && !release) return finish("deferred");
      try {
        const checkedAt = new Date().toISOString();
        const freshReport = audit ? undefined : (await readCatalogReports<CurrentReport>([target.key], checkedAt)).get(target.key);
        if (freshReport?.inventoryVersion === 2 && sameTarget(freshReport, target) &&
          target.cronSchedule === (freshReport.cronSchedule ?? null)) return finish("deferred");
        const previous = reports.get(target.key);
        const priorDeployments = sameTarget(previous, target) ? previous?.deployments : undefined;
        const before = instanceSchema.parse(await readers.instance(target));
        if (!matchesDeployment(before, target)) return finish("deferred");
        const { cronSchedule, nextCronRunAt, activeDeployments } = before.serviceInstance;
        let cronPending = false;
        const deployments = [];
        for (const deployment of target.deployments) {
          const prior = priorDeployments?.find(report => report.id === deployment.id && report.imageDigest === deployment.imageDigest);
          const issues: string[] = [];
          let imageInventory: ImageInventory | null = null;
          let binaryInventory: BinaryInventory | null = null;
          let instances: ContainerInventory = [];
          let containerAt: string | undefined;
          let containerUnavailable = false;
          let cronObservation: CronObservation | undefined;
          if (deployment.image) {
            try { imageInventory = await imagePackages(deployment.image); }
            catch { issues.push("Inventaire de l’image publique indisponible par empreinte."); }
            if (imageInventory && !imageInventory.packages.length) issues.push("Aucune version de paquet exposée par l’image publique.");
          }
          if (deployment.status === "SUCCESS" && deployment.imageDigest) {
            // A completed scheduled execution leaves the deployed image unchanged.
            const priorCron = cronSchedule ? prior : undefined;
            if (priorCron?.containerAt && priorCron.instances?.length && !incompleteContainerInventory(priorCron.instances, deployment.staticSite) &&
              (imageInventory?.packages.length || priorCron.binaryInventory)) {
              ({ instances, containerAt } = priorCron);
              cronObservation = "cached";
            } else if (cronSchedule && imageInventory?.packages.length && !imageInventory.truncated && !imageInventory.unversioned.length) {
              cronObservation = "registry";
            } else {
              try {
                if (cronSchedule) {
                  cronObservation = await readers.cronWindow({
                    instances: activeDeployments.find(item => item.id === deployment.id)?.instances ?? [],
                    nextRunAt: nextCronRunAt, previousRunAt: previous?.cronSchedule === cronSchedule ? previous.nextCronRunAt : null, deadline,
                    read: async () => {
                      const status = z.object({ deployment: z.object({
                        id: z.literal(deployment.id), status: z.string(), instances: z.array(deploymentInstanceSchema),
                      }) }).parse(await readers.cronInstances(target, deployment.id)).deployment;
                      return status.status === "SUCCESS" ? status.instances : [];
                    },
                  });
                }
                if (!cronSchedule || cronObservation === "running") instances = await readers.container(target, deployment.id);
                else containerUnavailable = true;
                if (cronSchedule && instances.length && instances.every(instance =>
                  instance.packages.length || instance.runtimes.length)) containerAt = new Date().toISOString();
              } catch {
                containerUnavailable = true;
              }
              if (!instances.length && priorCron?.containerAt && priorCron.instances?.length) ({ instances, containerAt } = priorCron);
            }
            if (!imageInventory?.packages.length) {
              try {
                binaryInventory = reusableBinary(prior?.binaryInventory) ?? (!cronSchedule || cronObservation === "running"
                  ? await readers.binaries(target, deployment.id, instances.length > 0) : null);
                if (binaryInventory?.minimalCaddy && binaryInventory.unversioned.includes(caddyModule)) {
                  const build = await (readers.caddyBuild ?? readCaddyBuild)(target.connectionId, deployment.id).catch(() => undefined);
                  if (build) binaryInventory = { ...binaryInventory, caddyBuild: build,
                    packages: [...binaryInventory.packages, { name: caddyModule, version: build.version, ecosystem: "golang" }],
                    unversioned: binaryInventory.unversioned.filter(name => name !== caddyModule) };
                }
              } catch { issues.push("Inventaire des exécutables hors gestionnaire indisponible par SFTP."); }
            }
            if (containerUnavailable && !instances.length && !imageInventory?.packages.length && !binaryInventory?.executables) {
              issues.push(cronSchedule ? "Conteneur de la tâche planifiée indisponible au moment de la lecture." : "Versions du conteneur actif non confirmées par Railway.");
            }
            if (cronSchedule && !imageInventory?.packages.length && (!containerAt ||
              incompleteContainerInventory(instances, deployment.staticSite) || !binaryInventory)) cronPending = true;
          } else {
            issues.push("Lecture du conteneur indisponible pour cet état ou cette empreinte de déploiement.");
          }
          if (imageInventory?.truncated) issues.push("Inventaire des paquets de l’image partiel.");
          if (binaryInventory?.truncated) issues.push("Inventaire des exécutables hors gestionnaire partiel.");
          if (instances.some(instance => instance.truncated || instance.nodePackages === "partial")) {
            issues.push("Inventaire des paquets du conteneur partiel.");
          }
          const unversioned = new Set([...(imageInventory?.unversioned ?? []), ...(binaryInventory?.unversioned ?? [])]);
          if (unversioned.size) issues.push("Version non déclarée par certains composants de l’inventaire.");
          if (binaryInventory?.unidentifiedExecutables) issues.push("Certains exécutables analysés n’exposent pas de métadonnées reconnues.");
          if (missingNodePackages(instances, deployment.staticSite)) {
            issues.push("Dépendances Node installées non visibles dans les répertoires applicatifs inspectés.");
          }
          if (!deployment.manifest.length && !imageInventory?.packages.length && !binaryInventory?.packages.length &&
            !instances.some(instance => instance.packages.length || instance.runtimes.length)) {
            issues.push("Aucune version de composant attestée pour ce déploiement.");
          }
          deployments.push({ ...deployment, imageInventory, binaryInventory, instances, containerAt, cronObservation, issues });
        }

        const raw = instanceSchema.parse(await readers.instance(target));
        const current = (await railwayVersionTargets(target.projectId)).find(item => item.key === target.key);
        if (!matchesDeployment(raw, target) || raw.serviceInstance.cronSchedule !== cronSchedule ||
          !current || !sameTarget(current, target)) return finish("deferred");

        const issues = deployments.length ? [] : ["Aucun déploiement Railway actif identifié."];
        const partial = issues.length > 0 || deployments.some(deployment => deployment.issues.length);
        const expiresAt = new Date(Date.parse(checkedAt) + (cronPending ? cronRetryLifetime : partial ? partialLifetime : lifetime)).toISOString();
        const report = {
          projectId: target.projectId, railwayProjectId: target.railwayProjectId, serviceId: target.remoteId, expiresAt,
          environmentId: target.environmentId, root: target.root, image: target.image, revision: target.revision,
          inventoryVersion: 2, checkedAt, cronSchedule, nextCronRunAt,
          deployments, issues,
        };
        if (!audit) await (await hostingStorage()).prepare(`INSERT INTO wordpress_catalog(cache_key,data,expires_at) VALUES(?,?,?)
          ON CONFLICT(cache_key) DO UPDATE SET data=excluded.data,expires_at=excluded.expires_at
          WHERE json_extract(wordpress_catalog.data,'$.checkedAt')<json_extract(excluded.data,'$.checkedAt')`).run(
          target.key, JSON.stringify(report), expiresAt,
        );
        return finish(partial ? "limited" : "checked", {
          cronSchedule, nextCronRunAt, deployments: deployments.map(deployment => ({
            registryPackages: deployment.imageInventory?.packages.length ?? 0,
            containerPackages: deployment.instances.reduce((total, instance) => total + instance.packages.length, 0),
            binaryPackages: deployment.binaryInventory?.packages.length ?? 0,
            binaryExecutables: deployment.binaryInventory?.executables ?? 0,
            runtimes: deployment.instances.flatMap(instance => instance.runtimes),
            containerAt: deployment.containerAt,
            unversioned: [...new Set([...(deployment.imageInventory?.unversioned ?? []), ...(deployment.binaryInventory?.unversioned ?? [])])],
            cronObservation: deployment.cronObservation, issues: deployment.issues,
          })),
        });
      } finally {
        await release?.();
      }
    } catch {
      return finish("failed");
    }
  }
  const [normal, scheduled] = await Promise.all([
    mapConcurrent(due.filter(target => !target.cronSchedule), 3, observe),
    mapConcurrent(due.filter(target => target.cronSchedule), 3, observe),
  ]);
  const result = [...normal, ...scheduled];
  return {
    checked: result.filter(status => status === "checked" || status === "limited").length,
    failed: result.filter(status => status === "failed").length,
    known: 0,
    deferred: deferred + result.filter(status => status === "deferred").length,
    limited: result.filter(status => status === "limited").length,
  };
}
