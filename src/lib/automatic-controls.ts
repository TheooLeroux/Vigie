import { publishedNpmVersions } from "./vercel-npm-audit";
import { observeInstalledBuild } from "./updates/vercel-build-observation";
import { observeReproducedLock } from "./updates/reproduced-lock";
import { vercelUpdateRequest } from "./updates/providers";
import { auditCabinesFunction } from "./updates/function-audit";
import { cabinesProject } from "./updates/fastify-function-inventory";
import { productionFunctionPackages } from "./updates/vercel-function-packages";
import { createHash } from "node:crypto";
import { get, list, log, requireProject } from "./db";
import { recordWatchFailure } from "./watch-incident";
import { observedProjectDetail } from "./project-observations";
import { projectHostingInstallationsByProject } from "./hosting-discovery";
import { vercelState } from "./vercel";
import { railwayTrackingState } from "./railway";
import { readProjectRoutings } from "./production-routing";
import { productionTargetHeld } from "./production-observation";
import type { Project, ProjectObservationDetail } from "./types";
import { ApiError } from "./http";
import { prepareUpdateTargets, updateTargets } from "./updates/targets";
import { readConfiguredUpdateTargets } from "./updates/storage";
import { currentWordPressSecurity } from "./updates/wordpress-current-security";
import { scanCurrentDependencies } from "./updates/source-monitor";
import { automaticControlDue, controlRenewalInterval, controlSource, deploymentSecurityPending, unavailableControlReason } from "./automatic-control-state";
import type { UpdateTarget } from "./updates/types";
import { mapConcurrent } from "./updates/planning";
import { readAutomaticControl, readAutomaticControls, readAutomaticControlSchedules, writeAutomaticControl, claimAutomaticControl } from "./automatic-control-storage";
import { CoverageLimit, matchingQualification, SourceQualificationError, type SourceQualification } from "./updates/capabilities";
import type { AutomaticControl } from "./automatic-control-state";
import { scanDeployedImage } from "./updates/image-monitor";
import { readVercelSources, scanVercelSources } from "./updates/vercel-source-monitor";
import { staticSiteHosts, scanPublishedStaticSite } from "./updates/vercel-published-static";
import { astroSiteHosts, scanAstroSite } from "./updates/vercel-astro";
import { scanVercelNext } from "./updates/vercel-next";
import { scanVercelVite } from "./updates/vercel-vite";
import { scanVercelCra } from "./updates/vercel-cra";
import { scanSourceSnapshot } from "./updates/source-snapshot";
import { scanHostingSources } from "./updates/hosting-source-monitor";
import { scanRailwaySources } from "./updates/railway-source-monitor";
import { scanRailwayPublication } from "./updates/railway-publication-security";
import { GitHubAccessError } from "./updates/github";
import { railpackImageIdentity } from "./updates/railpack-image-report";
import { minimalStaticWitnessId } from "./updates/minimal-static-migration";
import { railpackScanDue, readRailpackScans, refreshRailpackImage } from "./updates/railpack-image-control";
export { readAutomaticControl, writeAutomaticControl, claimAutomaticControl } from "./automatic-control-storage";

async function activeProjects(projectId?: string, projectIds?: readonly string[]) {
  if (!projectId) {
    if (projectIds) return (await mapConcurrent([...new Set(projectIds)], 4, id => get<Project>("projects", id, "live")))
      .filter((project): project is Project => project?.lifecycle === "active");
    return (await list<Project>("projects", "live")).filter(project => project.lifecycle === "active");
  }
  const project = await get<Project>("projects", projectId, "live");
  return project?.lifecycle === "active" ? [project] : [];
}

async function readControlProjects(projects: Project[], provider?: UpdateTarget["provider"]) {
  const ids = projects.map(project => project.id);
  const query = { includeDisplayLabels: false, projectIds: ids };
  const [hosting, vercel, railway, configured, routing] = await Promise.all([
    !provider || provider === "o2switch" ? projectHostingInstallationsByProject(new Set(ids), projects, false) : null,
    !provider || provider === "vercel" ? vercelState(query) : null,
    !provider || provider === "railway" ? railwayTrackingState(query) : null,
    readConfiguredUpdateTargets(ids),
    readProjectRoutings(projects),
  ]);
  return mapConcurrent(projects, 4, async project => {
    const detail: ProjectObservationDetail = {
      project,
      routing: routing.get(project.id),
      hosting: hosting?.get(project.id) ?? [],
      vercel: vercel?.projects.filter(item => item.projectId === project.id),
      railway: railway?.projects.filter(item => item.projectId === project.id),
    };
    try {
      return { detail, targets: await prepareUpdateTargets(detail, configured.get(project.id)!) };
    } catch { return null; }
  });
}

