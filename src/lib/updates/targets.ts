import { readBrowserHosts } from "./browser-test-storage";
import { deploymentNodePin } from "./preview-targets";
import { backupRevision, readProjectRepairs } from "./project-repair";
import { recordedNpmDeployments } from "./npm-release-source";
import { readStandalonePnpm } from "./standalone-pnpm";
import { sharedLocks } from "./shared-lock";
import { archivedSources } from "./vercel-archive-source";
import { productionTargetHeld, railwayProductionServices } from "../production-observation";
import { hostingControlIssue } from "../hosting-controls";
import { suspendedVercelSibling } from "./source-impact";
import { vercelState } from "../vercel";
import { railwayTrackingState } from "../railway";
import { projectHostingInstallations } from "../hosting-discovery";
import { requireProject } from "../db";
import { ApiError } from "../http";
import { githubUpdateToken, repositoryAllowed } from "./github";
import { readConfiguredUpdateTargets, readUpdateSource } from "./storage";
import type { UpdateTarget } from "./types";
import { maintenanceCapability, vercelNodeSuspended } from "./capabilities";
import { readAutomaticControls } from "../automatic-control-storage";
import { readProjectRouting } from "../production-routing";
import type { AutomaticControl } from "../automatic-control-state";
import type { ProjectObservationDetail } from "../types";

export function sourceRoot(value: string | null) {
  const root = (value || "").replace(/^\/+|\/+$/g, "");
  if (root && (root.split("/").some(part => !part || part === "." || part === ".." || part.startsWith("-")) || /[\\\x00-\x1f]/.test(root))) throw new ApiError("Le répertoire source n’est pas valide.");
  return root;
}
export function updateScope(target: UpdateTarget) {
  return target.mode === "git" ? `git:${target.repository!.toLowerCase()}` : `${target.provider}:${target.connectionId}:${target.remoteId}:${target.environmentId || ""}`;
}
export async function updateTargets(projectId: string, railwaySnapshot?: ReturnType<typeof railwayTrackingState>): Promise<UpdateTarget[]> {
  return (await projectTargetSnapshot(projectId, railwaySnapshot)).targets;
}

export async function projectTargetSnapshot(projectId: string, railwaySnapshot?: ReturnType<typeof railwayTrackingState>) {
  const project = await requireProject(projectId, "live");
  const [vercel, railway, hosting, routing] = await Promise.all([vercelState(), railwaySnapshot ?? railwayTrackingState({ projectIds: [projectId] }), projectHostingInstallations(projectId), readProjectRouting(projectId, project.url)]);
  const detail = { project, vercel: vercel.projects.filter(item => item.projectId === projectId), railway: railway.projects.filter(item => item.projectId === projectId), hosting, routing };
  const prepared = await prepareUpdateTargets(detail);
  return { detail, targets: prepared.qualify(await readAutomaticControls(prepared.ids), vercel.projects) };
}

