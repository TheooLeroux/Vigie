import { automaticControlFresh, controlInterval, controlMatches, controlSource, deploymentSecurityPending } from "./automatic-control-state";
import { productionTargetHeld, publicHosting, railwayProductionServices } from "./production-observation";
import { imageObservationPending } from "./updates/image-observation";
import { projectHealth, type ProjectHealth } from "./project-health";
import type { ProjectObservationDetail } from "./types";
import type { SecurityFinding, UpdateState, UpdateTarget } from "./updates/types";
import { descriptiveTitle } from "./advisory-title";
import { groupVulnerabilityReferences, severityOrder } from "./vulnerability-references";
import { activeRailpackImageReport, railpackImageIdentity } from "./updates/railpack-image-report";
import { astroScopeLimitation, installedWorkspaceVersions, packageVersionKey, sharedWorkspaceCoverage, sharedWorkspaceFinding, unversionedGoogleFonts, verifiedApexNodeBranch } from "./vercel-security-scope";

export type CoverageStatus = "covered" | "partial" | "missing" | "pending" | "stale" | "error" | "unsupported";
export const coverageLabels: Record<CoverageStatus, string> = {
  covered: "Périmètre couvert", partial: "Couverture partielle", missing: "Sources manquantes",
  pending: "Analyse attendue", stale: "À actualiser", error: "Contrôle en erreur", unsupported: "Analyse à compléter",
};
export type ServiceCoverage = {
  id: string; name: string; provider: string; status: CoverageStatus; scope: string;
  statusLabel?: string;
  reason: string; action: string; limitations: string[]; checkedAt?: string; packages?: number;
  repository?: string | null; commit?: string | null;
  railpackImageCheckedAt?: string;
  minimalStaticImage?: boolean;
  evidence?: import("./automatic-control-state").SecurityCoverageDetails;
  waitingForPublication?: boolean;
};
export type ProjectVulnerability = {
  key: string; id: string; aliases: string[]; targetId: string; service: string;
  package: string; version: string; severity: SecurityFinding["severity"]; usage: NonNullable<SecurityFinding["usage"]>;
  kind: NonNullable<SecurityFinding["kind"]>; checkedAt: string; explanation?: string;
  title?: string; fixedVersions?: string[]; url?: string;
  railpackImage?: boolean;
  minimalStaticImage?: boolean;
  scanners?: { tool: ProjectHealth["securityEvidence"][number]["tool"]; checkedAt: string }[];
};
const securityTools = new Set(["OSV", "WPScan", "WPVulnerability", "Trivy", "npm audit"]);

// Merge overlapping alias sets, including bridges (CVE -> GHSA -> another CVE).
// Each affected component/version is counted once per service, regardless of paths or scanners.
export function normalizedVulnerabilities(evidence: ProjectHealth["securityEvidence"]): ProjectVulnerability[] {
  const components = new Map<string, { evidence: typeof evidence; ids: Set<string> }[]>();
  for (const entry of evidence) {
    if (!securityTools.has(entry.tool)) continue;
    const { finding } = entry;
    const component = JSON.stringify([entry.targetId, finding.package, finding.version]);
    const groups = components.get(component) || [];
    components.set(component, groups);
    const ids = new Set([finding.id, ...finding.aliases].map(id => id.toUpperCase()));
    const matching = groups.filter(group => [...ids].some(id => group.ids.has(id)));
    const group = { ids, evidence: [entry] };
    for (const previous of matching) {
      previous.ids.forEach(id => ids.add(id));
      group.evidence.push(...previous.evidence);
      groups.splice(groups.indexOf(previous), 1);
    }
    groups.push(group);
  }
  return [...components.values()].flat().map(group => {
    const confirmed = group.evidence.filter(entry => (!entry.finding.kind || entry.finding.kind === "vulnerability") && !/^EOL-|^WPV-SUPPLY-/.test(entry.finding.id));
    const entries = confirmed.length ? confirmed : group.evidence;
    const entry = [...entries].sort((a, b) => severityOrder.indexOf(a.finding.severity) - severityOrder.indexOf(b.finding.severity))[0];
    const ids = [...group.ids].sort((a, b) => Number(!a.startsWith("CVE-")) - Number(!b.startsWith("CVE-")) || a.localeCompare(b));
    const { finding } = entry;
    const fixedVersions = [...new Set(entries.flatMap(item => item.finding.fixedVersions || []))];
    const scanners = [...new Map([...entries].sort((a, b) => a.checkedAt.localeCompare(b.checkedAt)).map(item => [item.tool, { tool: item.tool, checkedAt: item.checkedAt }])).values()];
    return {
      key: JSON.stringify([entry.targetId, finding.package, finding.version, ids[0]]), id: ids[0], aliases: ids,
      targetId: entry.targetId, service: entry.name, package: finding.package, version: finding.version,
      severity: finding.severity, usage: entries.some(item => item.finding.usage === "runtime") ? "runtime" as const : finding.usage || "unknown",
      kind: confirmed.length ? "vulnerability" as const : finding.kind || "unconfirmed" as const,
      checkedAt: entries.map(item => item.checkedAt).sort().at(-1)!, explanation: finding.explanation,
      title: [finding, ...entries.map(item => item.finding)].map(item => descriptiveTitle(item.title, ids)).find(Boolean),
      fixedVersions: fixedVersions.length ? fixedVersions : undefined,
      url: finding.url || entries.find(item => item.finding.url)?.finding.url,
      scanners,
      ...(entries.some(item => item.railpackImage) ? { railpackImage: true } : {}),
      ...(entries.some(item => item.minimalStaticImage) ? { minimalStaticImage: true } : {}),
    };
  }).sort((a, b) => severityOrder.indexOf(a.severity) - severityOrder.indexOf(b.severity) || a.key.localeCompare(b.key));
}