async function readCurrentControlProject(project: Project, provider: UpdateTarget["provider"]) {
  const [prepared] = await readControlProjects([project], provider);
  if (!prepared) return null;
  const reports = await readAutomaticControls(prepared.targets.ids);
  return { detail: prepared.detail, targets: prepared.targets.qualify(reports), reports };
}

function observationBlocked(target: UpdateTarget, detail: ProjectObservationDetail, now: number) {
  if (target.mode === "wordpress") return detail.hosting?.some(site => site.id === target.remoteId && site.connectionId === target.connectionId && site.inventory?.error);
  if (deploymentSecurityPending(target, detail, now)) return true;
  if (target.provider === "vercel") return detail.vercel?.some(item => item.connectionId === target.connectionId && item.connectionError);
  if (target.provider === "railway") return detail.railway?.some(item => item.connectionId === target.connectionId && item.connectionError);
  return false;
}

function imageToCheck(target: UpdateTarget, detail: ProjectObservationDetail) {
  const image = railpackImageIdentity(target, detail.railway);
  return image && (image.caddy !== "minimal-static" || minimalStaticWitnessId(target)) ? image : null;
}

async function planAutomaticControls(projects: Project[], provider?: UpdateTarget["provider"], force?: boolean, revision?: string, forceKnown = true) {
  if (!projects.length) return [];
  const batch = await readControlProjects(projects, provider);
  const checks = await readControlSchedules(batch);
  const now = Date.now();
  return batch.map(project => project && {
    detail: project.detail,
    targets: project.targets.targets.filter(target => checks(project.detail, target, now, force, revision, now, forceKnown)),
  });
}

async function readControlSchedules(batch: Awaited<ReturnType<typeof readControlProjects>>) {
  const [schedules, scans] = await Promise.all([
    readAutomaticControlSchedules(batch.flatMap(project => project?.targets.ids ?? [])),
    readRailpackScans(batch.flatMap(project =>
      project?.targets.targets.filter(target => imageToCheck(target, project.detail)).map(target => target.id) ?? [])),
  ]);
  return (detail: ProjectObservationDetail, target: UpdateTarget, now: number, force?: boolean, revision?: string, sourceAt = now, forceKnown = true) => {
    if (productionTargetHeld(detail, target.provider, target.remoteId)) return false;
    const identity = controlSource(target, detail, sourceAt)?.identity || "unavailable";
    const previous = schedules.get(target.id) ?? null;
    if (identity === "unavailable" && observationBlocked(target, detail, sourceAt)) return false;
    if (automaticControlDue(previous, identity, now, force && (forceKnown || !previous?.error), revision)) return true;
    const image = imageToCheck(target, detail);
    return !!image && railpackScanDue(image, scans.get(target.id), now, force, revision);
  };
}

export async function scheduledControlDeadlines() {
  const batch = await readControlProjects(await activeProjects());
  const due = await readControlSchedules(batch);
  if (batch.some(project => !project)) return null;
  const now = Date.now();
  return batch.flatMap(project => project!.targets.targets.map(target => {
    // Search the monotonic deadline using the same rules as the worker.
    let earliest = now, latest = now + 6 * 60 * 60_000;
    while (earliest < latest) {
      const middle = Math.floor((earliest + latest) / 2);
      if (due(project!.detail, target, middle, false, undefined, now)) latest = middle;
      else earliest = middle + 1;
    }
    return { provider: target.provider, projectId: target.projectId, dueAt: earliest };
  }));
}

export async function automaticControlsNeeded(provider: UpdateTarget["provider"], force = false, projectId?: string, forceRevision?: string, projectIds?: readonly string[]) {
  const plan = await planAutomaticControls(await activeProjects(projectId, projectIds), provider, force, forceRevision, !projectIds || !!projectId);
  // A failed preparation should reach the worker instead of being treated as up to date.
  return plan.some(project => !project || project.targets.length > 0);
}

