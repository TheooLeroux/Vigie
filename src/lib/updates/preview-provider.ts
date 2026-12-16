import { hostedCraRoutes } from "./hosted-cra-output";
import { archiveTree, inspectArchive } from "./vercel-archive-source";
import { ApiError } from "../api-error";
import type { PreviewRun } from "./preview-targets";
import { projectDatabaseCheck } from "./database-check";
import { buildStopDiagnostic, dependencyBuildError, sourceBuildFailure } from "./dependency-build-error";

export type PreviewApi = (path: string, method?: "GET" | "POST", body?: unknown) => Promise<any>;
export type PreviewScope = { teamId: string; projectId: string; productionId: string; commit: string; vigieProjectId?: string };
const deploymentId = /^dpl_[\w-]+$/;

export function vercelPreviewApi(token: string, teamId: string): PreviewApi {
  return async (path, method = "GET", body) => {
    const url = new URL(path, "https://api.vercel.com");
    url.searchParams.set("teamId", teamId);
    const response = await fetch(url, { method, redirect: "error", cache: "no-store", signal: AbortSignal.timeout(20_000),
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
    if (!response.ok) throw new ApiError(`L’API Vercel a répondu HTTP ${response.status}.`, response.status);
    if (method === "POST" && /^\/v10\/projects\/[^/]+\/promote\/[^/]+$/.test(path)) {
      await response.body?.cancel();
      return;
    }
    return response.json();
  };
}

function nodeFunctions(deployment: any) {
  const values = JSON.parse(deployment.meta?.lambdaRuntimeStats || "{}");
  if (Object.keys(values).length !== 1 || !Number.isInteger(values.nodejs) || values.nodejs < 1) return;
  return JSON.stringify([values.nodejs, (deployment.crons || []).map((c: any) => [c.path, c.schedule]).sort()]);
}

export async function confirmedSource(scope: PreviewScope, api: PreviewApi, staticFramework?: PreviewRun["staticFramework"],
    web?: { framework: string; scripts: string[] }, archive?: string, pin?: import("./types").UpdateTarget["nodePin"]): Promise<{
    name: string; repoId?: string | number; archiveTree?: string; nodeVersion?: string; configuredNode?: string;
    staticFramework?: PreviewRun["staticFramework"]; runtimeProfile?: string; buildScript?: string;
  }> {
  const { teamId, projectId, productionId, commit } = scope;
  if (!/^team_[\w-]+$/.test(teamId) || !/^prj_[\w-]+$/.test(projectId) || !deploymentId.test(productionId) || !(archive ? /^[a-f0-9]{64}$/.test(commit) && archive === commit : /^[a-f0-9]{40}$/.test(commit)))
    throw new ApiError("Identité du déploiement incomplète.", 409);
  const [project, base] = await Promise.all([api("/v9/projects/" + projectId), api("/v13/deployments/" + productionId)]);
  if (project.id !== projectId || project.accountId !== teamId || project.targets?.production?.id !== productionId)
    throw new ApiError("La production Vercel a changé. Actualisez le relevé.", 409);
  if (project.latestDeployments?.some((d: {id?: string; target?: string; readyState?: string}) =>
    d.target === "production" && d.id !== productionId && ["QUEUED", "INITIALIZING", "BUILDING"].includes(d.readyState ?? "")))
    throw new ApiError("Vercel construit déjà un déploiement de production pour ce projet.", 409);
  const deployed = base.projectSettings ?? {};
  const nodeVersion: string | undefined = deployed.nodeVersion ?? project.nodeVersion;
  if (pin && (archive || pin.active !== deployed.nodeVersion || pin.configured !== project.nodeVersion ||
      pin.deployment !== productionId || base.meta?.vigieRequest !== pin.request || base.meta?.vigieDependencyMode !== "npm"))
    throw new ApiError("Le déploiement ou la configuration Node a changé. Actualisez le bilan.", 409);
  if (nodeVersion && (!/^\d{1,2}\.x$/.test(nodeVersion) || (!pin && project.nodeVersion && project.nodeVersion !== nodeVersion)))
    throw new ApiError("La version Node configurée diffère de la production active.", 409);
  const framework = project.framework ?? deployed.framework;
  const mixed = web && ["vite", "create-react-app"].includes(web.framework);
  const output = framework === "vite" ? "dist" : framework === "create-react-app" ? "build" : undefined;
  const historicalWorker = !!base.meta?.vigieRequest && base.meta?.vigieDependencyMode === "npm";
  const build = (!historicalWorker && deployed.buildCommand) || project.buildCommand || (historicalWorker && base.meta?.vigieBuildScript && 'npm run ' + base.meta.vigieBuildScript);
  const script = build ? /^npm run (build(?::[\w-]+)?)$/.exec(build)?.[1] : "build";
  // Repository build commands can override the candidate worker and publish a
  // second backend. A branch-gated deployment script needs isolated qualification.
  if (script === "build:vercel") throw new ApiError("Le script build:vercel doit être qualifié séparément avant de lancer un candidat de production.", 409);
  const runtimeProfile = mixed && nodeFunctions(base);
  if (!script || script !== "build" && !web?.scripts.includes(script) || mixed && !runtimeProfile ||
      (staticFramework ? (project.framework && project.framework !== staticFramework) || (deployed.framework ?? null) !== (project.framework ?? null) :
      framework !== (web?.framework ?? "nextjs") || (deployed.framework && framework !== deployed.framework)) ||
      project.rootDirectory || deployed.rootDirectory || project.commandForIgnoringBuildStep ||
      [project.installCommand, !historicalWorker && deployed.installCommand].some(c => c && !["npm ci", "npm install"].includes(c)) ||
      [project.buildCommand, !historicalWorker && deployed.buildCommand].some(c => c && c !== "npm run " + script) ||
      [project.outputDirectory, deployed.outputDirectory].some(d => d && d !== (output || (staticFramework && (staticFramework === "create-react-app" ? "build" : "dist")))))
    throw new ApiError("Cette mise à jour nécessite un build standard du framework qualifié à la racine du projet.", 409);
  if (archive) {
    const profile = await inspectArchive(api, projectId, productionId);
    if (profile.kind !== "vite" || profile.tree !== archive || !runtimeProfile) throw new ApiError("Les sources de la production Vercel ont changé.", 409);
    return { name: project.name, ...(nodeVersion && { nodeVersion }), staticFramework: undefined, repoId: undefined, archiveTree: archive, runtimeProfile, buildScript: script !== "build" ? script : undefined };
  }
  const git = base.gitSource;
  if (base.id !== productionId || base.projectId !== projectId || base.target !== "production" || base.readyState !== "READY" ||
      git?.type !== "github" || !git.repoId || project.link?.type !== "github" || String(git.repoId) !== String(project.link.repoId) ||
      git.sha !== commit || base.meta?.githubCommitSha !== commit) throw new ApiError("Le commit ou le dépôt de la production ne correspond plus au relevé.", 409);
  return { name: project.name, ...(nodeVersion && { nodeVersion }), repoId: git.repoId, ...(staticFramework && { staticFramework }), ...(runtimeProfile && { runtimeProfile }), ...(script !== "build" && { buildScript: script }) };
}

export function productionPnpmVersion(events: unknown) {
  if (!Array.isArray(events)) return;
  const versions = new Set<string>();
  for (const event of events) {
    const line = String(event?.text ?? event?.payload?.text ?? "").trim();
    const match = /^Done in [\d.]+(?:ms|s|m)(?: \d+s)? using pnpm v(\d+\.\d+\.\d+)$/.exec(line);
    if (match) versions.add(match[1]);
  }
  return versions.size === 1 ? [...versions][0] : undefined;
}

export async function submitProductionBuild(scope: Omit<PreviewScope, "teamId">, source: Awaited<ReturnType<typeof confirmedSource>> & { workspaceHash?: string; productionPnpm?: string }, bundle: string, requestId: string, api: PreviewApi, expectedLock?: string, plan?: import("./hosted-npm-plan").HostedNpmPlan, baseline?: import("./hosted-npm-plan").HostedNpmPlan, autoPromote = false, browser?: import("./browser-test-proof").BrowserTestProof, inputsOnly = false, delivery?:string) {
  if (plan?.catalog ? !delivery || !/^[a-f0-9]{64}$/.test(delivery) || !autoPromote || inputsOnly || !!baseline : delivery!==undefined)
    throw new ApiError("Livraison du verrou de prévisualisation non confirmée.",409);
  if (plan && (plan.commit !== scope.commit || plan.productionId !== scope.productionId)) throw new ApiError("La production a changé depuis la proposition.", 409);
  if (source.nodeVersion && !/^\d{1,2}\.x$/.test(source.nodeVersion)) throw new ApiError("Branche Node non vérifiée.", 409);
  const guard = source.configuredNode && source.nodeVersion ? `node -e 'if(process.versions.node.split(".")[0]!=="${source.nodeVersion.split(".")[0]}")process.exit(1)' && ` : "";
  const deployment = await api("/v13/deployments?forceNew=1", "POST", {
    ...(inputsOnly ? {} : {target:"production"}), project: scope.projectId, name: source.name, ...(source.archiveTree ? { deploymentId: scope.productionId } : { gitSource: { type: "github", repoId: source.repoId, ref: scope.commit, sha: scope.commit } }),
    projectSettings: {
      ...(source.nodeVersion && { nodeVersion: source.nodeVersion }),
      ...(source.staticFramework && { outputDirectory: source.staticFramework === "create-react-app" ? "build" : "dist" }),
      installCommand: inputsOnly
        ? 'test "$VERCEL_ENV" = preview && printf %s "$VIGIE_NPM_WORKER" | base64 -d | gzip -dc > /tmp/vigie-deps.cjs && node /tmp/vigie-deps.cjs --preview && exit 1'
        : 'test "$VERCEL_ENV" = production && ' + guard + 'printf %s "$VIGIE_NPM_WORKER" | base64 -d | gzip -dc > /tmp/vigie-deps.cjs && node /tmp/vigie-deps.cjs',
      buildCommand: inputsOnly ? "exit 1" : 'test "$VERCEL_ENV" = production && node /tmp/vigie-deps.cjs build',
    },
    ...(inputsOnly || expectedLock || autoPromote ? { autoAssignCustomDomains: false } : {}),
    build: { env: { ...(source.archiveTree && { VIGIE_ARCHIVE_TREE: source.archiveTree }), ...(source.workspaceHash && { VIGIE_PNPM_WORKSPACE_HASH: source.workspaceHash }), ...(source.productionPnpm && { VIGIE_PRODUCTION_PNPM: source.productionPnpm }), VIGIE_NPM_WORKER: bundle, VIGIE_SOURCE_SHA: scope.commit,
      VIGIE_BROWSER_INPUTS_ONLY: inputsOnly ? "1" : "", VIGIE_BROWSER_TEST_PROOF: browser ? JSON.stringify(browser) : "", VIGIE_PRODUCTION_BASE: scope.productionId, ...(source.buildScript && { VIGIE_BUILD_SCRIPT: source.buildScript }),
      ...(expectedLock ? { VIGIE_EXPECTED_NPM_LOCK: expectedLock } : {}),
      ...(delivery ? { VIGIE_DELIVERY:delivery } : {}),
      ...(baseline ? { VIGIE_NPM_BASELINE: JSON.stringify(baseline) } : {}),
      ...(plan ? { VIGIE_NPM_PLAN: JSON.stringify(plan) } : {}) } },
    meta: { ...(source.archiveTree && { vigieArchiveTree: source.archiveTree }), ...(source.buildScript && { vigieBuildScript: source.buildScript }), vigieBaseline: scope.productionId, vigieDependencyMode: inputsOnly ? "browser-input" : "npm", vigieRequest: requestId },
  });
  if (!deploymentId.test(deployment.id) || deployment.id === scope.productionId) throw new ApiError("Création à confirmer auprès de Vercel.", 502);
  return String(deployment.id);
}

// Only classify a configuration failure when the deployment settings and the
// failed check independently identify the same cause.
export function configurationFailure(run: PreviewRun, detail: {readyState: string; readySubstate?: string; projectSettings?: {nodeVersion?: string; buildCommand?: string}}, lines: string[]) {
  if (run.environment !== "production" || !run.autoPromote) return;
  const settings = detail.projectSettings;
  if (detail.readyState === "ERROR") {
    const expected = /^(\d{1,2})\.x$/.exec(run.nodeVersion ?? "")?.[1];
    const actual = /^Node (\d{1,2})\.\d+\.\d+ ne respecte pas la contrainte du projet\./.exec(dependencyBuildError(lines) ?? "")?.[1];
    if (expected && actual && actual !== expected && settings?.nodeVersion === actual + ".x")
      return `Mise à jour bloquée. Vercel construit le candidat avec Node ${actual} alors que la production utilise Node ${expected}. Alignez la configuration Node puis redéployez.`;
  }
  if (detail.readyState === "READY" && detail.readySubstate === "STAGED" && settings?.buildCommand === "npm run build" &&
      lines.some(line => /^> [\w@./-]+@[\w.+-]+ build$/.test(line)) && !lines.some(line => /^VIGIE_NPM_(?:OK|LOCK\b)/.test(line)))
    return "Mise à jour bloquée. Vercel exécute npm run build sans produire le reçu de validation de Vigie. Corrigez la commande de construction puis redéployez.";
}

export async function inspectDependencyBuild(scope: PreviewScope, run: PreviewRun, api: PreviewApi, http = fetch,
  checkReview?: () => Promise<boolean>): Promise<PreviewRun> {
  let observation: PreviewRun["productionObservation"];
  let stopPhase: PreviewRun["stopPhase"];
  const failed = (message: string): PreviewRun => ({ ...run, ...(observation && { productionObservation: observation }), stopPhase, state: "failed", message });
  const production = run.environment === "production";
  let id = run.deploymentId ?? run.previewId;
  if (!id) {
    const result = await api(`/v6/deployments?projectId=${scope.projectId}&meta-vigieRequest=${run.requestId}&limit=1`);
    if (!Array.isArray(result.deployments)) throw new ApiError("Liste des déploiements indisponible.", 502);
    id = result.deployments.find((d: any) => d.meta?.vigieRequest === run.requestId && d.projectId === scope.projectId)?.uid;
    if (!id) return Date.now() - Date.parse(run.startedAt) < 180_000 ? run : failed("Vercel ne retrouve aucun déploiement pour cet essai.");
  }
  if (!deploymentId.test(id) || id === scope.productionId) return failed("Identité du déploiement refusée.");
  const detail = await api("/v13/deployments/" + id);
  if (detail.id !== id || detail.projectId !== scope.projectId || (production ? detail.target !== "production" : ![null, "preview"].includes(detail.target)) ||
      (run.archiveTree ? detail.gitSource || detail.meta?.vigieArchiveTree !== run.archiveTree : detail.gitSource?.sha !== run.commit) || detail.meta?.vigieBaseline !== run.productionId || detail.meta?.vigieRequest !== run.requestId ||
      detail.meta?.vigieDependencyMode !== "npm") return failed("Vercel ne confirme pas l’identité de ce déploiement.");
  const next = production ? { ...run, deploymentId: id } : { ...run, previewId: id };
  if (["CANCELED", "ERROR", "DELETED", "BLOCKED"].includes(detail.readyState)) {
    const events = detail.readyState === "ERROR" ? await api("/v3/deployments/" + id + "/events?limit=1000&direction=backward").catch(() => undefined) : undefined;
    if (production && detail.readyState === "ERROR" && run.autoPromote) next.stopPhase = "before";
    const lines = Array.isArray(events) ? events.flatMap(e => String(e?.text ?? e?.payload?.text ?? "").split(/\r?\n/)) : [];
    next.diagnostic = buildStopDiagnostic(lines, detail.readyState, Array.isArray(events));
    const configuration = configurationFailure(run, detail, lines);
    if (configuration) return { ...next, state: "failed", sourceIncompatible: true, configurationIncompatible: true, diagnostic:"Projet · Vérifiez la configuration du constructeur.", message: configuration };
    const sourceError = production && sourceBuildFailure(lines);
    if (sourceError) return { ...next, state: "failed", sourceIncompatible: true, diagnostic:"Projet · Corrigez la révision indiquée avant de relancer.", message: sourceError };
    const message = dependencyBuildError(lines);
    return { ...next, state: "failed", message: message || next.diagnostic };
  }
  if (detail.readyState !== "READY") return { ...next, state: "building", message: "Construction en cours sur Vercel." };
  const [project, rows] = await Promise.all([api("/v9/projects/" + scope.projectId), api("/v3/deployments/" + id + "/events?limit=1000&direction=backward")]);
  if (project.id !== scope.projectId || project.accountId !== scope.teamId) return failed("Projet Vercel non confirmé.");
  const observedId = project.targets?.production?.id;
  if (production && typeof observedId === "string" && deploymentId.test(observedId)) {
    observation = { id: observedId, at: new Date().toISOString() };
    next.productionObservation = observation;
    if (observedId === id) stopPhase = "after";
    else if (detail.readySubstate === "STAGED") stopPhase = "before";
  }
  if (!production && project.targets?.production?.id !== run.productionId)
    return failed("La production a changé depuis le lancement. Un nouvel essai est nécessaire.");
  if (run.nodeVersion && detail.projectSettings?.nodeVersion !== run.nodeVersion) return failed("La version Node du candidat diffère de celle de production.");
  if (!Array.isArray(rows)) throw new ApiError("Journal de construction indisponible.", 502);
  const lines: string[] = rows.map(row => String(row.text ?? row.payload?.text ?? "").trim());
  const lockDigest = lines.find(line => /^VIGIE_NPM_LOCK [a-f0-9]{64}$/.test(line))?.split(" ")[1];
  const verified = !!lockDigest && lines.includes("VIGIE_NPM_OK");
  if (!production && !verified) return failed("Le build ne confirme pas le verrou npm après les tests.");
  if (!/^[a-z0-9-]+\.vercel\.app$/.test(detail.url)) return failed("Adresse du déploiement invalide.");
  const url = "https://" + detail.url;
  const changes = lines.flatMap(line => {
    const match = /^Vigie npm · (\S+) · (\S+) → (\S+)$/.exec(line);
    return match ? [{ name: match[1], from: match[2], to: match[3] }] : [];
  }).sort((a, b) => a.name.localeCompare(b.name));
  if (production) {
    const evidence = verified ? { lockDigest, changes } : {};
    const currentId = project.targets?.production?.id;
    const promoted = detail.readySubstate === "PROMOTED" || (!detail.readySubstate && detail.aliasAssigned === true);
    if (run.autoPromote && !verified) {
      if (detail.readyStateAt && Date.now() - detail.readyStateAt < 120_000) return { ...next, state: "building", message: "Lecture du reçu de validation Vercel." };
      const configuration = configurationFailure(run, detail, lines);
      if (configuration) return { ...next, state: "failed", stopPhase, sourceIncompatible: true, configurationIncompatible: true, diagnostic:"Projet · Vérifiez la configuration du constructeur.", message: configuration };
      return failed("Le build ne confirme pas le verrou npm validé.");
    }
    if (run.expectedLockDigest || run.expectedCatalog || run.catalogReview) {
      const unique = (key:string, value?:string) => {
        const found=lines.filter(line=>line.startsWith(key+" "));
        return !!value && found.length===1 && found[0]===key+" "+value;
      };
      if (!verified || !unique("VIGIE_NPM_LOCK",run.expectedLockDigest) ||
        run.catalogReview && (!run.expectedCatalog || !unique("VIGIE_NPM_REDUCTION",run.catalogReview.digest)) ||
        run.expectedCatalog && (!unique("VIGIE_NPM_MANIFEST",run.expectedCatalog.manifest) ||
          !unique("VIGIE_NPM_NODE",run.expectedCatalog.node)))
        return failed("Le verrou, le manifeste ou la version de Node diffère de la proposition vérifiée.");
    }
    if (run.autoPromote && detail.readySubstate === "STAGED") {
      if (run.configuredNode && project.nodeVersion !== run.configuredNode)
        return failed("La configuration Node a changé pendant les tests. Promotion suspendue.");
      if (currentId !== run.productionId || project.latestDeployments?.some((d: {id: string; target?: string; readyState?: string}) =>
        d.id !== id && d.target === "production" && ["QUEUED", "INITIALIZING", "BUILDING"].includes(d.readyState ?? "")))
        return failed("Un autre déploiement de production a pris la priorité.");
      if (run.expectedVersions && (changes.length !== Object.keys(run.expectedVersions).length ||
          new Set(changes.map(c => c.name)).size !== changes.length || changes.some(c => run.expectedVersions![c.name] !== c.to)))
        return failed("Les versions du build diffèrent de la combinaison validée.");
      if (!changes.length) return failed("Le build ne confirme aucune version directe.");
      const baseDigest = run.previousLockDigest ?? lines.find(line => /^VIGIE_BASE_LOCK [a-f0-9]{64}$/.test(line))?.split(" ")[1];
      if (baseDigest && lockDigest === baseDigest)
        return { ...next, ...evidence, state: "ready", deploymentId: run.productionId, message: "Verrou identique à la production. Aucune publication nécessaire." };
      if (run.archiveTree && (await archiveTree(api, id)).tree !== run.archiveTree) return failed("Les sources de la construction diffèrent de l’archive de production.");
      if (run.runtimeProfile && nodeFunctions(detail) !== run.runtimeProfile) return failed("Les fonctions Node ou les tâches planifiées diffèrent de la production.");
      if (run.staticFramework) {
        const expectedRoutes = run.hostedRoutes;
        if (expectedRoutes !== undefined && hostedCraRoutes(detail) !== expectedRoutes)
          return failed("Les routes générées par Vercel diffèrent de la production CRA.");
        if (!Array.isArray(detail.lambdas) || detail.lambdas.some((entry: any) => entry.readyState !== "READY" ||
            !Array.isArray(entry.output) || (expectedRoutes === undefined && entry.output.some((item: any) => item.type !== "file"))) ||
            detail.crons?.length || Object.keys(detail.functions ?? {}).length)
          return failed("La sortie candidate contient des éléments non statiques.");
        const requestPage = (secret?: string) => http(url, { redirect: "manual", signal: AbortSignal.timeout(15_000),
          ...(secret && { headers: { "x-vercel-protection-bypass": secret } }) });
        let page = await requestPage();
        await page.body?.cancel();
        const location = page.headers.get("location");
        if (page.status >= 300 && page.status < 400 && location && /^https:\/\/vercel\.com\/sso-api(?:[?#]|$)/.test(location)) {
          // Use only an administrator's dedicated opt-in on the verified project.
          const keys = Object.entries(project.protectionBypass ?? {}).filter(([key, config]: [string, any]) =>
            /^[a-zA-Z0-9]{32}$/.test(key) && config?.scope === "automation-bypass" && config.note === "Vigie - verification HTTP avant publication");
          if (keys.length !== 1) return failed("Vercel protège le candidat par authentification. La page d’accueil reste à vérifier avant publication.");
          page = await requestPage(keys[0][0]);
          await page.body?.cancel();
        }
        if (!page.ok) {
          return failed(`Le déploiement statique candidat ne sert pas sa page d’accueil (HTTP ${page.status}).`);
        }
      }
      const before = run.databaseChecks?.find(c => c.phase === "before" && c.scope === currentId)
        ?? (scope.vigieProjectId && await projectDatabaseCheck(scope.vigieProjectId, "before", currentId, http));
      const checks = before ? { databaseChecks: [before] } : {};
      if (before && before.status === "blocked") return { ...next, ...checks, state: "failed", stopPhase: "before", message: before.message };
      if ((run.catalogReview || run.browserReceipt) && (!checkReview || !await checkReview()))
        return failed("Bilan, alertes ou environnement modifiés. Publication suspendue.");
      const base = await api("/v13/deployments/"+run.productionId);
      const latest = await api("/v9/projects/"+scope.projectId);
      if (base.id!==run.productionId || base.projectId!==scope.projectId || base.readyState!=="READY" ||
          base.target!=="production" || base.deletedAt || latest.id!==scope.projectId || latest.accountId!==scope.teamId ||
          latest.targets?.production?.id!==run.productionId || latest.nodeVersion!==project.nodeVersion ||
          (!run.archiveTree && (base.gitSource?.sha!==run.commit || base.meta?.githubCommitSha!==run.commit)) ||
          (run.archiveTree && (await archiveTree(api,run.productionId)).tree!==run.archiveTree))
        return failed("La production de retour, ses sources ou son environnement ne sont plus confirmés.");
      await api("/v10/projects/" + scope.projectId + "/promote/" + id, "POST", {});
      return { ...next, ...evidence, ...checks, state: "building", message: "Combinaison validée. Promotion demandée à Vercel." };
    }
    if (currentId === id && promoted) {
      const after = scope.vigieProjectId && await projectDatabaseCheck(scope.vigieProjectId, "after", id, http);
      const checks = after ? { databaseChecks: [...run.databaseChecks ?? [], after] } : {};
      if (after && after.status === "blocked") return { ...next, ...evidence, ...checks, url, state: "failed", stopPhase: "after", message: after.message };
      return { ...next, ...evidence, ...checks, url, state: "ready",
        message: verified ? "Mise à jour publiée par Vercel." : "Déploiement publié par Vercel. Mise à jour des dépendances non confirmée dans le journal." };
    }
    if ((currentId === run.productionId || currentId === id) && detail.readySubstate !== "STAGED" && Date.now() - (detail.readyStateAt ?? Date.parse(run.startedAt)) < 300_000)
      return { ...next, state: "building", message: "Build réussi. Publication Vercel en cours de confirmation." };
    return { ...next, ...evidence, url, state: "built", message: "Build réussi. La publication de ce déploiement sur le domaine de production reste non confirmée." };
  }
  let page = "Page injoignable.";
  try {
    const response = await http(url, { redirect: "manual", signal: AbortSignal.timeout(12_000), cache: "no-store" });
    await response.body?.cancel();
    page = response.status === 200 ? "Page accessible." : `Accès à vérifier (HTTP ${response.status}).`;
  } catch { /* The build remains verifiable even when the page cannot be reached. */ }
  return { ...next, state: "ready", message: "Build validé. " + page, url, lockDigest, changes };
}
