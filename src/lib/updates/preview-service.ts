import { browserBuildInputs } from "./browser-test-proof";
import { readBrowserTestProof, rememberBrowserHost } from "./browser-test-storage";
import { buildStopDiagnostic, dependencyBuildError, sourceBuildFailure } from "./dependency-build-error";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { database, requireProject, list, transaction, log } from "../db";
import { queueWatchAlert, clearWatchAlert } from "../watch-alerts";
import { hostingStorage } from "../hosting-storage";
import { getCache } from "@vercel/functions";
import { ApiError } from "../api-error";
import { readProjectObservationBatch } from "../project-observation-batch";
import type { Project } from "../types";
import { vercelState, withVercelCredentials } from "../vercel";
import { configurationFailure, confirmedSource, inspectDependencyBuild, productionPnpmVersion, submitProductionBuild, vercelPreviewApi } from "./preview-provider";
import { readAutomaticControls } from "../automatic-control-storage";
import { qualifiedDependencies } from "./qualified-dependencies";
import { readStandalonePnpm, standaloneBuildHash } from "./standalone-pnpm";
import { inspectArchive, recordArchive } from "./vercel-archive-source";
import { DatabaseCheckError } from "./database-check";
import { staticPreflight } from "./vercel-static";
import { sourceBlock, previewTargets, deploymentNodePin, type PreviewRun } from "./preview-targets";
import { receiptVersions } from "./receipt-versions";

const schema = `CREATE TABLE IF NOT EXISTS vercel_preview_runs (
  connection_id TEXT NOT NULL REFERENCES vercel_connections(id) ON DELETE CASCADE,
  remote_id TEXT NOT NULL,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  request_id TEXT NOT NULL,
  active INTEGER NOT NULL,
  data TEXT NOT NULL,
  PRIMARY KEY (connection_id, remote_id)
);
CREATE INDEX IF NOT EXISTS vercel_preview_by_project ON vercel_preview_runs(project_id);`;
async function storage() {
  const db = database();
  await db.initialize(schema);
  return db;
}
type Key = { projectId: string; connectionId: string; remoteId: string };
const buildScope = (key: Key) => `dependency-build:${key.connectionId}:${key.remoteId}:${key.projectId}`;
const receiptKey = (key: Key, requestId: string) => `vercel:receipt:${buildScope(key)}:${requestId}`;
type Row = { project_id: string; connection_id: string; remote_id: string; data: string };
export async function savedPreviews(projectIds: string[]) {
  if (!projectIds.length) return [];
  const db = await storage();
  return await db.prepare(`SELECT project_id,connection_id,remote_id,data FROM vercel_preview_runs WHERE project_id IN (${projectIds.map(() => "?").join(",")})`)
    .all(...projectIds) as Row[];
}
async function current(key: Key) {
  const rows = await savedPreviews([key.projectId]);
  const row = rows.find(row => row.connection_id === key.connectionId && row.remote_id === key.remoteId);
  return row && JSON.parse(row.data) as PreviewRun | undefined;
}
export async function publishedDependencyReceipt(key: Key, requestId: string) {
  const run = await current(key);
  if (run?.requestId === requestId) return run;
  const store = await hostingStorage();
  const receipt = await store.prepare("SELECT data FROM wordpress_catalog WHERE cache_key=?").get(receiptKey(key, requestId)) as {data: string} | undefined;
  return receipt && JSON.parse(receipt.data) as PreviewRun;
}