export async function publishedStaticQualification(target: UpdateTarget, commit: string, framework: NonNullable<SourceQualification["staticFramework"]>,
  previous: SourceQualification | undefined, read: () => Promise<SourceQualification | undefined>) {
  const match = (raw: unknown) => {
    const q = matchingQualification(raw, target.repository ?? null, target.root, commit);
    if (q?.family === "node" && q.staticFramework === framework && !q.sharedLock && q.scripts.includes("build") &&
        q.manifests.includes("package.json") && (q.lock === "package-lock.json" || q.lock === "npm-shrinkwrap.json")) return q;
  };
  return match(previous) ?? match(await read());
}

async function scanVercelBuildAudit(target: UpdateTarget, source: NonNullable<ReturnType<typeof controlSource>>, readers: typeof sourceReaders): Promise<ControlObservation | null> {
  const build = source.dependencyBuild;
  if (!build || !source.deploymentId) return null;
  const { requestId, baselineId, audit } = build;
  const { publishedDependencyReceipt } = await import("./updates/preview-service");
  const receipt = await publishedDependencyReceipt(target, requestId);
  if (receipt?.environment !== "production" || receipt.requestId !== requestId || receipt.state === "failed" ||
      receipt.deploymentId !== source.deploymentId || receipt.productionId !== baselineId ||
      receipt.commit !== source.commit || (audit && receipt.lockDigest && receipt.lockDigest !== audit.lockDigest)) return null;
  // The audit describes the installed lock. The static framework and build script
  // describe the immutable repository revision and are needed by the next update.
  const commit = source.commit;
  const qualification = receipt.staticFramework && commit
    ? await publishedStaticQualification(target, commit, receipt.staticFramework, (await readAutomaticControl(target.id))?.sourceQualification,
        async () => (await readers.dependencies(target, commit)).sourceQualification).catch(() => undefined)
    : undefined;
  if (receipt.state === "ready" && receipt.lockDigest && commit) {
    const expected = { deploymentId: source.deploymentId, projectId: target.remoteId, commit };
    const installed = await vercelUpdateRequest(target, "/v3/deployments/" + source.deploymentId + "/events?direction=forward&limit=1000&builds=1")
      .then(events => observeInstalledBuild(events, expected, receipt.lockDigest!, target.root))
      .catch(() => undefined);
    if (installed?.securityCoverage?.vercelBuild) {
      // Keep the dated publication audit separate from the current inventory scan.
      if (audit) installed.securityCoverage.vercelBuild.publicationAudit = audit;
      return { ...installed, ...(qualification && { sourceQualification: qualification }) };
    }
    if (audit && receipt.manager === "npm" && audit.lockDigest === receipt.lockDigest) {
      const verified = await observeReproducedLock(expected, receipt.lockDigest, target.root);
      if (verified) return { ...verified, securityCoverage: { ...verified.securityCoverage,
        reproducedLock: { ...verified.securityCoverage.reproducedLock, publicationAudit: audit } } };
    }
  }
  if (!audit) return null;
  return {
    ...(qualification && { sourceQualification: qualification }),
    checks: [{
      tool: "npm audit", phase: "after", status: audit.counts.total ? "warning" : "passed",
      checkedAt: audit.checkedAt, scope: "Dépendances npm du déploiement actif", findings: [],
      message: audit.counts.total ? `${audit.counts.total} signalement(s) npm à la publication.` : "Aucune alerte npm à la publication.",
    }],
    updates: [], warnings: [],
    securityCoverage: {
      scope: "dependencies", source: "vercel", deploymentId: source.deploymentId, npmAudit: audit,
      ...(receipt.state === "ready" && receipt.lockDigest === audit.lockDigest && receipt.changes?.length && {
        inventory: publishedNpmVersions(receipt.changes),
      }),
      limitations: ["Résultat au moment de la publication. Les avis publiés depuis nécessitent un nouvel audit des dépendances."],
    },
  };
}

type ControlObservation = Pick<AutomaticControl, "checks" | "updates" | "warnings" | "sourceQualification" | "securityCoverage" | "coverage" | "sourceDigest">;