function expectedTargets(detail: ProjectObservationDetail, state?: UpdateState | null) {
  const targets = (state?.targets || []).filter(target => !(target.provider === "o2switch" && detail.hosting?.some(item => item.id === target.remoteId && item.connectionId === target.connectionId && item.ignored)) && !(target.provider === "vercel" && detail.vercel?.some(item => item.id === target.remoteId && item.connectionId === target.connectionId && item.excluded)));
  const add = (target: UpdateTarget) => {
    if (!targets.some(item => item.provider === target.provider && item.connectionId === target.connectionId && item.remoteId === target.remoteId && item.environmentId === target.environmentId)) targets.push(target);
  };
  const base = { projectId: detail.project.id, branch: null, url: null, configured: false, unavailable: null };
  for (const item of detail.vercel || []) if (!item.excluded) add({ ...base, id: `vercel:${item.connectionId}:${item.id}`, name: item.name, provider: "vercel", connectionId: item.connectionId, remoteId: item.id, environmentId: null, repository: item.production?.repository || item.repository, root: (item.production?.rootDirectory || item.rootDirectory || "").replace(/^\/+|\/+$/g, ""), mode: item.repository ? "git" : "archive" });
  for (const item of detail.railway || []) for (const service of railwayProductionServices(item.services, item.productionEnvironmentId)) add({ ...base, id: `railway:${item.connectionId}:${service.id}:${service.environmentId}`, name: service.name, provider: "railway", connectionId: item.connectionId, remoteId: service.id, environmentId: service.environmentId, repository: service.repository, root: (service.rootDirectory || "").replace(/^\/+|\/+$/g, ""), mode: service.repository ? "git" : "archive" });
  for (const item of detail.hosting || []) if (!item.ignored) add({ ...base, id: `${item.kind === "wordpress" ? "wordpress" : "hosting"}:${item.id}`, name: item.domains[0] || detail.project.name, provider: "o2switch", connectionId: item.connectionId, remoteId: item.id, environmentId: null, repository: null, root: item.documentRoot, mode: item.kind === "wordpress" ? "wordpress" : "archive" });
  return targets.filter(target => !productionTargetHeld(detail, target.provider, target.remoteId));
}