async function save(key: Key, before: PreviewRun, after: PreviewRun) {
  if (JSON.stringify(before) === JSON.stringify(after)) return after;
  const db = await storage();
  const terminal = after.state !== "starting" && after.state !== "building";
  const write = async () => {
    const updated = await db.prepare("UPDATE vercel_preview_runs SET active=?,data=? WHERE project_id=? AND connection_id=? AND remote_id=? AND request_id=? AND data=?")
      .run(terminal ? 0 : 1, JSON.stringify(after), key.projectId, key.connectionId, key.remoteId, before.requestId, JSON.stringify(before));
    if (!updated.changes) return current(key);
    if (terminal) {
      // Keep the receipt even when the next operation replaces the active slot.
      const store = await hostingStorage();
      const scope = buildScope(key) + ":" + (after.environment ?? "preview");
      const receipt = receiptKey(key, after.requestId);
      await store.prepare("INSERT INTO wordpress_catalog(cache_key,data,expires_at) VALUES(?,?,?) ON CONFLICT(cache_key) DO NOTHING")
        .run(receipt, JSON.stringify(after), "9999-12-31T00:00:00.000Z");
      if (after.sourceIncompatible && !before.sourceIncompatible) {
        await store.prepare("UPDATE wordpress_catalog SET data=? WHERE cache_key=? AND data=?")
          .run(JSON.stringify(after), receipt, JSON.stringify(before));
      }
      const incident = "vercel:incident:" + scope;
      const targetId = `vercel:${key.connectionId}:${key.remoteId}`;
      if (after.state === "failed") {
        const opened = await store.prepare("INSERT INTO wordpress_catalog(cache_key,data,expires_at) VALUES(?,?,?) ON CONFLICT(cache_key) DO NOTHING")
          .run(incident, after.requestId, "9999-12-31T00:00:00.000Z");
        if (opened.changes || (after.sourceIncompatible && !before.sourceIncompatible)) {
          await log("live", after.sourceIncompatible ? "updates.source.failed" : after.environment === "production" ? "updates.vercel.failed" : "vercel.preview.failed", after.message, key.projectId, undefined, targetId);
          await queueWatchAlert("vercel", scope, key.projectId);
        }
      } else {
        await store.prepare("DELETE FROM wordpress_catalog WHERE cache_key=?").run(incident);
        await clearWatchAlert("vercel", scope);
        // A ready deployment without the worker's proof cannot close a source incident.
        await log("live", after.environment === "production" ? "updates.vercel." + after.state : "vercel.preview.ready",
          after.message, key.projectId, undefined, after.lockDigest ? targetId : undefined);
      }
    }
    return after;
  };
  return terminal ? transaction(write) : write();
}

// Upgrade an existing failure from its original provider log, without starting
// a build or running the promotion path. The conditional save deduplicates alerts.
export async function qualifySavedSourceFailure(key: Key) {
  const run = await current(key);
  if (run?.state !== "failed" || run.environment !== "production" || !run.deploymentId || run.sourceIncompatible ||
      !(run.message === "Échec du build sans régression attribuable à une seule dépendance directe." ||
        run.message === "Le build ne confirme pas le verrou npm validé." || /^Node \d+\.\d+\.\d+ ne respecte pas la contrainte du projet\./.test(run.message))) return run;
  const id = run.deploymentId;
  return withVercelCredentials(key.connectionId, async (token, team) => {
    const api = vercelPreviewApi(token, team);
    const d = await api("/v13/deployments/" + id);
    if (d.id !== id || d.projectId !== key.remoteId || !["READY", "ERROR"].includes(d.readyState) || d.meta?.vigieDependencyMode !== "npm" || d.target !== "production" ||
        d.gitSource?.sha !== run.commit || d.meta?.vigieRequest !== run.requestId || d.meta?.vigieBaseline !== run.productionId) return run;
    const events = await api("/v3/deployments/" + id + "/events?limit=1000&direction=backward");
    if (!Array.isArray(events)) return run;
    const lines = events.flatMap(e => String(e?.text ?? e?.payload?.text ?? "").split(/\r?\n/).map(s => s.trim()));
    const configuration = configurationFailure(run, d, lines);
    if (configuration) return save(key, run, { ...run, sourceIncompatible: true, configurationIncompatible: true, message: configuration });
    const message = d.readyState === "ERROR" && sourceBuildFailure(lines);
    return message ? save(key, run, { ...run, sourceIncompatible: true, message }) : run;
  });
}

export async function previewStatus(key: Key) {
  return await current(key) ?? null;
}
export class PublishedUpdateError extends ApiError {
  constructor(message: string, readonly deploymentId: string) { super(message, 409); }
}