const sourceReaders = { dependencies: scanCurrentDependencies, railway: scanRailwaySources };

export async function scanAutomaticTarget(target: UpdateTarget, source: NonNullable<ReturnType<typeof controlSource>>, readers = sourceReaders, readFunctions = productionFunctionPackages): Promise<ControlObservation> {
  const baseline = scanSite(target, source, readers);
  if (!source.deploymentId || target.provider !== "vercel" || !source.prebuilt && target.remoteId !== cabinesProject) return baseline;
  const [site, functions] = await Promise.allSettled([baseline, readFunctions(target, source.deploymentId, !!source.prebuilt)]);
  if (site.status === "rejected" && (functions.status === "rejected" || !functions.value.length)) throw site.reason;
  const report: ControlObservation = site.status === "fulfilled" ? site.value : {
    coverage: "partial", checks: [], updates: [], warnings: ["Les sources du déploiement restent à vérifier."],
  };
  const coverage = report.securityCoverage ?? { scope: "dependencies" as const, limitations: [] };
  if (functions.status === "fulfilled" && !functions.value.length) return report;
  if (target.remoteId === cabinesProject && functions.status === "fulfilled")
    return auditCabinesFunction(report, functions.value, source.deploymentId, target.root);
  const limitation = functions.status === "fulfilled"
    ? "Les manifestes livrés identifient les paquets par fonction. Les modules fusionnés dans le JavaScript restent à qualifier."
    : "La lecture des manifestes des fonctions préconstruites reste à confirmer.";
  return { ...report, ...(functions.status === "rejected" && { coverage: "partial" as const }), warnings: [...report.warnings, limitation],
    securityCoverage: { ...coverage, deploymentId: source.deploymentId, limitations: [...coverage.limitations, limitation],
      ...(functions.status === "fulfilled" && { functionPackages: functions.value }) } };
}

async function scanSite(target: UpdateTarget, source: NonNullable<ReturnType<typeof controlSource>>, readers: typeof sourceReaders): Promise<ControlObservation> {
  const { nextHost, viteHost, craHost, deploymentId, commit } = source;
  let npmLock: string | undefined;
  const cra = !!(craHost && deploymentId && commit);
  const scan = cra ? { name: "Create React App", read: (baseline: ControlObservation) => scanVercelCra(target, deploymentId, commit, craHost, baseline, npmLock) }
    : nextHost && deploymentId && commit ? { name: "Next.js", read: (baseline: ControlObservation) => scanVercelNext(target, deploymentId, commit, nextHost, baseline) }
    : viteHost && deploymentId ? { name: "Vite", read: (baseline: ControlObservation) => scanVercelVite(target, deploymentId, commit, viteHost, baseline) }
    : undefined;
  if (!scan || target.provider !== "vercel") return scanTargetSources(target, source, readers);
  const baseline = await scanTargetSources(target, source, readers, cra ? lock => { npmLock = lock; } : undefined).catch((): ControlObservation => ({
    coverage: "partial", checks: [], updates: [], warnings: ["Verrou du déploiement indisponible."],
    securityCoverage: { scope: "dependencies", limitations: ["Verrou du déploiement indisponible."] },
  }));
  try { return await scan.read(baseline); }
  catch (error) {
    const warning = "Relevé de la publication " + scan.name + " incomplet. " + (error instanceof ApiError ? error.message : "Lecture indisponible.");
    if (!baseline.checks.length && !baseline.securityCoverage?.vercelBuild) throw new ApiError(warning);
    return { ...baseline, coverage: "partial", warnings: [...baseline.warnings, warning],
      securityCoverage: baseline.securityCoverage && { ...baseline.securityCoverage, limitations: [...baseline.securityCoverage.limitations, warning] } };
  }
}

