import type { RailwayServiceMove } from "./railway-service-links";
import { z } from "zod";
import { ApiError } from "./http";
import { log, requireProject, save, transaction } from "./db";
import { deploymentObservationIsUsable, railwayProductionServices } from "./production-observation";
import { railwayState, withRailwayCredentials } from "./railway";
import { railwayMoveStorage, railwayServiceSource, readRailwayMoves, scopeRailwayProjects } from "./railway-service-links";
import type { RailwayProjectView } from "./railway-types";
import type { Project } from "./types";
import { inspectPublicProduction } from "./public-production";
import type { ProjectRoutingReport } from "./production-routing";

const id = z.string().uuid();
export const railwayMoveInput = z.object({
  projectId: id, moveId: id, remoteProjectId: id, serviceId: id, environmentId: id,
}).strict();

type MoveInput = z.infer<typeof railwayMoveInput>;
export type RailwayMoveCandidate = Omit<MoveInput, "projectId"> & {
  formerName: string; projectName: string; serviceName: string; url: string | null;
  matchedDomain: string | null;
};

function candidateMoves(moves: RailwayServiceMove[], inventory: RailwayProjectView[], projectId: string): RailwayMoveCandidate[] {
  const scoped = scopeRailwayProjects(inventory, moves);
  return moves.filter(move => !move.next && move.projectId === projectId).flatMap(move => {
    const formerProject = inventory.find(project => project.id === move.former.projectId && project.connectionId === move.connectionId && !project.missingSince);
    if (formerProject?.projectId && formerProject.projectId !== projectId) return [];
    const former = formerProject?.services.find(service => service.id === move.former.serviceId && service.environmentId === move.former.environmentId);
    return scoped.filter(project => project.connectionId === move.connectionId && project.id !== move.former.projectId &&
      (!project.projectId || project.projectId === projectId) && deploymentObservationIsUsable(project)).flatMap(project =>
      railwayProductionServices(project.services, project.productionEnvironmentId).flatMap(service => {
        if (!service.activeDeployments.some(deployment => deployment.status === "SUCCESS")) return [];
        const matchedDomain = move.former.domains.find(domain => service.domains.includes(domain) && !former?.domains.includes(domain)) ?? null;
        const source = move.former.source;
        const stillServed = former && (!move.former.domains.length || move.former.domains.some(domain => former.domains.includes(domain)));
        if (!matchedDomain && (stillServed || !source || source !== railwayServiceSource(service))) return [];
        const domain = matchedDomain ?? service.domains[0];
        return [{
          moveId: move.id, formerName: move.former.name, remoteProjectId: project.id, projectName: project.name,
          serviceId: service.id, serviceName: service.name, environmentId: service.environmentId,
          url: domain ? "https://" + domain : null, matchedDomain,
        }];
      }),
    );
  });
}

export async function listRailwayMoveCandidates(projectId: string) {
  if (!(await readRailwayMoves(projectId)).some(move => !move.next)) return [];
  const [inventory, moves] = await Promise.all([railwayState({ includeDisplayLabels: false }), readRailwayMoves()]);
  return candidateMoves(moves, inventory.projects, projectId);
}

async function applyMove(project: Project, move: RailwayServiceMove, candidate: RailwayMoveCandidate, destination: RailwayProjectView) {
  const db = await railwayMoveStorage();
  await transaction(async () => {
    const current = await requireProject(project.id, "live");
    if (current.lifecycle !== "active" || current.url !== project.url) throw new ApiError("La fiche a changé. Rechargez les suggestions Railway.", 409);
    const inventory = (await railwayState({ includeDisplayLabels: false })).projects;
    const unchanged = candidateMoves(await readRailwayMoves(), inventory, project.id).some(item =>
      item.moveId === candidate.moveId && item.remoteProjectId === candidate.remoteProjectId && item.serviceId === candidate.serviceId &&
      item.environmentId === candidate.environmentId && item.matchedDomain === candidate.matchedDomain && item.url === candidate.url);
    if (!unchanged) throw new ApiError("Ce bloc Railway n’est plus un remplaçant possible.", 409);
    const at = new Date().toISOString();
    const result = await db.prepare(`UPDATE railway_service_moves SET
      next_project_id=?,next_service_id=?,next_environment_id=?,confirmed_at=?
      WHERE id=? AND project_id=? AND next_service_id IS NULL
      AND EXISTS(SELECT 1 FROM railway_projects WHERE connection_id=? AND remote_id=? AND observed_at=?
        AND missing_since IS NULL AND (project_id IS NULL OR project_id=?))
      AND NOT EXISTS(SELECT 1 FROM railway_service_moves AS other WHERE other.connection_id=? AND other.next_project_id=?
        AND other.next_service_id=? AND other.next_environment_id=?)`)
      .run(candidate.remoteProjectId, candidate.serviceId, candidate.environmentId, at, move.id, project.id,
        move.connectionId, destination.id, destination.observedAt, project.id,
        move.connectionId, candidate.remoteProjectId, candidate.serviceId, candidate.environmentId);
    if (!result.changes) throw new ApiError("Ce rattachement Railway a changé. Rechargez la fiche.", 409);
    if (candidate.url && !candidate.matchedDomain) {
      const currentUrl = URL.parse(current.url), destinationUrl = URL.parse(candidate.url);
      if (currentUrl && destinationUrl && move.former.domains.includes(currentUrl.hostname)) {
        currentUrl.hostname = destinationUrl.hostname;
        await save<Project>("projects", "live", { ...current, url: currentUrl.href, updatedAt: at });
      }
    }
    await log("live", "hosting.production_reassigned", `Railway · ${move.former.name} remplacé par ${candidate.serviceName} dans ${candidate.projectName}.`, project.id);
  });
}