export async function awaitProductionUpdate(key: Key, requestId: string) {
  for (;;) {
    const run = await current(key);
    if (!run || run.requestId !== requestId) throw new ApiError("Le suivi correspond à une autre publication.", 409);
    if (run.state === "ready" && run.lockDigest && run.deploymentId) return run;
    if (run.state !== "building" && run.state !== "starting") {
      const blocked = run.databaseChecks?.find(c => c.status === "blocked");
      if (blocked) throw new DatabaseCheckError(blocked, blocked.scope);
      if (run.stopPhase === "after" && run.deploymentId) throw new PublishedUpdateError(run.message, run.deploymentId);
      throw new ApiError(run.message);
    }
    await inspectActive(key, run);
    await new Promise(resolve => setTimeout(resolve, 10_000));
  }
}

async function inspectActive(key: Key, run: PreviewRun) {
  const state = await vercelState({ includeDisplayLabels: false, projectIds: [key.projectId] });
  const remote = state.projects.find(p => p.connectionId === key.connectionId && p.id === key.remoteId && !p.excluded);
  if (!remote || !remote.configured) return save(key, run, { ...run, state: "failed", message: "Suivi interrompu. Le service Vercel est détaché ou déconnecté." });
  return withVercelCredentials(key.connectionId, async (token, teamId) => {
    const scope = { teamId, projectId: remote.id, productionId: run.productionId, commit: run.commit, vigieProjectId: key.projectId };
    const api = vercelPreviewApi(token,teamId);
    const next = await inspectDependencyBuild(scope, run, api, fetch, async()=>{
      const review=run.catalogReview;
      if (run.browserReceipt && !review) {
        const fresh=await readBrowserTestProof("vercel:"+key.connectionId+":"+key.remoteId,run.commit,run.productionId);
        return !!fresh && JSON.stringify(fresh)===JSON.stringify(run.browserReceipt);
      }
      if (!review || process.env.VIGIE_UPDATES_ENABLED!=="1") return false;
      const {prepareCatalogPublication,reductionDigest}=await import("./catalog-publication");
      try {
        const {target,plan}=await prepareCatalogPublication(review.approval);
        return target.remoteId===key.remoteId && target.connectionId===key.connectionId && target.projectId===key.projectId &&
          review.approval.requestId===run.requestId && plan.productionId===run.productionId && plan.commit===run.commit &&
          plan.lockDigest===run.expectedLockDigest && plan.catalog.manifest===run.expectedCatalog?.manifest &&
          plan.node===run.expectedCatalog.node && reductionDigest(plan.catalog.reduction)===review.digest;
      } catch (e) {
        if (e instanceof ApiError && e.status===409) return false;
        throw e;
      }
    }).catch(error => {
      if ((run.deploymentId || run.previewId) && error instanceof ApiError && error.status === 404)
        return { ...run, state: "failed" as const, message: "Vercel ne retrouve plus le déploiement ou son journal." };
      throw error;
    });
    if (next.environment === "production" && next.state === "failed" && next.productionObservation === run.productionObservation) {
      // A failure is useful even if the separate read of the traffic target is unavailable.
      const project = await api("/v9/projects/"+scope.projectId).catch(() => undefined);
      const active = project?.targets?.production?.id;
      if (project?.id === scope.projectId && project.accountId === teamId && typeof active === "string" && /^dpl_[\w-]+$/.test(active)) {
        next.productionObservation = { id: active, at: new Date().toISOString() };
        if (active === next.deploymentId && active !== next.productionId) next.stopPhase = "after";
      }
    }
    if (next.environment === "production" && next.state === "failed" && next.manager === "npm" && !next.archiveTree &&
        remote.repository && !remote.rootDirectory && next.commit === remote.production?.commit &&
        next.message === "Le constructeur ne fournit pas les bibliothèques système requises par Playwright.")
      await rememberBrowserHost("vercel:"+key.connectionId+":"+remote.id, next.commit);
    if (next.archiveTree && next.state === "ready" && next.deploymentId && next.deploymentId !== run.productionId) {
      const profile = await inspectArchive(vercelPreviewApi(token, teamId), remote.id, next.deploymentId);
      if (profile.tree !== next.archiveTree) throw new ApiError("Les sources de la production active diffèrent du reçu.", 409);
      await recordArchive(`vercel:${key.connectionId}:${remote.id}`, profile);
    }
    if (next.state !== "starting" && next.state !== "building") return save(key, run, next);
    if (Date.now() - Date.parse(run.startedAt) >= 24 * 60 * 60_000)
      return save(key, run, { ...next, state: "failed", message: "Vercel ne confirme pas la fin de la construction après 24 heures." });
    return save(key, run, { ...next, nextCheckAt: new Date(Date.now() + 60_000).toISOString() });
  });
}
const idleKey = "vigie:dependency-builds:idle:v1";
function runtimeCache() {
  if (process.env.VERCEL === "1" && process.env.VERCEL_ENV === "production") return getCache();
}
export async function reconcileDependencyBuilds() {
  const cache = runtimeCache();
  if (await cache?.get(idleKey).catch(() => null)) return;
  const db = await storage();
  const due = "COALESCE(json_extract(data,'$.nextCheckAt'),'')";
  const rows = await db.prepare(`SELECT project_id,connection_id,remote_id,data FROM vercel_preview_runs WHERE active=1 AND ${due}<=? ORDER BY ${due},remote_id LIMIT 4`)
    .all(new Date().toISOString()) as Row[];
  if (!rows.length) {
    // A missed cache invalidation delays a read by at most one extra cron tick.
    await cache?.set(idleKey, true, { ttl: 540 }).catch(() => {});
    return;
  }
  await Promise.all(rows.map(async row => {
    const key = { projectId: row.project_id, connectionId: row.connection_id, remoteId: row.remote_id };
    const run = JSON.parse(row.data) as PreviewRun;
    try { await inspectActive(key, run); }
    catch (error) {
      const elapsed = Date.now() - Date.parse(run.startedAt);
      const permanent = error instanceof ApiError && [401, 403].includes(error.status);
      const terminal = permanent || elapsed >= 24 * 60 * 60_000;
      const next = { ...run, nextCheckAt: new Date(Date.now() + 300_000).toISOString(),
        message: terminal ? "Résultat Vercel non confirmé. Vérifiez le déploiement et la connexion." : "Suivi Vercel temporairement indisponible. Reprise automatique." };
      await save(key, run, terminal ? { ...next, state: "failed" } : next);
    }
  }));
}