async function scanTargetSources(target: UpdateTarget, source: NonNullable<ReturnType<typeof controlSource>>, readers: typeof sourceReaders, observeNpmLock?: (lock: string) => void): Promise<ControlObservation> {
  if (source.image) return scanDeployedImage(source.image);
  if (source.railwayPublication) return scanRailwayPublication(target, source.railwayPublication);
  if (source.hosting) return scanHostingSources(target);
  if (target.provider === "vercel" && source.deploymentId) {
    const host = staticSiteHosts.get(target.remoteId);
    if (host) return scanPublishedStaticSite(target, source.deploymentId, host);
    if (source.dependencyBuild) {
      // A repository lock can describe different dependencies from this build.
      const audit = await scanVercelBuildAudit(target, source, readers);
      if (audit?.securityCoverage?.vercelBuild || audit?.securityCoverage?.reproducedLock) return audit;
      if (audit && source.dependencyBuild.audit) {
        const evidence = source.dependencyBuild.audit;
        if (Date.now() - Date.parse(evidence.checkedAt) >= controlRenewalInterval) {
          try {
            const snapshot = await readVercelSources(target, source.deploymentId, undefined, true);
            const npmLock = snapshot.files.find(file => file.path === "npm-shrinkwrap.json") ?? snapshot.files.find(file => file.path === "package-lock.json");
            // Vercel may expose the input lock although installation changed it during the build.
            if (npmLock && createHash("sha256").update(npmLock.content).digest("hex") === evidence.lockDigest) {
              const result = await scanSourceSnapshot(snapshot.files, { source: "vercel", deploymentId: source.deploymentId, limitations: snapshot.limitations, root: target.root });
              if (result.checks.length) return { ...result, ...(audit.sourceQualification && { sourceQualification: audit.sourceQualification }) };
            }
          } catch { /* The dated publication audit remains available as historical evidence. */ }
        }
        return audit;
      }
    } else if (target.repository && source.commit) {
      const astroHost = astroSiteHosts.get(target.remoteId);
      if (astroHost) {
        const lock = await readers.dependencies(target, source.commit);
        try { return await scanAstroSite(target, source.deploymentId, source.commit, astroHost, lock); }
        catch (error) {
          const warning = "Relevé de la publication Astro incomplet. " + (error instanceof ApiError ? error.message : "Lecture indisponible.");
          return { ...lock, warnings: [...lock.warnings, warning], coverage: "partial",
            securityCoverage: lock.securityCoverage && { ...lock.securityCoverage, limitations: [...lock.securityCoverage.limitations, warning] } };
        }
      }
      try { return await readers.dependencies(target, source.commit, undefined, observeNpmLock); }
      catch { /* Try the independently retrievable deployed files. */ }
    }
    return scanVercelSources(target, source.deploymentId);
  }
  if (target.mode !== "wordpress") {
    try { return await readers.dependencies(target, source.commit); }
    catch (error) {
      if (error instanceof GitHubAccessError && target.provider === "railway" && source.deploymentId && source.commit) return readers.railway(target, source.deploymentId, source.commit);
      throw error;
    }
  }
  const observation = await currentWordPressSecurity(target, { fresh: true });
  if (observation.error || !observation.check) throw new ApiError(observation.error || "Inventaire ou contrôle de sécurité WordPress indisponible.");
  return { checks: [observation.check], updates: [], warnings: observation.warnings, securityCoverage: observation.securityCoverage };
}

const defaultControls = { projects: () => list<Project>("projects", "live"), detail: observedProjectDetail, targets: updateTargets, scan: scanAutomaticTarget, read: readAutomaticControl, write: writeAutomaticControl, claim: claimAutomaticControl, log, scanRailpack: refreshRailpackImage };

type ControlDependencies = Omit<typeof defaultControls, "scanRailpack"> & { scanRailpack?: typeof refreshRailpackImage };