function serviceCoverage(target: UpdateTarget, detail: ProjectObservationDetail, state?: UpdateState | null, installed?: Set<string>): ServiceCoverage {
  const control = state?.automaticControls?.find(item => item.targetId === target.id);
  const service = detail.railway?.flatMap(item => item.connectionId === target.connectionId ? item.services : []).find(item => item.id === target.remoteId && item.environmentId === target.environmentId);
  const image = control?.securityCoverage?.scope === "image" || !!service?.image && !target.repository;
  const railpack = railpackImageIdentity(target, detail.railway);
  const railpackReport = railpack && activeRailpackImageReport(target, detail, state);
  const imageCheckedAt = railpackReport?.check.checkedAt;
  const imageLimitation = railpackReport?.error || (imageCheckedAt && Date.now() - Date.parse(imageCheckedAt) >= controlInterval
    ? "Le rapport image correspond toujours au déploiement actif. Un nouveau scan est nécessaire pour prendre en compte les avis publiés depuis."
    : undefined);
  const scope = railpackReport ? (railpackReport.caddy === "minimal-static" ? "Dépendances verrouillées et image statique déployée" : "Dépendances verrouillées et paquets de l’image Railpack") : control?.securityCoverage?.scope === "sources" ? "Sources récupérées, dépendances et bibliothèques identifiables" : target.mode === "wordpress" ? "Cœur, extensions et thèmes WordPress identifiables" : image ? "Paquets de l’image déployée" : "Dépendances verrouillées du commit déployé";
  const npmAudit = control?.securityCoverage?.npmAudit;
  const evidence = (npmAudit || control?.securityCoverage?.vercelBuild || control?.securityCoverage?.reproducedLock) && (!controlMatches(control, target, detail) || !automaticControlFresh(control)) ? undefined : control?.securityCoverage;
  const base = { id: target.id, name: target.name, provider: target.provider,
    scope: evidence?.craSite ? "Composants servis par Create React App et dépendances du verrou" :
      evidence?.viteSite ? "Build Vite, composants des fichiers servis et dépendances analysées" :
      evidence?.nextSite ? "Versions observées sur le déploiement Next.js et dépendances analysées" :
      evidence?.astroSite ? "Verrou du commit et générateurs identifiés dans le HTML et le CSS servis" :
      evidence?.vercelBuild ? "Paquets installés pendant le build Vercel" : evidence?.npmAudit ? "Dépendances npm du déploiement publié" : scope, limitations: [] as string[],
    repository: target.repository, commit: controlSource(target, detail)?.commit, evidence,
    railpackImageCheckedAt: imageCheckedAt, minimalStaticImage: railpackReport?.caddy === "minimal-static" };
  const outcome = (status: CoverageStatus, reason: string, action: string, extra: Partial<ServiceCoverage> = {}): ServiceCoverage => ({ ...base, status, reason, action, ...extra });
  if (deploymentSecurityPending(target, detail)) return outcome("pending", "En attente de la publication.", "Le contrôle reprendra automatiquement.", { waitingForPublication: true, evidence: undefined });
  if (!state) return outcome("error", "Les rapports de sécurité sont indisponibles.", "Recharger les contrôles du projet.");
  const lastCheckedAt = control?.securityCoverage?.nextSite || control?.securityCoverage?.viteSite || control?.securityCoverage?.craSite
    ? control.checkedAt : control?.securityCoverage?.npmAudit?.checkedAt ?? control?.checkedAt;
  const last = lastCheckedAt ? { checkedAt: lastCheckedAt } : {};
  const sourceFresh = control && controlMatches(control, target, detail) && automaticControlFresh(control) && control.checks.some(check => check.tool === "OSV" && check.status !== "blocked");
  if (railpackReport && !sourceFresh) return outcome("partial", "Le scan de l’image est lié au déploiement actif. Le contrôle des dépendances doit être actualisé.", "Actualiser le contrôle des dépendances.", { ...last, limitations: imageLimitation ? [imageLimitation] : [] });
  if (imageObservationPending(target, detail, state)) return outcome("stale", "L’image a changé après le dernier relevé hébergeur. L’ancien compteur reste historique.", "Actualiser les relevés pour confirmer le compteur de la nouvelle image.", last);
  if (control?.error) return outcome("error", control.error, /GitHub|dépôt|accès/.test(control.error) ? "Vérifier l’accès en lecture au dépôt et au commit déployé." : "Actualiser les relevés ; le contrôle sera réessayé automatiquement.", last);
  if (control?.coverage === "partial" && !control.securityCoverage?.staticSite && !control.checks.some(check => securityTools.has(check.tool))) return outcome(target.repository || image || target.mode === "wordpress" || control.securityCoverage?.scope === "sources" ? "unsupported" : "missing", control.warnings[0] || "Aucun analyseur disponible pour ce service.", control.securityCoverage?.scope === "sources" ? "Compléter les versions ou les fichiers signalés ; les sources disponibles ont été récupérées." : image ? "Rendre l’image exacte accessible au scanner." : target.repository ? "Fournir un verrou résolu et un analyseur adapté à la technologie." : "Relier les sources ou fournir un inventaire lié au déploiement.", { ...last, limitations: control.warnings });
  if (!control) {
    const observation = state.currentSecurity?.find(item => item.targetId === target.id);
    if (observation?.error) return outcome("error", observation.error, "Actualiser l’inventaire WordPress et attendre le prochain contrôle.");
    if (!target.repository && target.mode !== "wordpress" && !image && target.provider !== "vercel") return outcome("missing", "Les sources déployées ne sont pas identifiées.", "Relier le dépôt source ou un inventaire vérifiable au déploiement.");
    return outcome("pending", "Aucun rapport automatique enregistré pour ce service.", "Attendre le prochain contrôle ou actualiser les relevés.");
  }
  if (!controlMatches(control, target, detail) || !automaticControlFresh(control)) return outcome("stale", "Le rapport a expiré, le déploiement a changé ou le relevé hébergeur doit être renouvelé.", "Actualiser les relevés et analyser le déploiement actuel.", last);
  if (evidence?.railwayNpm && sourceFresh) {
    const caddy = evidence.railwayCaddy;
    const publication = controlSource(target, detail)?.railwayPublication;
    if (caddy && publication && publication.deploymentId === evidence.deploymentId && publication.imageDigest === caddy.imageDigest &&
      evidence.railwayNpm === "build" && !control.coverage && !evidence.limitations.length) {
      return outcome("covered", `Caddy ${caddy.version} (commit ${caddy.commit.slice(0, 12)}) identifié dans /caddy. Les ${caddy.modules} composants Go du binaire et les paquets npm installés au build ont été contrôlés avec OSV.`, "", {
        ...last, scope: "Dépendances npm du build et modules Go de l’image statique déployée", packages: evidence.packages,
      });
    }
    const reports = {
      runtime: { reason: "Les versions relevées dans le conteneur actif ont été analysées.", scope: "Paquets npm observés dans le conteneur Railway actif" },
      build: { reason: "L’inventaire du build qui a produit le déploiement actif a été analysé.", scope: "Paquets npm installés lors du build Railway" },
      "release-lock": { reason: "Le verrou de la publication Vigie a été analysé.", scope: "Dépendances verrouillées de la publication Vigie" },
    };
    const { reason, scope } = reports[evidence.railwayNpm];
    return outcome("partial", reason, "", {
      ...last, scope,
      limitations: evidence.limitations, packages: evidence.packages,
    });
  }
  const managedNodeBranch = verifiedApexNodeBranch(target, detail, control);
  if (managedNodeBranch) return outcome("covered", "Les sources et le verrou des deux fonctions ont été vérifiés. Aucune dépendance npm n’a été identifiée.", "", {
    ...last, statusLabel: `Sources vérifiées · Node ${managedNodeBranch} géré par Vercel`,
    scope: "Sources des fonctions /api/book et /api/contact", packages: 0,
    limitations: [...(evidence?.limitations ?? []), "La branche Node est lue dans le réglage du déploiement. La version d’exécution exacte et le contenu du livrable restent à confirmer."],
  });
  if (evidence?.npmAudit && !evidence.nextSite && !evidence.viteSite && !evidence.craSite) return outcome("partial", "Audit npm effectué à la publication.", "", {
    ...last, limitations: evidence.limitations,
  });
  if (evidence?.reproducedLock) return outcome("partial", "Verrou reproduit et vérifié par empreinte. Installations du build initial non confirmées.", "", {
    ...last, scope: "Verrou npm du déploiement actif", limitations: evidence.limitations, packages: evidence.packages,
  });
  if (evidence?.staticSite) {
    const checkedFiles = !!evidence.files && evidence.filesRead?.length === evidence.files;
    const checkedPackages = evidence.packages === 0 || control.checks.some(check => check.tool === "OSV" && check.status !== "blocked");
    const covered = checkedFiles && checkedPackages && evidence.staticSite.resourceWarnings.length === 0;
    return outcome(covered ? "covered" : "partial", evidence.staticSite.packageStatus, "", {
      ...last, scope: "Fichiers servis et bibliothèques versionnées identifiées", limitations: evidence.limitations, packages: evidence.packages,
    });
  }
  if (!control.checks.some(check => securityTools.has(check.tool))) return outcome("pending", "Le contrôle n’a pas fourni de rapport de vulnérabilités exploitable.", "Relancer le contrôle automatique.", last);
  const astro = evidence?.astroSite;
  const checkedAstro = astro && !control.coverage && astro.pages > 0 && astro.scripts === 0 &&
    astro.components.some(component => component.name === "astro") &&
    astro.resources.every(resource => resource === unversionedGoogleFonts) &&
    evidence.limitations.every(limit => limit === astroScopeLimitation) &&
    control.checks.some(check => check.tool === "OSV" && check.status !== "blocked");
  if (checkedAstro) return outcome("covered", "Pages servies, générateurs identifiés et verrou analysés.", "", {
    ...last, limitations: [...evidence.limitations, ...astro.resources, "Les versions installées pendant le build restent à attester."], packages: evidence.packages,
  });
  const limitations = (evidence?.limitations ?? []).filter(limit => !installed || !sharedWorkspaceCoverage.some(prefix => limit.startsWith(prefix)));
  const imageScan = control.securityCoverage?.scope === "image" && control.checks.some(check => check.tool === "Trivy" && check.status !== "blocked");
  if (railpack && railpack.caddy !== "minimal-static" && !railpackReport && !imageScan) limitations.push("Le verrou applicatif est couvert. Le système et les bibliothèques de l’image Railpack attendent un scan lié à ce déploiement.");
  else if (target.mode === "git" && !railpackReport && !imageScan && (service?.builder === "DOCKERFILE" || service?.builder === "RAILPACK")) {
    limitations.push("Le contrôle des sources couvre les dépendances identifiées. Les paquets de l’image déployée restent à analyser.");
  }
  if (imageLimitation) limitations.push(imageLimitation);
  // Legacy reports have no structured coverage: retain concrete WordPress reservations.
  if (!control.securityCoverage && target.mode === "wordpress") limitations.push(...control.warnings);
  if (!control.securityCoverage && control.sourceQualification?.sharedLock) limitations.push("Le verrou est partagé avec d’autres services ; le périmètre exact reste à confirmer.");
  if (control.checks.some(check => check.findings.some(finding =>
    finding.kind === "unconfirmed" && (!installed || finding.explanation !== sharedWorkspaceFinding))))
    limitations.push("L’applicabilité de certains signalements au service reste à confirmer.");
  if (control.coverage === "partial" && !limitations.length) limitations.push(...control.warnings, "Une partie du service n’est pas analysée.");
  const checkedAt = [control.checkedAt, imageCheckedAt].filter(Boolean).sort()[0];
  if (installed && !limitations.length) return outcome("covered", "Toutes les versions relevées à l’installation ont été recoupées avec le scan OSV du verrou.", "", {
    checkedAt, scope: "Paquets réellement installés lors du build et versions observées en production", packages: installed.size,
    limitations: evidence?.nextSite?.limitations ?? [],
  });
  return outcome(limitations.length ? "partial" : "covered", limitations.length ? "Certains composants restent à vérifier." : "Le périmètre déclaré a été analysé pour l’état actuel.", limitations.length ? "Compléter les composants ou preuves indiqués ci-dessous." : "", { checkedAt, limitations: [...new Set(limitations)], packages: control.securityCoverage?.functionAudit?.versions ?? control.securityCoverage?.packages });
}