export async function hostedDependencyPreflight(key: Key, assessment = false) {
  const project = await requireProject(key.projectId, "live");
  const projects = await list<Project>("projects", "live");
  const observation = (await readProjectObservationBatch([project], projects)).get(key.projectId);
  const target = previewTargets(project, observation?.detail ?? null, observation?.updates ?? null, true, assessment)
    .find(t => t.connectionId === key.connectionId && t.remoteId === key.remoteId);
  if (!target || target.reason) throw new ApiError(target?.reason || "Ce service ne propose pas de mise à jour Node.", 409);
  const remote = observation!.detail.vercel!.find(p => p.id === key.remoteId && p.connectionId === key.connectionId)!;
  const blocked = sourceBlock(await current(key), remote.production?.commit, remote.production?.id);
  if (blocked) throw new ApiError(blocked, 409);
  const service = observation!.updates!.targets.find(t => t.connectionId === key.connectionId && t.remoteId === key.remoteId)!;
  const control = (await readAutomaticControls([service.id])).get(service.id);
  const archive = service.vercelArchive?.kind === "vite" ? service.vercelArchive : undefined;
  const profile = archive ? undefined : qualifiedDependencies(service, control);
  if (control?.sourceQualification && !profile && !archive) throw new ApiError("Le verrou ou les scripts du service nécessitent une qualification dédiée.", 409);
  const staticFramework = service.capability?.adapter === "node-static" ? profile?.framework : undefined;
  if (service.capability?.adapter === "node-static" && (!staticFramework || profile?.manager !== "npm"))
    throw new ApiError("Le framework et le verrou npm du site statique doivent être confirmés.", 409);
  return withVercelCredentials(key.connectionId, async (token, teamId) => {
    const scope = { teamId, projectId: key.remoteId, productionId: remote.production!.id, commit: archive?.tree ?? remote.production!.commit! };
    const api = vercelPreviewApi(token, teamId);
    const providerProject = await api("/v9/projects/" + key.remoteId);
    const live = providerProject.targets?.production;
    if (live?.id !== scope.productionId && live?.meta?.githubCommitSha === scope.commit && !profile) scope.productionId = live.id;
    if (profile && (profile.commit !== scope.commit || profile.deploymentId !== scope.productionId))
      throw new ApiError("La récolte ne décrit plus la production Vercel active.", 409);
    const staticSite = staticFramework && await staticPreflight(service, { deploymentId: scope.productionId, commit: scope.commit }, undefined, staticFramework === "create-react-app");
    const framework = remote.framework ?? remote.production?.framework;
    const mixed = framework === "vite" || framework === "create-react-app";
    const build = remote.production?.dependencyBuild;
    const requestId = build?.requestId;
    const pin = service.nodePin;
    const receipt = (!profile || pin) && (requestId ? await publishedDependencyReceipt(key, requestId) : await current(key));
    const previous = receipt && receipt.environment === "production" && receipt.state === "ready" &&
      receipt.deploymentId === scope.productionId && receipt.commit === scope.commit ? receipt : undefined;
    const renewedMixed = mixed && !profile && !!requestId && previous?.requestId === requestId &&
      previous.productionId === build.baselineId && !!previous.runtimeProfile && previous.manager === "npm" &&
      /^[a-f0-9]{64}$/.test(previous.lockDigest ?? "") && (!build.audit || previous.lockDigest === build.audit.lockDigest);
    if (!staticFramework && mixed && !archive && !renewedMixed && profile?.framework !== framework) throw new ApiError("Le framework du verrou actif ne correspond pas au déploiement.", 409);
    const web = archive ? { framework: "vite", scripts: archive.scripts || [] } : !staticFramework && framework && (profile || renewedMixed) ? { framework, scripts: control?.sourceQualification?.scripts ?? [] } : undefined;
    const manager = profile?.manager ?? previous?.manager ?? "npm";
    if (pin) {
      const versions = receiptVersions(previous, [[scope.productionId, scope.commit, pin.request, pin.digest]], scope.commit);
      const installed = new Set(control?.securityCoverage?.inventory?.map(x => x.name + "@" + x.version));
      if (JSON.stringify(deploymentNodePin(service, remote, control)) !== JSON.stringify(pin) ||
          !previous || previous.productionId !== build?.baselineId || previous.manager !== pin.manager || manager !== pin.manager ||
          !versions || !Object.entries(versions).every(([name, version]) => installed.has(name + "@" + version)))
        throw new ApiError("Le reçu et l’inventaire ne confirment pas la branche Node active.", 409);
    }
    // Installed inventories can replace source qualifications. The independent
    // workspace proof is still scoped to the service and exact Git revision.
    const standalone = service.standalonePnpm ?? (manager === "pnpm" && !service.root && !archive && service.mode === "git" && previous
      ? (await readStandalonePnpm([{ id: service.id, commit: scope.commit }])).get(service.id) : undefined);
    const source = { ...await confirmedSource(scope, api, staticFramework, web, archive?.tree, pin),
      ...(pin && { configuredNode: pin.configured }), workspaceHash: standaloneBuildHash(standalone, scope.commit, manager) };
    if (renewedMixed && source.runtimeProfile !== previous.runtimeProfile) throw new ApiError("Les fonctions Vercel ont changé depuis le reçu de production.", 409);
    const release = remote.production?.nodeRelease?.latestVersion;
    const catalogNode = release && /^\d+\.\d+\.\d+$/.test(release) && remote.production?.nodeBranch === release.split(".")[0] + ".x" ? release : undefined;
    return { scope, source, framework: staticFramework || framework, manager, staticFramework, hostedRoutes: staticSite?.hostedRoutes, ...(catalogNode && { catalogNode }), ...(previous && { published: previous }) };
  });
}

