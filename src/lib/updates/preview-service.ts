import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { database, requireProject, list } from "../db";
import { ApiError } from "../api-error";
import { readProjectObservationBatch } from "../project-observation-batch";
import type { Project } from "../types";
import { vercelState, withVercelCredentials } from "../vercel";
import { confirmedSource, inspectPreview, submitPreview, vercelPreviewApi } from "./preview-provider";
import { previewTargets, type PreviewRun } from "./preview-targets";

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
async function save(key: Key, before: PreviewRun, after: PreviewRun) {
  if (JSON.stringify(before) === JSON.stringify(after)) return after;
  const db = await storage();
  const updated = await db.prepare("UPDATE vercel_preview_runs SET active=?,data=? WHERE project_id=? AND connection_id=? AND remote_id=? AND request_id=? AND data=?")
    .run(after.state === "building" || after.state === "starting" ? 1 : 0, JSON.stringify(after), key.projectId, key.connectionId, key.remoteId, before.requestId, JSON.stringify(before));
  return updated.changes ? after : await current(key);
}
export async function previewStatus(key: Key) {
  const run = await current(key);
  if (!run || run.state === "ready" || run.state === "failed") return run ?? null;
  const state = await vercelState({ includeDisplayLabels: false, projectIds: [key.projectId] });
  const remote = state.projects.find(p => p.connectionId === key.connectionId && p.id === key.remoteId && !p.excluded);
  if (!remote) throw new ApiError("Service Vercel détaché.", 409);
  return withVercelCredentials(key.connectionId, async (token, teamId) => {
    const scope = { teamId, projectId: remote.id, productionId: run.productionId, commit: run.commit };
    const next = await inspectPreview(scope, run, vercelPreviewApi(token, teamId)).catch(error => {
      if (run.previewId && error instanceof ApiError && error.status === 404)
        return { ...run, state: "failed" as const, message: "Vercel ne retrouve plus le déploiement ou son journal." };
      throw error;
    });
    return save(key, run, next);
  });
}
export async function startPreview(key: Key, requestId: string) {
  const project = await requireProject(key.projectId, "live");
  const projects = await list<Project>("projects", "live");
  const observation = (await readProjectObservationBatch([project], projects)).get(key.projectId);
  const target = previewTargets(project, observation?.detail ?? null, observation?.updates ?? null)
    .find(t => t.connectionId === key.connectionId && t.remoteId === key.remoteId);
  if (!target || target.reason) throw new ApiError(target?.reason || "Ce service ne propose pas de préproduction Node.", 409);
  const existing = await current(key);
  if (existing && (existing.requestId === requestId || ["starting", "building"].includes(existing.state))) return previewStatus(key);
  const remote = observation!.detail.vercel!.find(p => p.id === key.remoteId && p.connectionId === key.connectionId)!;
  return withVercelCredentials(key.connectionId, async (token, teamId) => {
    const scope = { teamId, projectId: key.remoteId, productionId: remote.production!.id, commit: remote.production!.commit! };
    const api = vercelPreviewApi(token, teamId);
    const [source, bundle] = await Promise.all([confirmedSource(scope, api), readFile(join(process.cwd(), "generated/vercel-worker.b64"), "utf8")]);
    if (!bundle.length || bundle.length > 60_000) throw new ApiError("Programme de qualification indisponible.", 503);
    const run: PreviewRun = { requestId, startedAt: new Date().toISOString(), productionId: scope.productionId, commit: scope.commit, state: "starting", message: "Création de la préproduction en cours." };
    const db = await storage();
    const claimed = await db.prepare(`INSERT INTO vercel_preview_runs(connection_id,remote_id,project_id,request_id,active,data) VALUES(?,?,?,?,1,?)
      ON CONFLICT(connection_id,remote_id) DO UPDATE SET project_id=excluded.project_id,request_id=excluded.request_id,active=1,data=excluded.data
      WHERE vercel_preview_runs.active=0 AND vercel_preview_runs.request_id<>excluded.request_id OR vercel_preview_runs.project_id<>excluded.project_id`)
      .run(key.connectionId, key.remoteId, key.projectId, requestId, JSON.stringify(run));
    if (!claimed.changes) return current(key);
    let id: string;
    try { id = await submitPreview(scope, source, bundle, requestId, api); }
    catch (error) {
      if (error instanceof ApiError && [400, 401, 403, 404, 422, 429].includes(error.status))
        return save(key, run, { ...run, state: "failed", message: error.message });
      // An interrupted POST may already have reached Vercel. Reconcile by request ID on the next read.
      return run;
    }
    return save(key, run, { ...run, previewId: id, state: "building", message: "Construction en cours sur Vercel." });
  });
}
