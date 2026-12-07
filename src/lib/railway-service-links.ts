import { randomUUID } from "node:crypto";
import { database } from "./db";
import { railwayProductionServices } from "./production-observation";
import type { RailwayProject, RailwayProjectView, RailwayService } from "./railway-types";

type Identity = { projectId: string; serviceId: string; environmentId: string };
type Former = { name: string; domains: string[]; source: string | null };
export type RailwayServiceMove = {
  id: string;
  projectId: string;
  connectionId: string;
  former: Identity & Former;
  next: Identity | null;
};

const schema = `
CREATE TABLE IF NOT EXISTS railway_service_moves (
  id TEXT PRIMARY KEY,
  workspace TEXT NOT NULL DEFAULT 'live' CHECK (workspace = 'live'),
  project_id TEXT NOT NULL,
  connection_id TEXT NOT NULL REFERENCES railway_connections(id) ON DELETE CASCADE,
  former_project_id TEXT NOT NULL,
  former_service_id TEXT NOT NULL,
  former_environment_id TEXT NOT NULL,
  former TEXT NOT NULL,
  captured_at TEXT NOT NULL,
  next_project_id TEXT,
  next_service_id TEXT,
  next_environment_id TEXT,
  confirmed_at TEXT,
  FOREIGN KEY(project_id, workspace) REFERENCES projects(id, workspace) ON DELETE CASCADE,
  UNIQUE(connection_id, former_project_id, former_service_id, former_environment_id),
  UNIQUE(connection_id, next_project_id, next_service_id, next_environment_id),
  CHECK ((next_project_id IS NULL AND next_service_id IS NULL AND next_environment_id IS NULL AND confirmed_at IS NULL)
    OR (next_project_id IS NOT NULL AND next_service_id IS NOT NULL AND next_environment_id IS NOT NULL AND confirmed_at IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS railway_service_moves_project ON railway_service_moves(project_id);`;

export async function railwayMoveStorage() {
  const db = database();
  await db.initialize(schema);
  return db;
}

type Row = {
  id: string; project_id: string; connection_id: string;
  former_project_id: string; former_service_id: string; former_environment_id: string; former: string;
  next_project_id: string | null; next_service_id: string | null; next_environment_id: string | null;
};

export async function readRailwayMoves(projectId?: string): Promise<RailwayServiceMove[]> {
  const db = await railwayMoveStorage();
  const rows = await db.prepare("SELECT * FROM railway_service_moves" + (projectId ? " WHERE project_id=?" : ""))
    .all(...(projectId ? [projectId] : [])) as Row[];
  return rows.map(row => ({
    id: row.id, projectId: row.project_id, connectionId: row.connection_id,
    former: { ...JSON.parse(row.former) as Former, projectId: row.former_project_id, serviceId: row.former_service_id, environmentId: row.former_environment_id },
    next: row.next_project_id && row.next_service_id && row.next_environment_id
      ? { projectId: row.next_project_id, serviceId: row.next_service_id, environmentId: row.next_environment_id } : null,
  }));
}

export function railwayServiceSource(service: RailwayService) {
  const active = service.activeDeployments.filter(item => item.status === "SUCCESS");
  if (!active.length) return null;
  const identities = active.map(({ evidence }) => {
    if (service.image && evidence?.imageDigest && /^sha256:[a-f0-9]{64}$/i.test(evidence.imageDigest))
      return JSON.stringify(["image", service.image.split("@")[0], evidence.imageDigest]);
    const root = (service.rootDirectory || "").replace(/^\/+|\/+$/g, "");
    if (service.repository && evidence?.repository?.toLowerCase() === service.repository.toLowerCase() && evidence.branch &&
      (evidence.rootDirectory || "").replace(/^\/+|\/+$/g, "") === root)
      return JSON.stringify(["git", service.repository.toLowerCase(), evidence.branch, root]);
    return null;
  });
  return identities.every(identity => identity === identities[0]) ? identities[0] : null;
}

function instanceKey(connectionId: string, projectId: string, serviceId: string, environmentId: string) {
  return [connectionId, projectId, serviceId, environmentId].join(":");
}

export function scopeRailwayProjects(projects: RailwayProjectView[], moves: RailwayServiceMove[]) {
  const retired = new Set<string>(), destinations = new Map<string, string>();
  for (const move of moves) {
    if (!move.next) continue;
    retired.add(instanceKey(move.connectionId, move.former.projectId, move.former.serviceId, move.former.environmentId));
    destinations.set(instanceKey(move.connectionId, move.next.projectId, move.next.serviceId, move.next.environmentId), move.projectId);
  }
  return projects.flatMap(project => {
    const groups = new Map<string | null, RailwayService[]>();
    groups.set(project.projectId, []);
    for (const service of project.services) {
      const key = instanceKey(project.connectionId, project.id, service.id, service.environmentId);
      if (retired.has(key)) continue;
      const owner = destinations.get(key) ?? project.projectId;
      const services = groups.get(owner);
      if (services) services.push(service);
      else groups.set(owner, [service]);
    }
    return [...groups].map(([projectId, services]) => ({
      ...project, projectId, services, projectName: projectId === project.projectId ? project.projectName : null,
      // Project-level actions must remain bound to the project’s original association.
      serviceScope: projectId !== project.projectId,
    }));
  });
}

export async function captureRailwayDepartures(connectionId: string, before: RailwayProjectView[], after: RailwayProject[], observedAt: string) {
  const changes = scopeRailwayProjects(before.filter(project => !project.missingSince), await readRailwayMoves());
  const incoming = new Map(after.map(project => [project.id, project]));
  const db = await railwayMoveStorage();
  for (const source of changes) {
    if (!source.projectId) continue;
    const updated = incoming.get(source.id);
    for (const service of railwayProductionServices(source.services, source.productionEnvironmentId)) {
      if (!service.activeDeployments.some(item => item.status === "SUCCESS")) continue;
      const current = updated?.services.find(item => item.id === service.id && item.environmentId === service.environmentId);
      if (current && service.domains.every(name => current.domains.includes(name))) continue;
      const former: Former = { name: service.name, domains: service.domains, source: railwayServiceSource(service) };
      await db.prepare(`INSERT INTO railway_service_moves(id,project_id,connection_id,former_project_id,former_service_id,former_environment_id,former,captured_at)
        VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(connection_id,former_project_id,former_service_id,former_environment_id) DO NOTHING`)
        .run(randomUUID(), source.projectId, connectionId, source.id, service.id, service.environmentId, JSON.stringify(former), observedAt);
    }
  }
}