function vulnerabilityCounts(vulnerabilities: ProjectVulnerability[]) {
  const severityCounts = { critical: 0, high: 0, moderate: 0, low: 0, unknown: 0 };
  const unique = groupVulnerabilityReferences(vulnerabilities, item => item);
  for (const group of unique) {
    const severity = severityOrder.find(level => group.items.some(item => item.severity === level)) ?? "unknown";
    severityCounts[severity]++;
  }
  return { count: unique.length, severityCounts };
}

// Keep the last recorded result separate from current coverage.
export function lastRecordedSecurity(projectId: string, targets: Pick<UpdateTarget, "id" | "name">[], state?: UpdateState | null) {
  const evidence: ProjectHealth["securityEvidence"] = [], dates: string[] = [];
  let analyzedServices = 0, limited = false;
  for (const target of targets) {
    const control = state?.automaticControls?.find(item => item.targetId === target.id);
    if (!control?.checkedAt || !Number.isFinite(Date.parse(control.checkedAt))) continue;
    if (control.identity !== "unavailable") {
      try { if (JSON.parse(control.identity)[1] !== projectId) continue; } catch { continue; }
    }
    const checks = control.checks.filter(check => securityTools.has(check.tool) && Number.isFinite(Date.parse(check.checkedAt)) && (check.status !== "blocked" || check.findings.length > 0));
    if (!checks.length) continue;
    analyzedServices++; dates.push(...checks.map(check => check.checkedAt));
    limited ||= control.coverage === "partial" || !!control.securityCoverage?.limitations.length;
    for (const check of checks) for (const finding of check.findings) evidence.push({ targetId: target.id, name: target.name, tool: check.tool, checkedAt: check.checkedAt, finding });
  }
  if (!analyzedServices) return undefined;
  const entries = normalizedVulnerabilities(evidence), vulnerabilities = entries.filter(item => item.kind === "vulnerability");
  const signals = entries.filter(item => item.kind !== "vulnerability" && !item.id.startsWith("EOL-"));
  dates.sort((a, b) => Date.parse(a) - Date.parse(b));
  return { ...vulnerabilityCounts(vulnerabilities), signalCount: signals.length, checkedAt: dates[0], latestCheckedAt: dates.at(-1)!, analyzedServices, totalServices: targets.length, partial: limited || analyzedServices < targets.length, vulnerabilities, signals };
}

