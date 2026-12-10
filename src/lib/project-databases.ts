import { randomUUID } from "node:crypto";
import { z } from "zod";
import { log, requireProject, transaction } from "./db";
import { readCatalogReports } from "./hosting-storage";
import { ApiError } from "./http";
import { databaseTargets, type DatabaseOption, type DatabaseProvider, type ProjectDatabaseBlock } from "./project-database-catalog";
import { database } from "./storage";
import type { Workspace } from "./types";

const provider = z.enum(["supabase", "neon", "railway-postgres", "convex", "postgres", "other"]);
const input = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("monitored"), targetId: z.string().max(120) }).strict(),
  z.object({ kind: z.literal("new"), provider, name: z.string().trim().min(1).max(100),
    reference: z.string().trim().max(100).regex(/^[\w.-]*$/, "Utilisez une référence sans URL ni identifiants.").optional() }).strict(),
]);
type Link = { id: string; provider: DatabaseProvider; label: string; reference: string | null; target_id: string | null };

async function storage() {
  const db = database();
  await db.initialize(`CREATE TABLE IF NOT EXISTS project_database_links (
    id TEXT PRIMARY KEY, project_id TEXT NOT NULL, workspace TEXT NOT NULL, provider TEXT NOT NULL, label TEXT NOT NULL,
    reference TEXT, identity TEXT NOT NULL, target_id TEXT,
    FOREIGN KEY(project_id,workspace) REFERENCES projects(id,workspace) ON DELETE CASCADE,
    UNIQUE(project_id,workspace,provider,identity)
  );`);
  return db;
}

async function projectLinks(projectId: string, workspace: Workspace) {
  return await (await storage()).prepare(
    "SELECT id,provider,label,reference,target_id FROM project_database_links WHERE project_id=? AND workspace=? ORDER BY label,id",
  ).all(projectId, workspace) as Link[];
}

export async function activeDatabaseLinkTargets() {
  const rows = await (await storage()).prepare(`SELECT DISTINCT link.target_id FROM project_database_links link
    JOIN projects p ON p.id=link.project_id AND p.workspace=link.workspace
    WHERE link.workspace='live' AND link.target_id IS NOT NULL AND json_extract(p.data,'$.lifecycle')='active'`).all() as { target_id: string }[];
  return new Set(rows.map(row => row.target_id));
}

export async function projectDatabaseBlocks(projectId: string, workspace: Workspace): Promise<ProjectDatabaseBlock[]> {
  const links = await projectLinks(projectId, workspace);
  const monitored = workspace === "live" ? databaseTargets.filter(target =>
    target.owners.includes(projectId) || links.some(link => link.target_id === target.id)) : [];
  const reports = await readCatalogReports<unknown>(monitored.map(target => target.cacheKey))
    .catch(() => new Map<string, unknown>());
  const blocks = monitored.map(target => ({
    id: target.id, provider: target.provider, name: target.name, reference: target.reference, monitored: true,
    report: reports.get(target.cacheKey) ?? null, linkId: links.find(link => link.target_id === target.id)?.id,
  }) as ProjectDatabaseBlock);
  for (const link of links) {
    if (monitored.some(target => target.id === link.target_id)) continue;
    blocks.push({ id: link.id, linkId: link.id, provider: link.provider, name: link.label, reference: link.reference, monitored: false });
  }
  return blocks;
}

export async function availableProjectDatabases(projectId: string, workspace: Workspace): Promise<DatabaseOption[]> {
  await requireProject(projectId, workspace);
  if (workspace !== "live") return [];
  const links = await projectLinks(projectId, workspace);
  return databaseTargets.filter(target => !target.owners.includes(projectId) && !links.some(link => link.target_id === target.id))
    .map(({ id, provider, name, reference }) => ({ id, provider, name, reference }));
}

export async function addProjectDatabase(projectId: string, workspace: Workspace, data: unknown) {
  const request = input.parse(data);
  return transaction(async () => {
    const project = await requireProject(projectId, workspace);
    if (project.lifecycle !== "active") throw new ApiError("Réactivez le projet avant d’ajouter une base.", 409);
    const target = request.kind === "monitored" && workspace === "live"
      ? databaseTargets.find(candidate => candidate.id === request.targetId)
      : request.kind === "new" && request.reference && workspace === "live"
        ? databaseTargets.find(candidate => candidate.provider === request.provider && candidate.reference === request.reference)
        : undefined;
    if (request.kind === "monitored" && !target) throw new ApiError("Cette base surveillée est introuvable.", 404);
    if (target?.owners.includes(projectId)) return { added: false };
    const details = target ?? (request.kind === "new" ? request : null);
    if (!details) throw new ApiError("Base introuvable.", 404);
    const reference = details.reference || null;
    const identity = (reference || details.name).normalize("NFKC").toLowerCase();
    const db = await storage();
    const result = await db.prepare(`INSERT INTO project_database_links (id,project_id,workspace,provider,label,reference,identity,target_id)
      VALUES (?,?,?,?,?,?,?,?) ON CONFLICT(project_id,workspace,provider,identity) DO UPDATE SET target_id=excluded.target_id
      WHERE project_database_links.target_id IS NULL AND excluded.target_id IS NOT NULL`)
      .run(randomUUID(), projectId, workspace, details.provider, details.name, reference, identity, target?.id ?? null);
    if (result.changes) await log(workspace, "database.linked", `Base « ${details.name} » ajoutée.`, projectId);
    return { added: result.changes > 0 };
  });
}

export async function removeProjectDatabase(projectId: string, workspace: Workspace, id: string) {
  return transaction(async () => {
    await requireProject(projectId, workspace);
    const result = await (await storage()).prepare("DELETE FROM project_database_links WHERE id=? AND project_id=? AND workspace=?")
      .run(id, projectId, workspace);
    if (result.changes) await log(workspace, "database.unlinked", "Base retirée du projet.", projectId);
    return { removed: result.changes > 0 };
  });
}