export async function prepareUpdateTargets({ project, vercel = [], railway = [], hosting = [], routing }: ProjectObservationDetail, configuredTargets?: ReadonlySet<string>) {
  const projectId = project.id;
  const configured = configuredTargets ?? (await readConfiguredUpdateTargets([projectId])).get(projectId)!;
  const targets: UpdateTarget[] = [];
  const revisions = new Map<string, string>();
  for (const item of vercel.filter(item => !item.excluded)) {
    targets.push({ id: `vercel:${item.connectionId}:${item.id}`, projectId, name: item.name, provider: "vercel", connectionId: item.connectionId, remoteId: item.id, environmentId: null, repository: item.repository, branch: item.productionBranch || item.production?.branch || null, root: sourceRoot(item.rootDirectory), url: item.domains.find(domain => domain.environment === "production" && !domain.redirect)?.name ? `https://${item.domains.find(domain => domain.environment === "production" && !domain.redirect)!.name}/` : project.url || null, mode: item.repository ? "git" : "archive", configured: item.configured, unavailable: hostingControlIssue("Vercel", item) || (item.missingSince ? "Projet non retrouvé chez Vercel." : null) });
  }
  for (const item of railway) {
    for (const service of railwayProductionServices(item.services, item.productionEnvironmentId)) {
      const evidence = service.activeDeployments[0]?.evidence;
      targets.push({ id: `railway:${item.connectionId}:${service.id}:${service.environmentId}`, projectId, name: service.name, provider: "railway", builder: service.builder, connectionId: item.connectionId, remoteId: service.id, environmentId: service.environmentId, repository: service.repository, branch: evidence?.branch || null, root: sourceRoot(service.rootDirectory), url: service.domains[0] ? `https://${service.domains[0]}${service.healthcheckPath || "/"}` : null, mode: service.image ? "image" : service.repository ? "git" : "archive", ...(service.image ? { image: service.image } : {}), configured: item.configured, unavailable: hostingControlIssue("Railway", item) || (item.missingSince ? "Projet non retrouvé chez Railway." : !service.image && !["RAILPACK", "DOCKERFILE"].includes(service.builder) ? "Construction personnalisée : une adaptation est nécessaire." : null) });
    }
  }
  for (const item of hosting) {
    if (item.kind !== "wordpress") {
      targets.push({ id: `hosting:${item.id}`, projectId, name: item.domains[0] || project.name, provider: "o2switch", connectionId: item.connectionId, remoteId: item.id, environmentId: null, repository: null, branch: null, root: item.documentRoot, url: item.domains[0] ? `https://${item.domains[0]}/` : null, mode: "archive", configured: true, unavailable: "Maintenance spécifique à qualifier.", capability: maintenanceCapability({ provider: "o2switch", repository: null, root: item.documentRoot, url: null, mode: "archive" }, { installation: item.kind }) });
      continue;
    }
    const id = "wordpress:" + item.id;
    const agent = configured.has(id) && (await readUpdateSource(id))?.settings.localAgent;
    const revision = agent && backupRevision(agent);
    if (revision) revisions.set(id, revision);
    const ready = !!agent && agent.ready && agent.environment === "production" && item.suggestedEnvironment === "production" && !item.missingSince && !item.ignored;
    let url = item.domains[0] ? `https://${item.domains[0]}/` : null;
    try {
      const home = new URL(item.inventory?.site?.home || "");
      if (home.protocol === "https:" && !home.username && !home.password && [...item.domains, ...item.aliases].includes(home.hostname)) url = home.href;
    } catch {}
    targets.push({ id, projectId, name: item.domains[0] || project.name, provider: "o2switch", connectionId: item.connectionId, remoteId: item.id, environmentId: null, repository: null, branch: null, root: item.documentRoot, url, mode: "wordpress", configured: ready, unavailable: ready ? null : "Agent de production WordPress à confirmer.",
      capability: { family: "wordpress", workload: "web", status: ready ? "automatic" : "qualify", adapter: ready ? "wordpress" : null, label: "WordPress", reason: ready ? "Extensions et thèmes vérifiés par l’agent de production." : "Agent de production WordPress à confirmer." } });
  }
  const receipts = await recordedNpmDeployments(targets.filter(t => t.provider === "railway" && t.mode === "git").map(t => t.id));
  for (const target of targets) {
    const deployment = receipts.get(target.id);
    if (!deployment) continue;
    const service = railway.find(item => item.connectionId === target.connectionId &&
      item.services.some(service => service.id === target.remoteId && service.environmentId === target.environmentId))?.services
      .find(service => service.id === target.remoteId && service.environmentId === target.environmentId);
    if (service?.activeDeployments.length === 1 && service.activeDeployments[0].id === deployment &&
      service.activeDeployments[0].status === "SUCCESS") target.npmDeploymentId = deployment;
  }
  const browserHosts = await readBrowserHosts(vercel.flatMap(v => !v.excluded && v.configured && v.repository && !v.rootDirectory && v.production?.commit ? [{ id: "vercel:"+v.connectionId+":"+v.id, commit:v.production.commit }] : []));
  const standalone = await readStandalonePnpm(vercel.filter(v => !v.excluded && !v.rootDirectory).map(v => ({ id: `vercel:${v.connectionId}:${v.id}`, commit: v.production?.commit })));
  const archives = await archivedSources(vercel.flatMap(v => !v.excluded && v.production && !v.production.commit ? [{ id: `vercel:${v.connectionId}:${v.id}`, deploy: v.production.id }] : []));
  const shared = await sharedLocks([
    ...vercel.flatMap(v => v.production ? [{ id: `vercel:${v.connectionId}:${v.id}`, deployment: v.production.id }] : []),
    ...railway.flatMap(r => railwayProductionServices(r.services,r.productionEnvironmentId).flatMap(s => s.activeDeployments.length === 1 ? [{ id: `railway:${r.connectionId}:${s.id}:${s.environmentId}`, deployment: s.activeDeployments[0].id }] : [])),
  ]);
  for (const target of targets) {
    const workspace = shared.exact.get(target.id) || shared.previous.get(target.id);
    const commit = vercel.find(v => v.connectionId === target.connectionId && v.id === target.remoteId)?.production?.commit;
    if (workspace && commit) revisions.set(target.id, commit);
  }
  const repairs = await readProjectRepairs(targets.flatMap(target => {
    const revision = revisions.get(target.id);
    return revision ? [{ target, revision }] : [];
  }));
  function qualify(controls: ReadonlyMap<string, AutomaticControl>, fleet = vercel) {
    return targets.map(target => {
      const cached = controls.get(target.id);
      const archive = archives.get(target.id);
      const archiveReason = archive?.kind === "html" ? "Site HTML publié sans manifeste de dépendances à mettre à jour." :
        archive?.kind === "empty" ? "Le manifeste publié ne déclare aucune dépendance npm." : undefined;
      const receipt = standalone.get(target.id);
      const q = cached?.sourceQualification;
      const independent = q && receipt?.commit === q.commit && q.lock === "pnpm-lock.yaml" && !q.root ? receipt : undefined;
      const v = vercel.find(item => item.connectionId === target.connectionId && item.id === target.remoteId);
      const r = railway.flatMap(item => item.connectionId === target.connectionId ? item.services : []).find(item => item.id === target.remoteId && item.environmentId === target.environmentId);
      const active = r?.activeDeployments;
      const fromNpmArchive = !!target.npmDeploymentId;
      const evidence = active?.[0]?.evidence;
      const priorWorkspace = shared.previous.get(target.id);
      const revision = v?.production?.commit || evidence?.commit;
      const deployment = v?.production?.id || (active?.length === 1 && active[0].id);
      const refreshWorkspace = priorWorkspace && priorWorkspace.repository === target.repository && priorWorkspace.serviceRoot === target.root && q?.sharedLock && deployment && q.repository === target.repository && q.root === target.root && q.commit === revision &&
        q.lock === (priorWorkspace.manager === "npm" ? "package-lock.json" : "pnpm-lock.yaml") &&
        (v ? v.rootDirectory === priorWorkspace.member && v.framework === "fastify" : r?.builder === "RAILPACK" && !target.root)
        ? { member: priorWorkspace.member, manager: priorWorkspace.manager, deployment, commit: q.commit } : undefined;
      const exact = shared.exact.get(target.id);
      const workspace = exact && exact.repository === target.repository && exact.serviceRoot === target.root ? exact : refreshWorkspace;
      const observedCapability = workspace ? {
        family: "node" as const, workload: "web" as const, adapter: "node-web" as const, status: "automatic" as const,
        label: "Application en workspace", reason: "Verrou commun et membres qualifiés sur la production active.",
      } : fromNpmArchive && target.url ? {
        family: "node" as const, workload: "web" as const, adapter: "node-web" as const, status: "automatic" as const,
        label: "Application Node", reason: "Dépendances identifiées par le reçu du déploiement Railway actif.",
      } : target.capability || maintenanceCapability(target, target.mode === "wordpress" ? { installation: "wordpress" } : v ? { framework: v.production?.framework || v.framework, runtimes: v.production?.analysis?.status === "observed" && !v.production.analysis.truncated && !v.production.analysis.refreshFailed ? v.production.analysis.runtimes.map(item => item.name) : undefined, commit: v.production?.commit, source: independent ? { ...q, sharedLock: false } : q } : { framework: evidence?.framework, staticSite: evidence?.staticSite, image: r?.image, cron: r?.cronSchedule, commit: evidence?.commit, source: cached?.sourceQualification });

      const displaced = productionTargetHeld({ routing }, target.provider, target.remoteId);
      const builderConflict = active?.length === 1 && target.mode === "git" && r?.builder === "RAILPACK" &&
        evidence?.builder === "NIXPACKS";
      const repair = repairs.get(target.id) || (builderConflict
        ? "Railway utilise NIXPACKS en production et RAILPACK pour le prochain build. Validez la migration ou réalignez les constructeurs avant la mise à jour."
        : undefined);
      const browserValidation = browserHosts.has(target.id) && v?.production?.commit && !archive && !workspace && !independent &&
        (observedCapability.status === "automatic" || observedCapability.reason === vercelNodeSuspended) &&
        observedCapability.family === "node" ? { commit:v.production.commit, deployment:v.production.id } : undefined;
      const capability = browserValidation && observedCapability.reason === vercelNodeSuspended ? {
        ...observedCapability, adapter:"node-web" as const, status:"automatic" as const,
        reason:"Les tests navigateur s’exécutent en environnement isolé avant la publication des dépendances sur Vercel.",
      } : observedCapability;
      const sibling = !workspace && capability.status === "automatic" && suspendedVercelSibling(target, fleet);
      const nodePin = v && !workspace && !displaced && !sibling && deploymentNodePin(target, v, cached);
      if (nodePin) target = { ...target, nodePin };
      return { ...target, ...(browserValidation && { browserValidation }), ...(repair && { sourceBlock: repair }), ...(workspace && { sharedLock: workspace }), ...(archive && { vercelArchive: archive }), ...(independent && { standalonePnpm: independent }), capability, unavailable: project.lifecycle !== "active" ? "Projet archivé." : displaced ? "Ce service ne correspond plus à la destination publique confirmée." : repair ? repair : archiveReason ? archiveReason : capability.status !== "automatic" ? capability.reason : sibling ? `Publication suspendue. La branche déploie aussi ${sibling.name} sur Vercel.` : target.unavailable || (!target.url && capability.adapter !== "node-worker" && capability.adapter !== "railway-image" ? "Renseignez une URL pour vérifier le site après publication." : !target.configured ? "Configurez l’accès de mise à jour une première fois." : target.mode === "git" ? !target.branch && !fromNpmArchive && !workspace ? "Synchronisez l’hébergement pour identifier la branche de production." : !browserValidation && !(target.provider === "vercel" && capability.adapter === "node-static") && (!repositoryAllowed(target.repository!) || !githubUpdateToken(target.repository!)) ? "Autorisez ce dépôt dans les accès de mise à jour GitHub." : null : target.mode === "archive" && !configured.has(target.id) ? "Ajoutez les sources du projet une première fois." : null) };
    });
  }
  return { ids: targets.map(target => target.id), targets, qualify };
}