export function projectSecurity(detail: ProjectObservationDetail, state?: UpdateState | null, health = projectHealth(detail, state)) {
  const targets = expectedTargets(detail, state);
  const controls = new Map(state?.automaticControls?.map(control => [control.targetId, control]));
  const installed = new Map(targets.map(target => [target.id, installedWorkspaceVersions(target, detail, controls.get(target.id))]));
  const entries = normalizedVulnerabilities(health.securityEvidence.flatMap(entry => {
    const versions = installed.get(entry.targetId);
    if (!versions || entry.tool !== "OSV" || entry.finding.kind !== "unconfirmed" || entry.finding.explanation !== sharedWorkspaceFinding) return [entry];
    if (!versions.has(packageVersionKey({ name: entry.finding.package, version: entry.finding.version }))) return [];
    return [{ ...entry, finding: { ...entry.finding, kind: "vulnerability" as const, explanation: "Version confirmée dans les paquets installés pendant le build du déploiement." } }];
  }));
  const vulnerabilities = entries.filter(item => item.kind === "vulnerability");
  const signals = entries.filter(item => item.kind !== "vulnerability" && !item.id.startsWith("EOL-"));
  const alerts = [...health.securityOtherAlerts, ...entries.filter(item => item.id.startsWith("EOL-")).map(item => `${item.service} · ${item.package} : système en fin de support.`)];
  const services = targets.map(target => serviceCoverage(target, detail, state, installed.get(target.id)));
  const coveredServices = services.filter(item => item.status === "covered").length;
  const analyzedServices = services.filter(item => item.status === "covered" || item.status === "partial").length;
  const known = !detail.unavailableProviders?.length && services.length > 0 && coveredServices === services.length;
  const partial = !known && analyzedServices > 0;
  const status: CoverageStatus = known ? "covered" : partial ? "partial" : detail.unavailableProviders?.length || services.some(item => item.status === "error") ? "error" : services.some(item => item.status === "stale") ? "stale" : services.some(item => item.status === "missing") || !services.length ? "missing" : services.some(item => item.status === "unsupported") ? "unsupported" : "pending";
  const checkedAt = known ? services.map(item => item.checkedAt!).sort()[0] : undefined;
  const buildAudits = services.flatMap(service => {
    const audit = service.evidence?.npmAudit ?? service.evidence?.vercelBuild?.publicationAudit ?? service.evidence?.reproducedLock?.publicationAudit;
    return audit ? [{ name: service.name, audit }] : [];
  });
  const auditOnly = buildAudits.length > 0 && buildAudits.length === analyzedServices &&
    !services.some(service => service.evidence?.vercelBuild || service.evidence?.reproducedLock || service.evidence?.nextSite || service.evidence?.viteSite || service.evidence?.craSite);
  const lastKnown = !known && !partial ? lastRecordedSecurity(detail.project.id, targets, state) : undefined;
  const scopedLabel = known && services.length === 1 ? services[0].statusLabel : undefined;
  const label = scopedLabel ?? (!services.length && publicHosting(detail.routing)?.provider === "Shopify" ? "Sécurité Shopify non couverte" :
    known && services.every(service => service.evidence?.staticSite) ? "Fichiers servis vérifiés" : coverageLabels[status]);
  return { ...vulnerabilityCounts(vulnerabilities), vulnerabilities, signals, alerts, buildAudits, auditOnly, services, known, partial, status, label, coveredServices, analyzedServices, totalServices: services.length, checkedAt, lastKnown };
}
