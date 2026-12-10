import { z } from "zod";
import { ApiError } from "../http";
import { postgresPool } from "../storage";
import { withVercelCredentials } from "../vercel";
import { installedDeployment } from "../vercel-installed-packages";
import type { NextInstalledTarget } from "../vercel-installed-targets";

export type InstalledVercelApi = (path: string, method?: "GET" | "POST", body?: unknown) => Promise<any>;
const deploymentId = installedDeployment.shape.deploymentId;
const projectSchema = z.object({
  id: installedDeployment.shape.projectId, name: z.string().regex(/^[a-z0-9][a-z0-9-]+$/),
  rootDirectory: z.string().nullish(), installCommand: z.string().nullish(), buildCommand: z.string().nullish(),
  link: z.object({ type: z.literal("github"), org: z.string(), repo: z.string(), repoId: z.coerce.number(),
    productionBranch: z.string().min(1) }),
  targets: z.object({ production: z.object({ id: deploymentId }) }),
});
const settings = z.object({
  installCommand: z.string().nullish(), buildCommand: z.string().nullish(), rootDirectory: z.string().nullish(),
  framework: z.string().nullish(), nodeVersion: z.string().nullish(),
});
const deploymentSchema = z.object({
  id: deploymentId, projectId: installedDeployment.shape.projectId, target: z.enum(["production", "preview"]).nullish(),
  readyState: z.string(), readySubstate: z.string().nullish(),
  gitSource: z.object({ type: z.literal("github"), sha: installedDeployment.shape.commit, repoId: z.coerce.number(),
    ref: z.string().optional() }), projectSettings: settings.optional(),
});
export async function nextInstalledApi(target: NextInstalledTarget, callback: (api: InstalledVercelApi) => Promise<void>) {
  const { rows } = await postgresPool().query(`SELECT v.connection_id FROM vercel_projects v JOIN projects p ON p.id=v.project_id
    WHERE p.workspace='live' AND p.data::jsonb->>'lifecycle'='active' AND p.id=$1 AND v.remote_id=$2 AND v.missing_since IS NULL`,
    [target.projectId, target.remoteId]);
  if (rows.length !== 1) throw new ApiError("Rattachement Vercel non confirmé.", 409);
  return withVercelCredentials(rows[0].connection_id, (token, teamId) => callback(async (path: string, method: "GET" | "POST" = "GET", body?: unknown) => {
    const url = new URL(path, "https://api.vercel.com");
    if (url.origin !== "https://api.vercel.com") throw new ApiError("API Vercel hors périmètre.", 409);
    url.searchParams.set("teamId", teamId);
    const response = await fetch(url, { method, headers: { Authorization: "Bearer " + token,
      ...(body !== undefined ? { "Content-Type": "application/json" } : {}) }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      redirect: "error", signal: AbortSignal.timeout(20_000) });
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      throw new ApiError("Opération Vercel non confirmée.", response.status);
    }
    const payload = await response.text();
    return payload ? JSON.parse(payload) : null;
  }));
}

export async function nextInstalledProject(target: NextInstalledTarget, api: InstalledVercelApi) {
  const p = projectSchema.parse(await api("/v9/projects/" + target.remoteId));
  if (p.id !== target.remoteId || p.link.repoId !== target.repoId ||
      (p.link.org + "/" + p.link.repo).toLowerCase() !== target.repository.toLowerCase()) {
    throw new ApiError("Dépôt Vercel hors périmètre.", 409);
  }
  return p;
}

export async function nextInstalledDeployment(target: NextInstalledTarget, api: InstalledVercelApi, id: string) {
  const d = deploymentSchema.parse(await api("/v13/deployments/" + deploymentId.parse(id)));
  if (d.id !== id || d.projectId !== target.remoteId || d.gitSource.repoId !== target.repoId) {
    throw new ApiError("Déploiement Vercel hors périmètre.", 409);
  }
  return d;
}

export async function nextInstalledProduction(target: NextInstalledTarget, api: InstalledVercelApi) {
  const project = await nextInstalledProject(target, api);
  const d = await nextInstalledDeployment(target, api, project.targets.production.id);
  if (d.target !== "production" || d.readyState !== "READY" || d.readySubstate === "STAGED") {
    throw new ApiError("Déploiement de production Vercel en attente.", 409);
  }
  return { project, deployment: d, expected: { projectId: d.projectId, deploymentId: d.id, commit: d.gitSource.sha } };
}

export const nextInstalledLogs = (api: InstalledVercelApi, id: string) =>
  api("/v3/deployments/" + deploymentId.parse(id) + "/events?direction=forward&limit=1000&builds=1");
