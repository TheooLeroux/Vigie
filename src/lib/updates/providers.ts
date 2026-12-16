import { createHash } from "node:crypto";
import { lookup } from "node:dns/promises";
import { readFile } from "node:fs/promises";
import { request as httpsRequest } from "node:https";
import { join } from "node:path";
import { ApiError } from "../http";
import { TemporaryReadError, temporaryReadDelay } from "../api-error";
import { withVercelCredentials } from "../vercel";
import { withRailwayCredentials } from "../railway";
import { publicAddress } from "../connectors/wordpress-observer";
import { githubRepository, deploymentEvidence } from "../connectors/railway-evidence";
import { sourceRoot } from "./targets";
import { runCommand } from "./process";
import type { UpdateTarget } from "./types";

export function vercelUpdateRequest(target: UpdateTarget, path: string, method = "GET", input?: unknown, transport: typeof fetch = fetch) {
  return vercelConnectionRequest(target.connectionId, path, method, input, transport);
}
export async function vercelConnectionRequest(connectionId: string, path: string, method = "GET", input?: unknown, transport: typeof fetch = fetch) {
  return withVercelCredentials(connectionId, async (token, teamId) => {
    const url = new URL(`https://api.vercel.com${path}`);
    url.searchParams.set("teamId", teamId);
    const response = await transport(url, { method, headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, ...(input ? { body: JSON.stringify(input) } : {}), redirect: "error", signal: AbortSignal.timeout(30_000) });
    const delay = temporaryReadDelay(response);
    if (method === "GET" && delay !== undefined)
      throw new TemporaryReadError(`Lecture Vercel temporairement indisponible (HTTP ${response.status}).`, 502, delay);
    if (!response.ok) throw new ApiError(`Vercel refuse l’opération (${response.status}). Vérifiez l’accès au projet.`, 502);
    return response.json();
  });
}
export function railwayUpdateRequest(target: UpdateTarget, query: string, variables: unknown, transport: typeof fetch = fetch) {
  return railwayConnectionRequest(target.connectionId, query, variables, transport);
}
export async function railwayConnectionRequest(connectionId: string, query: string, variables: unknown, transport: typeof fetch = fetch) {
  return withRailwayCredentials(connectionId, async token => {
    const response = await transport("https://backboard.railway.com/graphql/v2", { method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, body: JSON.stringify({ query, variables }), redirect: "error", signal: AbortSignal.timeout(30_000) });
    const delay = temporaryReadDelay(response);
    if (/^\s*query\b/.test(query) && delay !== undefined)
      throw new TemporaryReadError(`Lecture Railway temporairement indisponible (HTTP ${response.status}).`, 502, delay);
    if (!response.ok) throw new ApiError(`Railway refuse l’opération (${response.status}). Vérifiez l’accès au service.`, 502);
    const data = await response.json();
    if (data.errors || !data.data) throw new ApiError("Railway n’a pas confirmé l’opération demandée.", 502);
    return data.data;
  });
}
const railwayInstanceQuery = `query UpdateInstance($serviceId:String!,$environmentId:String!){service(id:$serviceId){projectId} serviceInstance(serviceId:$serviceId,environmentId:$environmentId){rootDirectory builder cronSchedule nextCronRunAt source{repo image} latestDeployment{id status meta} activeDeployments{id status meta instances{id status}}}}`;
export async function readRailwayInstance(target: Pick<UpdateTarget, "connectionId" | "remoteId" | "environmentId">) {
  return railwayConnectionRequest(target.connectionId, railwayInstanceQuery, { serviceId: target.remoteId, environmentId: target.environmentId });
}
export const railwayDeploymentInstancesQuery = `query NodeInstances($id:String!){deployment(id:$id){id status instances{id status}}}`;
export function readRailwayDeploymentInstances(target: Pick<UpdateTarget, "connectionId">, id: string) {
  return railwayConnectionRequest(target.connectionId, railwayDeploymentInstancesQuery, { id });
}
export async function currentSourceDeployment(target: UpdateTarget): Promise<string | null> {
  if (target.provider === "vercel") {
    const project = await vercelUpdateRequest(target, `/v9/projects/${target.remoteId}`);
    if (project.link || sourceRoot(project.rootDirectory) !== target.root) throw new ApiError("La source du projet Vercel a changé. Synchronisez sa fiche.");
    return project.targets?.production?.id || null;
  }
  const instance = (await readRailwayInstance(target)).serviceInstance;
  if (instance.source?.repo || instance.source?.image || sourceRoot(instance.rootDirectory) !== target.root) throw new ApiError("La source du service Railway a changé. Synchronisez sa fiche.");
  return instance.activeDeployments?.[0]?.id || null;
}
export function verifyRailwayBuilder(configured: string, deployed: unknown, sourceDockerfile?: boolean) {
  if (typeof deployed !== "string") return; // Older deployments omit the build recipe.
  // Railpack may intentionally auto-detect a Dockerfile that the update also builds.
  if (configured === "RAILPACK" && deployed === "DOCKERFILE" && sourceDockerfile !== false) return;
  if (configured !== deployed) {
    const actual = ["NIXPACKS","DOCKERFILE","RAILPACK"].includes(deployed) ? deployed : "non reconnu";
    const selected = ["NIXPACKS","DOCKERFILE","RAILPACK"].includes(configured) ? configured : "non reconnu";
    throw new ApiError("Hébergement · Constructeur Railway configuré "+selected+", constructeur actif "+actual+". Vérifiez la recette du déploiement avant les tests.",409);
  }
}