const domainProofSchema = z.object({ data: z.object({ domains: z.object({
  serviceDomains: z.array(z.object({ id: z.string().min(1), domain: z.string() })),
  customDomains: z.array(z.object({
    id: z.string().min(1), domain: z.string(), status: z.object({
      certificateStatus: z.string(), dnsRecords: z.array(z.object({ status: z.string() })),
    }).nullable(),
  })),
}) }), errors: z.array(z.unknown()).optional() });

const domainQuery = `query VigieMoveDomain($projectId: String!, $environmentId: String!, $serviceId: String!) {
  domains(projectId: $projectId, environmentId: $environmentId, serviceId: $serviceId) {
    serviceDomains { id domain }
    customDomains { id domain status { certificateStatus dnsRecords { status } } }
  }
}`;

export async function railwayMoveDomainVerified(connectionId: string, candidate: RailwayMoveCandidate, transport: typeof fetch = fetch) {
  if (!candidate.matchedDomain) return false;
  return withRailwayCredentials(connectionId, async token => {
    const response = await transport("https://backboard.railway.com/graphql/v2", {
      method: "POST", redirect: "error", cache: "no-store", signal: AbortSignal.timeout(8_000),
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ query: domainQuery, variables: {
        projectId: candidate.remoteProjectId, serviceId: candidate.serviceId, environmentId: candidate.environmentId,
      } }),
    });
    const parsed = response.ok ? domainProofSchema.safeParse(await response.json()) : null;
    if (!parsed?.success || parsed.data.errors?.length) return false;
    const { customDomains, serviceDomains } = parsed.data.data.domains;
    const name = candidate.matchedDomain!.toLowerCase();
    return serviceDomains.some(domain => domain.domain.toLowerCase() === name) ||
      customDomains.some(domain => domain.domain.toLowerCase() === name && domain.status?.certificateStatus === "ISSUED" &&
        domain.status.dnsRecords.length > 0 && domain.status.dnsRecords.every(record => record.status === "VALID"));
  });
}

export async function confirmRailwayServiceMove(raw: unknown, inspect = inspectPublicProduction) {
  const input = railwayMoveInput.parse(raw);
  const [project, inventory, moves] = await Promise.all([
    requireProject(input.projectId, "live"), railwayState({ includeDisplayLabels: false }), readRailwayMoves(),
  ]);
  const candidate = candidateMoves(moves, inventory.projects, project.id).find(item =>
    item.moveId === input.moveId && item.remoteProjectId === input.remoteProjectId &&
    item.serviceId === input.serviceId && item.environmentId === input.environmentId);
  const move = moves.find(item => item.id === input.moveId && item.projectId === project.id);
  const destination = inventory.projects.find(item => item.id === input.remoteProjectId && item.connectionId === move?.connectionId);
  if (!candidate || !move || !destination) throw new ApiError("Ce bloc Railway n’est plus un remplaçant possible.", 409);
  if (candidate.url) {
    const publicSite = await inspect(candidate.url);
    // API roots can return 404 by design. Manual approval still requires the live Railway deployment
    // and a response from Railway. A 404 is insufficient for automatic reassociation.
    if (publicSite.provider !== "railway" || publicSite.status === undefined || publicSite.status >= 500)
      throw new ApiError("La nouvelle adresse Railway ne répond pas de façon vérifiable.", 409);
  }
  await applyMove(project, move, candidate, destination);
}

export async function reconcileRailwayServiceMove(project: Project, report: ProjectRoutingReport, verifyDomain = railwayMoveDomainVerified) {
  if (report.provider !== "railway" || report.status !== "changed" || report.availability !== "available" ||
      report.observations < 2 || report.candidates.length !== 1) return;
  const [inventory, moves] = await Promise.all([railwayState({ includeDisplayLabels: false }), readRailwayMoves()]);
  const candidates = candidateMoves(moves, inventory.projects, project.id).filter(candidate =>
    candidate.matchedDomain === report.host && candidate.serviceId === report.candidates[0].id);
  if (candidates.length !== 1) return;
  const candidate = candidates[0], move = moves.find(item => item.id === candidate.moveId)!;
  const destination = inventory.projects.find(item => item.id === candidate.remoteProjectId && item.connectionId === move.connectionId);
  if (!destination || !await verifyDomain(move.connectionId, candidate).catch(() => false)) return;
  await applyMove(project, move, candidate, destination);
}