export async function observedBrowserInputs(key: Key, commit: string, production: string) {
  const run = await current(key);
  if (!run?.deploymentId || run.environment !== "production" || run.commit !== commit || run.archiveTree ||
      run.manager !== "npm" || run.productionId !== production && !(run.state === "ready" && run.deploymentId === production)) return;
  return withVercelCredentials(key.connectionId, async (token, team) => {
    const api = vercelPreviewApi(token, team);
    const d = await api("/v13/deployments/"+run.deploymentId);
    if (d.id !== run.deploymentId || d.projectId !== key.remoteId || d.target !== "production" || d.gitSource?.sha !== commit ||
        d.meta?.vigieDependencyMode !== "npm" || d.meta?.vigieBaseline !== run.productionId || d.meta?.vigieRequest !== run.requestId) return;
    const events = await api("/v3/deployments/"+run.deploymentId+"/events?limit=1000&direction=backward");
    if (!Array.isArray(events)) return;
    return browserBuildInputs(events.map(e => String(e?.text ?? e?.payload?.text ?? "").trim()), d.projectSettings?.nodeVersion);
  });
}

// This deployment has no promotion request or custom domain. Its worker stops
// at installation, after recording the actual candidate in Vercel's environment.
export async function probeBrowserInputs(key: Key, checked: Awaited<ReturnType<typeof hostedDependencyPreflight>>, baseline?: import("./hosted-npm-plan").HostedNpmPlan) {
  const {scope,source,manager} = checked;
  if (manager !== "npm" || source.archiveTree || !source.repoId) throw new ApiError("Source du contrôle navigateur non confirmée.",409);
  return withVercelCredentials(key.connectionId, async (token,team) => {
    const api = vercelPreviewApi(token,team);
    const bundle = await readFile(join(process.cwd(),"generated","vercel-worker.b64"),"utf8");
    if (!bundle.length || bundle.length > 60_000) throw new ApiError("Programme de qualification indisponible.",503);
    const request = randomUUID();
    const id = await submitProductionBuild(scope,source,bundle,request,api,undefined,undefined,baseline,false,undefined,true);
    for (let attempt=0; attempt<90; attempt++) {
      const d = await api("/v13/deployments/"+id);
      if (d.id !== id || d.projectId !== key.remoteId || (d.target != null && d.target !== "preview") || d.gitSource?.sha !== scope.commit ||
          d.meta?.vigieRequest !== request || d.meta?.vigieBaseline !== scope.productionId || d.meta?.vigieDependencyMode !== "browser-input")
        throw new ApiError("Vigie · L’identité du relevé navigateur a changé.",409);
      if (d.readyState === "ERROR") {
        const events = await api("/v3/deployments/"+id+"/events?limit=1000&direction=backward");
        const lines = Array.isArray(events) ? events.map(e => String(e?.text ?? e?.payload?.text ?? "").trim()) : [];
        const inputs = browserBuildInputs(lines,d.projectSettings?.nodeVersion);
        if (inputs && lines.includes("Relevé de l’environnement terminé avant compilation.")) {
          const project = await api("/v9/projects/"+scope.projectId);
          if (project?.accountId !== team || project?.id !== scope.projectId || project.targets?.production?.id !== scope.productionId)
            throw new ApiError("Hébergement · La production a changé avant les tests navigateur.",409);
          return inputs;
        }
        throw new ApiError(sourceBuildFailure(lines) || dependencyBuildError(lines) || buildStopDiagnostic(lines,"ERROR",Array.isArray(events)),409);
      }
      if (!["INITIALIZING","QUEUED","BUILDING"].includes(d.readyState)) throw new ApiError("Hébergement · Relevé du constructeur interrompu.",409);
      await new Promise(resolve => setTimeout(resolve,10_000));
    }
    throw new ApiError("Hébergement · Le constructeur n’a pas confirmé le verrou dans le délai de qualification.",504);
  });
}