export async function providerPreflight(target: UpdateTarget, nodeVersion: string, readers = { instance: readRailwayInstance, railway: railwayUpdateRequest, vercel: vercelUpdateRequest },
  observeRailpack?: (evidence: ReturnType<typeof deploymentEvidence>) => void, previousArchive?: string) {
  if (target.provider === "vercel") {
    const remote = await readers.vercel(target, `/v9/projects/${target.remoteId}`);
    if (remote.latestDeployments?.some((deployment: any) => deployment.target === "production" && ["QUEUED", "INITIALIZING", "BUILDING"].includes(deployment.readyState || deployment.state))) throw new ApiError("Vercel déploie déjà ce projet. Attendez la fin de son déploiement.");
    const repository = remote.link?.type === "github" ? `${remote.link.org}/${remote.link.repo}` : null;
    if (repository !== target.repository || sourceRoot(remote.rootDirectory) !== target.root || (target.repository && remote.link?.productionBranch && remote.link.productionBranch !== target.branch)) throw new ApiError("La source Vercel a changé. Synchronisez le projet avant de recommencer.");
    if (remote.commandForIgnoringBuildStep || remote.installCommand || remote.buildCommand) throw new ApiError("Les commandes de construction personnalisées demandent une validation dédiée.");
    return remote.targets?.production?.id as string | undefined;
  }
  const data = await readers.instance(target), instance = data.serviceInstance;
  if (target.builder && target.builder !== instance.builder) throw new ApiError("Le mode de construction Railway a changé. Synchronisez sa fiche.");
  if (instance.latestDeployment && ["INITIALIZING", "QUEUED", "BUILDING", "DEPLOYING", "WAITING"].includes(instance.latestDeployment.status)) throw new ApiError("Railway déploie déjà ce service. Attendez la fin de son déploiement.");
  if (githubRepository(instance.source?.repo) !== target.repository || instance.source?.image || sourceRoot(instance.rootDirectory) !== target.root || !["RAILPACK", "DOCKERFILE"].includes(instance.builder)) throw new ApiError("La source Railway a changé. Synchronisez le projet avant de recommencer.");
  verifyRailwayBuilder(instance.builder,instance.activeDeployments?.[0]?.meta?.serviceManifest?.build?.builder);
  const evidence = deploymentEvidence(instance.activeDeployments?.[0]?.meta);
  const archiveActive = !!previousArchive && instance.activeDeployments?.length === 1 && instance.activeDeployments[0].id === previousArchive;
  if (target.mode === "git" && !archiveActive && evidence?.branch !== target.branch) throw new ApiError("La branche Railway n’est pas confirmée. Synchronisez le projet avant de recommencer.");
  const variables = await readers.railway(target, `query UpdateVariables($projectId:String!,$serviceId:String!,$environmentId:String!){variables(projectId:$projectId,serviceId:$serviceId,environmentId:$environmentId)}`, { projectId: data.service.projectId, serviceId: target.remoteId, environmentId: target.environmentId });
  if (Object.keys(variables.variables).some(name => /^(RAILPACK_.*COMMAND|NIXPACKS_|RAILPACK_PACKAGES)/.test(name))) throw new ApiError("Railway utilise une construction personnalisée qui doit être vérifiée.");
  if (variables.variables.RAILWAY_DOCKERFILE_PATH && variables.variables.RAILWAY_DOCKERFILE_PATH !== "Dockerfile") throw new ApiError("Le chemin Dockerfile personnalisé de Railway nécessite une validation dédiée.");
  if (variables.variables.RAILPACK_NODE_VERSION && variables.variables.RAILPACK_NODE_VERSION !== nodeVersion) throw new ApiError(`Une variable Railway impose une autre version ou une plage Node imprécise. Elle doit imposer exactement ${nodeVersion}, ou être retirée pour utiliser la version exacte des sources.`);
  if (instance.builder === "RAILPACK" && !Object.keys(variables.variables).some(name => /^RAILPACK_|^MISE_|^RAILWAY_DOCKERFILE_PATH$/.test(name) && name !== "RAILPACK_NODE_VERSION")) observeRailpack?.(evidence);
  return instance.activeDeployments?.[0]?.id as string | undefined;
}
export async function requireRecoveryDeployment(target:UpdateTarget, previous:string|undefined,
  readers={instance:readRailwayInstance,vercel:vercelUpdateRequest}) {
  if (!previous) throw new ApiError("Aucun déploiement de retour confirmé.",409);
  if (target.provider==="vercel") {
    const base=await readers.vercel(target,"/v13/deployments/"+encodeURIComponent(previous));
    const project=await readers.vercel(target,"/v9/projects/"+target.remoteId);
    if (base.id!==previous || base.projectId!==target.remoteId || base.deletedAt || base.target!=="production" ||
        base.readyState!=="READY" || project.id!==target.remoteId || project.targets?.production?.id!==previous)
      throw new ApiError("La production Vercel à conserver pour un retour n’est plus disponible.",409);
    return;
  }
  const {serviceInstance:instance}=await readers.instance(target);
  const active=instance.activeDeployments?.[0];
  if (instance.activeDeployments?.length!==1 || active?.id!==previous || active.status!=="SUCCESS" ||
      !active.instances?.length || active.instances.some((i:{status:string})=>i.status!=="RUNNING") ||
      instance.latestDeployment?.id!==previous || instance.latestDeployment.status!=="SUCCESS")
    throw new ApiError("Le déploiement Railway de retour ou ses instances ne sont plus confirmés.",409);
}
export async function deployVercelArchive(target: UpdateTarget, folder: string, names: string[], nodeVersion: string, runId: string, installCommand?: string) {
  const files = [];
  for (const name of names) {
    const data = await readFile(join(folder, name)), sha = createHash("sha1").update(data).digest("hex");
    await withVercelCredentials(target.connectionId, async (token, teamId) => {
      const response = await fetch(`https://api.vercel.com/v2/files?teamId=${encodeURIComponent(teamId)}`, { method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/octet-stream", "Content-Length": String(data.length), "x-vercel-digest": sha }, body: data, redirect: "error", signal: AbortSignal.timeout(30_000) });
      if (!response.ok) throw new ApiError("Vercel n’a pas accepté les sources actualisées.", 502);
    });
    files.push({ file: name, sha, size: data.length });
  }
  const result = await vercelUpdateRequest(target, "/v13/deployments", "POST", { project: target.remoteId, name: target.name, files, target: "production", projectSettings: { nodeVersion: `${nodeVersion.split(".")[0]}.x`, rootDirectory: target.root || null, ...(installCommand && { installCommand }) }, meta: { vigieUpdate: runId } });
  return result.id as string;
}
export async function deployRailwayArchive(target: UpdateTarget, folder: string, runId: string) {
  const data = await readRailwayInstance(target);
  return withRailwayCredentials(target.connectionId, async token => {
    const output = await runCommand("railway", ["up", folder, "--path-as-root", "--no-gitignore", "--project", data.service.projectId, "--environment", target.environmentId!, "--service", target.remoteId, "--detach", "--message", `vigie-update-${runId}`, "--json"], { cwd: folder, env: { NODE_ENV: "production", PATH: process.env.PATH, HOME: process.env.HOME, RAILWAY_API_TOKEN: token, CI: "true" }, timeout: 180_000 });
    const result = output.split(/\r?\n/).filter(Boolean).map(line => { try { return JSON.parse(line); } catch { return {}; } }).find(item => /^[a-f0-9-]{36}$/.test(item.deploymentId));
    if (!result) throw new ApiError("Railway n’a pas renvoyé l’identifiant du nouveau déploiement.", 502);
    return result.deploymentId as string;
  });
}
export class DeploymentFailed extends ApiError {}
export async function findSubmittedArchive(target: UpdateTarget, runId: string): Promise<string | undefined> {
  if (target.provider === "railway") {
    const { serviceInstance } = await readRailwayInstance(target);
    return [serviceInstance.latestDeployment, ...(serviceInstance.activeDeployments || [])]
      .find(d => d?.meta?.cliMessage === "vigie-update-" + runId)?.id;
  }
  const data = await vercelUpdateRequest(target, "/v6/deployments?projectId=" + encodeURIComponent(target.remoteId) + "&limit=30");
  const match = data.deployments.find((d: { target: string; meta?: { vigieUpdate?: string } }) =>
    d.target === "production" && d.meta?.vigieUpdate === runId);
  return match?.uid || match?.id;
}
export async function waitForDeployment(target: UpdateTarget, reference: { commit?: string; deploymentId?: string; runId: string; previousDeploymentId?: string }, update: (id: string) => Promise<void>, pause = (milliseconds: number) => new Promise(resolve => setTimeout(resolve, milliseconds))) {
  for (let attempt = 0; attempt < 80; attempt++) {
    if (target.provider === "vercel") {
      const data = await vercelUpdateRequest(target, `/v6/deployments?projectId=${encodeURIComponent(target.remoteId)}&limit=30`);
      const deployment = data.deployments.find((item: any) => item.target === "production" && (reference.deploymentId ? item.uid === reference.deploymentId || item.id === reference.deploymentId : reference.commit && item.meta?.githubCommitSha === reference.commit));
      if (deployment) {
        const id = deployment.uid || deployment.id;
        await update(id);
        if (["ERROR", "CANCELED"].includes(deployment.state)) throw new DeploymentFailed("La construction Vercel a échoué. Le précédent déploiement reste consultable.");
        if (deployment.state === "READY") {
          const project = await vercelUpdateRequest(target, `/v9/projects/${target.remoteId}`);
          if (project.targets?.production?.id === id) return id as string;
        }
      }
    } else {
      const instance = (await readRailwayInstance(target)).serviceInstance;
      const candidates = [instance.latestDeployment, ...(instance.activeDeployments || [])].filter(Boolean);
      const deployment = candidates.find((item: any) => reference.deploymentId ? item.id === reference.deploymentId : reference.commit && deploymentEvidence(item.meta)?.commit === reference.commit);
      if (deployment) {
        await update(deployment.id);
        if (["FAILED", "CRASHED", "REMOVED", "SKIPPED"].includes(deployment.status)) throw new DeploymentFailed("Le nouveau déploiement Railway n’est pas opérationnel.");
        if (deployment.status === "SUCCESS" && instance.activeDeployments.length === 1 && instance.activeDeployments[0].id === deployment.id) return deployment.id as string;
      }
    }
    await pause(15_000);
  }
  throw new ApiError("Le déploiement n’est pas confirmé dans le délai prévu. Vérifiez son état chez l’hébergeur avant de relancer.", 504);
}
export async function checkPublicSite(value: string, depth = 0): Promise<void> {
  const url = URL.parse(value);
  if (!url || url.protocol !== "https:" || url.username || url.password || (url.port && url.port !== "443") || url.hash || depth > 3) throw new ApiError("Le contrôle du site exige une URL HTTPS publique.");
  const addresses = await lookup(url.hostname, { all: true });
  if (!addresses.length || addresses.some(item => !publicAddress(item.address))) throw new ApiError("Le contrôle du site refuse les adresses privées.");
  const result = await new Promise<{ status: number; location?: string; content: string }>((resolveResult, reject) => {
    const address = addresses[0];
    const request = httpsRequest({ hostname: address.address, family: address.family, servername: url.hostname, port: 443, path: url.pathname + url.search, method: "GET", headers: { Host: url.hostname, "User-Agent": "Vigie-update-check/1.0", "Cache-Control": "no-cache" }, signal: AbortSignal.timeout(30_000) }, response => {
      let content = "", size = 0;
      response.on("data", chunk => { size += chunk.length; if (size < 300_000) content += chunk.toString(); });
      response.on("error", reject);
      response.on("end", () => resolveResult({ status: response.statusCode || 502, location: response.headers.location, content }));
    });
    request.on("error", () => reject(new ApiError("Le site ne répond pas correctement au contrôle HTTPS.", 502)));
    request.end();
  });
  if ([301, 302, 303, 307, 308].includes(result.status) && result.location) {
    const next = URL.parse(result.location, url);
    if (!next) throw new ApiError("Le site a renvoyé une redirection invalide.", 502);
    return checkPublicSite(next.href, depth + 1);
  }
  if ([401, 403].includes(result.status)) throw new ApiError("Le contrôle vise une page protégée. Configurez une URL de santé publique chez l’hébergeur (par exemple /healthz), sans désactiver l’authentification.", 502);
  if (result.status !== 200 || /There has been a critical error|Il y a eu une erreur critique|Fatal error:/.test(result.content)) throw new ApiError(`Le contrôle du site échoue (HTTP ${result.status}). Une vérification est nécessaire.`, 502);
}