export async function reconcileAutomaticControls(options: { force?: boolean; forceRevision?: string; provider?: UpdateTarget["provider"]; projectId?: string; projectIds?: readonly string[] } = {}, dependencies?: ControlDependencies) {
  const controls = dependencies ?? defaultControls;
  const result = { checked: 0, failed: 0, deferred: 0, limited: 0, known: 0 };
  const attemptRevision = options.forceRevision || (/^[a-f0-9]{40}$/i.test(process.env.GITHUB_SHA || "") ? process.env.GITHUB_SHA : undefined);
  const projects = dependencies
    ? (await dependencies.projects()).filter(project => project.lifecycle === "active" &&
      (!options.projectId || project.id === options.projectId) && (!options.projectIds || options.projectIds.includes(project.id)))
    : await activeProjects(options.projectId, options.projectIds);
  const plan = dependencies ? null : await planAutomaticControls(projects, options.provider, options.force, options.forceRevision, !options.projectIds || !!options.projectId);
  await mapConcurrent(projects, 3, async (project, index) => {
    try {
      const planned = plan?.[index];
      if (plan && !planned) { result.failed++; return; }
      const plannedDetail = planned?.detail ?? await controls.detail(project.id, "live");
      const targets = planned?.targets ?? (await controls.targets(project.id)).filter(target => !options.provider || target.provider === options.provider);
      for (let target of targets) {
        const release = await controls.claim(target.id);
        if (!release) { result.deferred++; continue; }
        try {
          let detail = plannedDetail;
          let previous: AutomaticControl | null;
          if (planned) {
            // Reports and deployments may have changed while this project waited for its turn.
            const currentProject = await get<Project>("projects", project.id, "live");
            if (currentProject?.lifecycle !== "active") continue;
            const current = await readCurrentControlProject(currentProject, target.provider);
            if (!current) { result.failed++; continue; }
            const currentTarget = current.targets.find(item => item.id === target.id);
            if (!currentTarget) continue;
            detail = current.detail;
            target = currentTarget;
            previous = current.reports.get(target.id) ?? null;
          } else previous = await controls.read(target.id);
          if (productionTargetHeld(detail, target.provider, target.remoteId)) continue;
          const railpack = controls.scanRailpack && imageToCheck(target, detail);
          if (railpack) {
            const image = await controls.scanRailpack!(target, railpack, options.force, options.force ? options.forceRevision : attemptRevision).catch(() => "failed" as const);
            if (image) result[image]++;
          }
          const source = controlSource(target, detail);
          const identity = source?.identity || "unavailable";
          if (!source && observationBlocked(target, detail, Date.now())) { result.deferred++; continue; }
          const force = options.force && (!previous?.error || !options.projectIds || !!options.projectId);
          if (!automaticControlDue(previous, identity, Date.now(), force, options.forceRevision)) continue;
          const attemptedAt = new Date().toISOString();
          let infrastructure = false;
          try {
            if (target.mode !== "wordpress" && !target.repository && !source?.image && !source?.deploymentId && !source?.hosting) throw new CoverageLimit(["database", "network", "image"].includes(target.capability?.family || "") ? "Image externe : une image publique accessible et une empreinte identique sur les déploiements actifs sont nécessaires au contrôle." : "Sources non disponibles ; relier un dépôt ou un inventaire vérifiable au déploiement.");
            if (!source) throw new ApiError(unavailableControlReason(target, detail));
            const observation = await controls.scan(target, source);
            // A deployment or inventory may change while the scanner is running.
            infrastructure = true;
            const freshProject = dependencies
              ? { detail: await controls.detail(project.id, "live"), targets: await controls.targets(project.id) }
              : await readCurrentControlProject(await requireProject(project.id, "live"), target.provider);
            infrastructure = false;
            if (!freshProject) throw new ApiError("Le relevé a changé pendant le contrôle. Une reprise automatique est prévue.");
            const { detail: fresh, targets: currentTargets } = freshProject;
            const current = currentTargets.find(item => item.id === target.id);
            if (current && (productionTargetHeld(fresh, current.provider, current.remoteId) || deploymentSecurityPending(current, fresh))) { result.deferred++; continue; }
            if (fresh.project.lifecycle !== "active" || !current || controlSource(current, fresh)?.identity !== identity) throw new ApiError("Le déploiement a changé pendant le contrôle. Une reprise automatique est prévue.");
            const sourcesRead = !!observation.securityCoverage?.vercelBuild || !!observation.sourceDigest && !!observation.securityCoverage?.files;
            if (previous?.error && observation.coverage === "partial" && !observation.checks.length && !sourcesRead && !observation.securityCoverage?.functionPackages?.length)
              throw new CoverageLimit(observation.warnings[0] || "Contrôle encore incomplet.");
            infrastructure = true;
            const nextSite = observation.securityCoverage?.nextSite;
            const viteSite = observation.securityCoverage?.viteSite;
            const craSite = observation.securityCoverage?.craSite;
            const checkedAt = (nextSite || viteSite || craSite ? undefined : observation.securityCoverage?.npmAudit?.checkedAt) ?? new Date().toISOString();
            await controls.write({ targetId: target.id, identity, attemptedAt, attemptRevision, checkedAt, ...observation });
            const staticSite = observation.securityCoverage?.staticSite;
            const astroSite = observation.securityCoverage?.astroSite;
            if (craSite && process.env.GITHUB_ACTIONS === "true")
              console.info(JSON.stringify({ project: target.remoteId, deployment: source.deploymentId, craSite,
                lockPackages: observation.securityCoverage?.packages }));
            if (viteSite && process.env.GITHUB_ACTIONS === "true")
              console.info(JSON.stringify({ project: target.remoteId, deployment: source.deploymentId, viteSite,
                lockPackages: observation.securityCoverage?.packages, lockSource: observation.securityCoverage?.source ?? "github" }));
            if (nextSite && process.env.GITHUB_ACTIONS === "true")
              console.info(JSON.stringify({ project: target.remoteId, deployment: source.deploymentId, nextSite, lock: {
                packages: observation.securityCoverage?.packages, versions: observation.securityCoverage?.lockVersions?.filter(item => ["next", "react", "react-dom", "typescript"].includes(item.name)), shared: observation.sourceQualification?.sharedLock,
              } }));
            if (astroSite && process.env.GITHUB_ACTIONS === "true")
              console.info(JSON.stringify({ project: target.remoteId, deployment: source.deploymentId, ...astroSite }));
            if (staticSite && process.env.GITHUB_ACTIONS === "true") {
              console.info(JSON.stringify({ project: target.remoteId, deployment: source.deploymentId,
                languages: staticSite.languages, files: observation.securityCoverage?.files, packages: observation.securityCoverage?.packages,
                advisories: observation.checks[0]?.findings.length ?? null, resourceWarnings: staticSite.resourceWarnings }));
            }
            if (observation.securityCoverage?.npmAudit) result.limited++;
            else if (!observation.checks.length && observation.coverage === "partial") {
              if (previous?.error) await controls.log("live", "hosting.control_recovered", `Sources de ${target.name} à nouveau lisibles. Analyse de sécurité limitée.`, project.id);
              result.limited++;
            } else {
              if (previous?.error) await controls.log("live", "hosting.control_recovered", `Contrôle rétabli sur ${target.name}.`, project.id);
              result.checked++;
            }
          } catch (error) {
            if (infrastructure) throw error;
            if (error instanceof CoverageLimit && !previous?.error) {
              await controls.write({ targetId: target.id, identity, attemptedAt, attemptRevision, checkedAt: attemptedAt, coverage: "partial", checks: [], updates: [], warnings: [error.message], ...(error instanceof SourceQualificationError ? { sourceQualification: error.sourceQualification } : {}) });
              result.limited++; continue;
            }
            if (!(error instanceof ApiError)) {
              // Do not log arbitrary exception messages, response bodies or secrets.
              const kind = error instanceof Error && /^[A-Za-z]{1,60}$/.test(error.name) ? error.name : "UnknownError";
              const frames = error instanceof Error ? error.stack?.split("\n").filter(line => /^\s+at /.test(line)).slice(0, 6) : [];
              console.error(JSON.stringify({ targetId: target.id, kind, frames }));
              throw error;
            }
            const message = error.message;
            const failure = recordWatchFailure(previous, message, Date.parse(attemptedAt), error.retryAfter);
            await controls.write({ ...(previous?.identity === identity ? previous : { checks: [], updates: [], warnings: [] }), incident: failure.incident, ...(error instanceof SourceQualificationError ? { sourceQualification: error.sourceQualification } : {}), targetId: target.id, identity, attemptedAt, attemptRevision, error: message });
            if (failure.opened) {
              await controls.log("live", "hosting.control_failed", `Contrôle impossible sur ${target.name} : ${message}`, project.id);
              result.failed++;
            } else result.known++;
          }
        } finally { await release(); }
      }
    } catch { result.failed++; }
  });
  if (result.checked || result.limited) await controls.log("live", "hosting.automatic_control", `Contrôle automatique : ${result.checked} analyse(s) réussie(s), ${result.limited} couverture(s) limitée(s).`);
  return result;
}
