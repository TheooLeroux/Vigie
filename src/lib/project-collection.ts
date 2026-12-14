import { automaticControlFresh, controlSource, type AutomaticControl } from "./automatic-control-state";
import { productionTargetHeld, productionVersions } from "./production-observation";
import { wordpressInventoryIsFresh } from "./observation-freshness";
import type { ProjectObservationDetail } from "./types";
import type { UpdateState, UpdateTarget } from "./updates/types";

const digest = /^[a-f0-9]{64}$/;
function reasonForGap(detail: ProjectObservationDetail, target: UpdateTarget, report: AutomaticControl | undefined, now: number) {
  const source = controlSource(target, detail, now);
  if (!source) return "Production non vérifiable ou relevé de l’hébergeur périmé";
  if (!report || report.identity !== source.identity) return "Contrôle du déploiement actif manquant";
  if (report.error || !automaticControlFresh(report, now)) return "Contrôle en erreur ou périmé";
  const evidence = report.securityCoverage;
  if (!evidence || evidence.deploymentId && evidence.deploymentId !== source.deploymentId) return "Inventaire absent ou associé à un autre déploiement";
  if (target.mode === "wordpress") {
    const site = detail.hosting?.find(site => site.id === target.remoteId && site.connectionId === target.connectionId);
    const data = site?.inventory;
    if (!site || !wordpressInventoryIsFresh(site, now) || evidence.scope !== "wordpress" || data?.collectionMode !== "normal" ||
        !data.wordpress?.version || !data.php?.version || !data.database?.version) return "Inventaire WordPress, PHP ou SQL incomplet";
    if ([...data.plugins, ...data.themes].some(item => !item.version && !digest.test(item.metadataSha256 || "")))
      return "Extension ou thème sans version ni empreinte";
    return;
  }
  if (source.image) {
    if (evidence.scope !== "image" || !evidence.packages || evidence.inventory?.length !== evidence.packages ||
        !report.checks.some(c => c.tool === "Trivy" && c.status !== "blocked")) return "Inventaire des paquets de l’image absent";
    return;
  }
  const { inventory, packages, files, filesRead, staticSite, reproducedLock, lockVersions } = evidence;
  if (source.dependencyBuild && (!evidence.vercelBuild && !reproducedLock || evidence.deploymentId !== source.deploymentId))
    return "Inventaire de publication manquant";
  if (reproducedLock && (reproducedLock.digest !== source.dependencyBuild?.audit?.lockDigest ||
      !digest.test(reproducedLock.digest) || reproducedLock.entries < (packages || 0))) return "Verrou non confirmé";
  if (evidence.scope === "sources") {
    if (!files || filesRead?.length !== files || new Set(filesRead).size !== files || report.coverage === "partial" && !staticSite)
      return "Lecture des sources incomplète";
    if (staticSite) {
      const verified = staticSite.verifiedFiles;
      if (staticSite.resourceWarnings.length || verified?.length !== files ||
          filesRead.some(path => !verified.some(f => f.path === path && digest.test(f.sha256))))
        return "Fichier ou ressource publiée à vérifier";
    }
  } else if (evidence.scope !== "dependencies" || !packages) return "Dépendances non recensées";
  const published = evidence.vercelBuild || reproducedLock || evidence.railwayNpm;
  const items = published || evidence.scope === "sources" ? inventory : lockVersions;
  if (published && (!source.deploymentId || source.deploymentId !== evidence.deploymentId) ||
      !items || items.length !== packages || items.some(item => !item.name || !item.version))
    return "Liste des paquets et versions incomplète";
}

// Start with the provider's services so a missing update target counts as a gap.
export function projectCollection(detail: ProjectObservationDetail, updates: UpdateState | null | undefined, now = Date.now()) {
  const services = new Map(productionVersions(detail, now).map(service => [service.id, service.name]));
  const targets = new Map<string, UpdateTarget>();
  let held = 0;
  for (const target of updates?.targets || []) {
    if (productionTargetHeld(detail, target.provider, target.remoteId)) { held++; continue; }
    const id = target.provider === "o2switch" ? "o2switch:" + target.remoteId : target.id;
    targets.set(id, target);
    services.set(id, target.name);
  }
  const reports = new Map(updates?.automaticControls?.map(report => [report.targetId, report]));
  const gaps: string[] = [];
  for (const [id, name] of services) {
    const target = targets.get(id);
    const reason = target ? reasonForGap(detail, target, reports.get(target.id), now) : "Service sans contrôle associé";
    if (reason) gaps.push(name + " · " + reason);
  }
  const collected = services.size - gaps.length;
  for (const provider of detail.unavailableProviders || []) gaps.push(provider + " · Hébergeur indisponible");
  return { collected, total: services.size, held, gaps, complete: services.size > 0 && !gaps.length };
}