export function browserCandidateBaseline(active: PreviewRun | undefined, scope: {commit:string;productionId:string}) {
  if (active?.state !== "ready" || !active.lockDigest || !active.changes?.length || active.commit !== scope.commit ||
      active.deploymentId !== scope.productionId) return;
  return { lockDigest:active.lockDigest, commit:scope.commit, productionId:scope.productionId,
    versions:Object.fromEntries(active.changes.map(p => [p.name,p.to])),
    overrides:active.npmOverrides ?? {}, allowances:active.npmAllowances ?? [] };
}

export async function startProductionUpdate(key: Key, requestId: string, plan?: import("./hosted-npm-plan").HostedNpmPlan, browserScope?: { commit:string; deployment:string },
  approval?: import("./catalog-publication").CatalogApproval) {
  await requireProject(key.projectId, "live");
  const store = await hostingStorage();
  const previous = await store.prepare("SELECT data FROM wordpress_catalog WHERE cache_key=?").get(receiptKey(key, requestId)) as {data: string} | undefined;
  if (previous) return JSON.parse(previous.data) as PreviewRun;
  const existing = await current(key);
  if (existing && (existing.requestId === requestId || ["starting", "building"].includes(existing.state))) return previewStatus(key);
  const { scope, source, manager, staticFramework, hostedRoutes, published } = await hostedDependencyPreflight(key);
  if (manager === "pnpm" && plan) throw new ApiError("Une proposition npm ne correspond pas au verrou pnpm.", 409);
  let testedBrowser:import("./browser-test-proof").BrowserTestProof|undefined;
  if (plan && (plan.catalog || plan.node || plan.lockDigest)) {
    const ref=plan.catalog;
    if (!ref?.reduction || !approval?.confirmed || approval.requestId!==requestId || approval.projectId!==key.projectId ||
      approval.assessment!==ref.assessment || approval.deployment!==ref.deployment || approval.lockDigest!==plan.lockDigest ||
      !/^[0-9a-f-]{36}$/.test(ref.assessment) || source.archiveTree)
      throw new ApiError("La référence de prévisualisation est absente ou invalide.",409);
    const {readUpdateHistory}=await import("./storage");
    const {matchesCatalogProof,catalogBrowserProof}=await import("./catalog-preview");
    const run=(await readUpdateHistory([key.projectId])).get(key.projectId)?.assessment;
    const report=run?.results.find(r=>r.targetId===approval.targetId)?.catalogSelection?.lock?.partial?.preview;
    if (run?.id!==ref.assessment || report?.verification?.state!=="verified" ||
      !matchesCatalogProof(plan,report,scope.commit,scope.productionId))
      throw new ApiError("Prévisualisation expirée, modifiée ou sans accueil fonctionnel.",409);
    testedBrowser=catalogBrowserProof(report);
  }
  return withVercelCredentials(key.connectionId, async (token, teamId) => {
    const api = vercelPreviewApi(token, teamId);
    const bundle = await readFile(join(process.cwd(), "generated", manager === "pnpm" ? "vercel-pnpm-worker.b64" : "vercel-worker.b64"), "utf8");
    const productionPnpm = manager === "pnpm" ? productionPnpmVersion(await api("/v3/deployments/" + scope.productionId + "/events?limit=1000&direction=backward").catch(() => undefined)) : undefined;
    if (!bundle.length || bundle.length > 60_000) throw new ApiError("Programme de qualification indisponible.", 503);
    // A failed attempt can occupy the latest slot while the previous receipt
    // still describes production. Never drop its audit limits on retry.
    let active = published?.lockDigest ? published :
      existing?.state === "ready" && existing.commit === scope.commit && existing.lockDigest ? existing : undefined;
    if (active && active.deploymentId !== scope.productionId) {
      const events = await api("/v3/deployments/" + scope.productionId + "/events?direction=backward&limit=1000");
      const lines = Array.isArray(events) ? events.map(e => String(e.text ?? e.payload?.text ?? "").trim()) : [];
      if (!lines.includes("VIGIE_NPM_OK") || !lines.includes("VIGIE_NPM_LOCK " + active.lockDigest)) active = undefined;
    }
    const baseline = !plan && active?.changes?.length ? {
      lockDigest: active.lockDigest, commit: scope.commit, productionId: scope.productionId,
      versions: Object.fromEntries(active.changes.map(p => [p.name, p.to])),
      overrides: active.npmOverrides ?? {}, allowances: active.npmAllowances ?? [],
    } : undefined;
    const browser = plan?.catalog ? testedBrowser : manager === "npm" && !source.archiveTree ? await readBrowserTestProof("vercel:" + key.connectionId + ":" + key.remoteId, scope.commit, scope.productionId) : undefined;
    if (browserScope && (!browser || scope.commit !== browserScope.commit || scope.productionId !== browserScope.deployment))
      throw new ApiError("La production ou la validité du test navigateur a changé avant publication.", 409);
    const run: PreviewRun = { manager, nodeVersion: source.nodeVersion, archiveTree: source.archiveTree, runtimeProfile: source.runtimeProfile, previousLockDigest: active?.lockDigest, staticFramework, hostedRoutes, autoPromote: true, expectedVersions: plan?.versions, npmAllowances: (plan ?? baseline)?.allowances, npmOverrides: (plan ?? baseline)?.overrides, requestId, environment: "production", startedAt: new Date().toISOString(), productionId: scope.productionId, commit: scope.commit, state: "starting", message: "Création du déploiement de production." };
    if (source.configuredNode) run.configuredNode = source.configuredNode;
    if (browser && !plan?.catalog) {
      run.browserReceipt=browser;
      run.expectedLockDigest=browser.lock;
    }
    if (plan?.catalog?.reduction && approval) {
      const {reductionDigest}=await import("./catalog-publication");
      run.expectedLockDigest=plan.lockDigest;
      run.expectedCatalog={manifest:plan.catalog.manifest,node:plan.node!};
      run.catalogReview={approval,digest:reductionDigest(plan.catalog.reduction),reduction:plan.catalog.reduction};
      run.previousLockDigest=plan.catalog.reduction.baselineLock;
      if (bundle.length+Buffer.byteLength(JSON.stringify(plan))>59000)
        throw new ApiError("Cette proposition dépasse la taille maximale du constructeur.",409);
    }
    const raw=run.catalogReview && await (await import("./catalog-transfer")).reviewedCatalogLock(
      run.catalogReview.approval.deployment,run.catalogReview.approval.lockDigest);
    if (run.catalogReview && !raw) throw new ApiError("Verrou de prévisualisation expiré. Relancez les contrôles.",409);
    const db = await storage();
    const claimed = await db.prepare(`INSERT INTO vercel_preview_runs(connection_id,remote_id,project_id,request_id,active,data) VALUES(?,?,?,?,1,?)
      ON CONFLICT(connection_id,remote_id) DO UPDATE SET project_id=excluded.project_id,request_id=excluded.request_id,active=1,data=excluded.data
      WHERE vercel_preview_runs.active=0 AND vercel_preview_runs.request_id<>excluded.request_id
      AND NOT EXISTS (SELECT 1 FROM wordpress_catalog WHERE cache_key=?)`)
      .run(key.connectionId, key.remoteId, key.projectId, requestId, JSON.stringify(run), receiptKey(key, requestId));
    if (!claimed.changes) {
      const active = await current(key);
      if (active) return active;
      throw new ApiError("Une opération est déjà en cours pour ce projet Vercel.", 409);
    }
    await runtimeCache()?.delete(idleKey).catch(() => {});
    let id: string;
    const lease=raw && run.catalogReview ? await (await import("./catalog-transfer"))
      .offerCatalogLock(raw,run.catalogReview.approval.lockDigest).catch(()=>null) : undefined;
    if (lease===null) return save(key,run,{...run,state:"failed",stopPhase:"before",message:"Transfert du verrou indisponible."});
    try {
      id = await submitProductionBuild(scope, { ...source, productionPnpm }, bundle, requestId, api, undefined, plan, baseline, true, browser,false,lease?.token);
    }
    catch (error) {
      if (error instanceof ApiError && ([400, 401, 403, 404, 422, 429].includes(error.status) || lease && error.status===409)) {
        await lease?.revoke().catch(()=>{});
        return save(key, run, { ...run, state: "failed", message: error.message });
      }
      // An interrupted POST may already have reached Vercel. Reconcile by request ID on the next read.
      return run;
    }
    return save(key, run, { ...run, deploymentId: id, state: "building", message: "Construction en cours sur Vercel." });
  });
}
