import { list, log, transaction } from "./db";
import { pilotAvailabilityKey, pilotOrigin, type PilotAvailability } from "./availability-pilot";
import { projectHostingInstallationsByProject } from "./hosting-discovery";
import { claimHostingObservation, hostingStorage, readCatalogReports } from "./hosting-storage";
import { observationIsFresh, wordpressObservationLifetime } from "./observation-freshness";
import { deploymentObservationIsUsable, publicProviderObservation, railwayProductionServices, vercelProductionPublished } from "./production-observation";
import { inspectPublicProduction, type PublicProduction } from "./public-production";
import { railwayTrackingState } from "./railway";
import { railwayMoveDomainVerified, reconcileRailwayServiceMove } from "./railway-relocations";
import { ApiError } from "./http";
import type { Project } from "./types";
import { mapConcurrent } from "./updates/planning";
import { vercelState } from "./vercel";

type Provider = NonNullable<PublicProduction["provider"]>;
type Assignment = {
  id: string;
  name: string;
  provider: Exclude<Provider, "shopify">;
  projectId: string | null;
  domains: string[];
  ready: boolean;
  remote?: { id: string; connectionId: string; observedAt: string; linkMethod: string | null };
};

export type ProjectRoutingReport = {
  actionsAvailability?: PilotAvailability;
  host: string;
  checkedAt: string;
  availability: "available" | "protected" | "unavailable" | "unknown";
  provider?: Provider;
  status: "confirmed" | "changed" | "ambiguous" | "unknown";
  candidates: Pick<Assignment, "id" | "name" | "provider">[];
  displaced: string[];
  observations: number;
  lastConfirmed: string[];
  lastPublicProvider?: { provider: Provider; checkedAt: string };
  held: string[];
};

const reportKey = (id: string) => "production:routing:1:" + id;

function ownedDomain(name: string) {
  return name.toLowerCase().replace(/\.$/, "");
}

export function productionRouting(project: Pick<Project, "id" | "url">, publicSite: PublicProduction, assignments: Assignment[], checkedAt: string, previous?: ProjectRoutingReport): ProjectRoutingReport | null {
  const url = URL.parse(project.url);
  if (!url || url.protocol !== "https:" || !url.hostname.includes(".") || url.username || url.password) return null;
  const host = ownedDomain(url.hostname);
  const corresponding = assignments.filter(item => item.domains.some(domain => ownedDomain(domain) === host));
  const existing = assignments.filter(item => item.projectId === project.id);
  const matches = corresponding.filter(item => item.ready && item.provider === publicSite.provider);
  const candidates = matches.map(({ id, name, provider }) => ({ id, name, provider }));
  const key = (item: Pick<Assignment, "provider" | "id">) => `${item.provider}:${item.id}`;
  const old = previous?.host === host ? previous : undefined;
  const oldCandidates = new Set(old?.lastConfirmed ?? []);
  const routeMoved = matches.length === 1 && existing.some(item => key(item) !== key(matches[0]) && oldCandidates.has(key(item)));
  let status: ProjectRoutingReport["status"] = "unknown";
  if (matches.length > 1 || matches.some(item => item.projectId && item.projectId !== project.id)) status = "ambiguous";
  else if (matches.length === 1 && matches[0].projectId === project.id && !routeMoved &&
    !corresponding.some(item => item.projectId === project.id && item.provider !== matches[0].provider)) status = "confirmed";
  else if (publicSite.provider === "shopify" && !existing.length && publicSite.status === 200) status = "confirmed";
  else if (publicSite.provider && (matches.length === 1 || corresponding.some(item => item.projectId === project.id && item.provider !== publicSite.provider) ||
    publicSite.provider === "shopify" && existing.length > 0)) status = "changed";
  const code = publicSite.status;
  const availability = code === 401 || code === 403 ? "protected" :
    code === undefined || code >= 300 && code < 400 || code === 429 ? "unknown" :
    code >= 200 && code < 300 ? "available" : "unavailable";
  const linkedMatches = matches.filter(item => item.projectId === project.id);
  const displaced = status === "changed" ? existing.filter(item =>
    item.provider !== publicSite.provider && corresponding.includes(item) ||
    !linkedMatches.some(match => key(match) === key(item)) && oldCandidates.has(key(item)),
  ).map(key).sort() : [];
  const same = old?.status === status && old.provider === publicSite.provider &&
    JSON.stringify(old.displaced ?? []) === JSON.stringify(displaced) &&
    JSON.stringify(old.candidates.map(key).sort()) === JSON.stringify(candidates.map(key).sort());
  const interval = Date.parse(checkedAt) - Date.parse(old?.checkedAt ?? "");
  const observations = same && old.availability === "available" && availability === "available" && interval >= 4 * 60_000 && interval <= 30 * 60_000
    ? Math.min((old.observations || 1) + 1, 2) : 1;
  const held = new Set(old?.held ?? []);
  if (observations >= 2 && availability === "available") {
    if (matches.length === 1 && linkedMatches.length === 1) held.delete(key(linkedMatches[0]));
    for (const binding of displaced) held.add(binding);
  }
  const lastConfirmed = status === "confirmed" || (observations >= 2 && matches.length === 1 && linkedMatches.length === 1) ? candidates.map(key) : old?.lastConfirmed ?? [];
  const lastPublicProvider = publicProviderObservation({ provider: publicSite.provider, status, observations, availability, checkedAt }) ??
    old?.lastPublicProvider ?? publicProviderObservation(old);
  return { host, checkedAt, availability, provider: publicSite.provider, status, candidates, displaced, observations, lastConfirmed, lastPublicProvider, held: [...held].sort() };
}

export async function readProjectRoutings(projects: Pick<Project, "id" | "url">[]) {
  const keys = projects.map(project => reportKey(project.id));
  const pilot = projects.find(project => URL.parse(project.url)?.href === pilotOrigin + "/");
  if (pilot) keys.push(pilotAvailabilityKey);
  const records = await readCatalogReports<ProjectRoutingReport | PilotAvailability>(keys);
  const reports = new Map<string, ProjectRoutingReport>();
  for (const project of projects) {
    const report = records.get(reportKey(project.id));
    if (report && "host" in report && report.host === URL.parse(project.url)?.hostname) {
      const sample = project.id === pilot?.id ? records.get(pilotAvailabilityKey) : undefined;
      reports.set(project.id, sample && "titleMatches" in sample ? { ...report, actionsAvailability: sample } : report);
    }
  }
  return reports;
}

export async function readProjectRouting(projectId: string, url: string) {
  return (await readProjectRoutings([{ id: projectId, url }])).get(projectId) ?? null;
}

async function attachConfirmedDestination(project: Project, report: ProjectRoutingReport, assignments: Assignment[]) {
  if (report.status !== "changed" || report.availability !== "available" || report.observations < 2 || report.candidates.length !== 1) return;
  const candidate = report.candidates[0];
  const target = assignments.find(item => item.id === candidate.id && item.provider === candidate.provider && item.ready);
  // Vercel explicitly verifies domain assignments. Railway's inventory only lists the configured names.
  if (!target?.remote || target.projectId || target.provider !== "vercel") return;
  const next = target.remote;
  const former = assignments.find(item => item.projectId === project.id && item.provider === target.provider &&
    report.held.includes(`${item.provider}:${item.id}`) && item.remote?.connectionId === next.connectionId &&
    item.remote?.id !== next.id && item.remote?.linkMethod === "automatic");
  if (!former?.remote) return;
  const prior = former.remote;
  await transaction(async () => {
    const db = await hostingStorage();
    const changed = await db.prepare(`UPDATE vercel_projects SET project_id=?,link_method='automatic'
      WHERE connection_id=? AND remote_id=? AND observed_at=? AND missing_since IS NULL AND project_id IS NULL
        AND EXISTS(SELECT 1 FROM vercel_projects AS prior WHERE prior.connection_id=? AND prior.remote_id=? AND prior.project_id=? AND prior.link_method='automatic')
        AND EXISTS(SELECT 1 FROM projects WHERE id=? AND workspace='live' AND json_extract(data,'$.url')=? AND json_extract(data,'$.lifecycle')='active')`)
      .run(project.id, next.connectionId, next.id, next.observedAt, prior.connectionId, prior.id, project.id, project.id, project.url);
    if (changed.changes) await log("live", "hosting.production_reassigned", `${report.host} · production rattachée à ${target.name}.`, project.id);
  });
}

export async function auditProductionRouting(options: { persist?: boolean; inspect?: typeof inspectPublicProduction; verifyRailwayDomain?: typeof railwayMoveDomainVerified } = {}) {
  const { persist = false, inspect = inspectPublicProduction } = options;
  const release = persist ? await claimHostingObservation("production-routing", 4 * 60_000) : undefined;
  if (release === null) return [];
  try {
    const projects = (await list<Project>("projects", "live")).filter(project => project.lifecycle === "active");
    const [vercel, railway, hosting] = await Promise.allSettled([
      vercelState({ includeDisplayLabels: false }), railwayTrackingState(),
      projectHostingInstallationsByProject(new Set(projects.map(project => project.id)), projects, false),
    ]);
    const assignments: Assignment[] = [
      ...(vercel.status === "fulfilled" ? vercel.value.projects.filter(project => !project.excluded).map(project => ({
        id: project.id, name: project.name, provider: "vercel" as const, projectId: project.projectId,
        domains: project.domains.filter(domain => domain.verified && domain.environment === "production").map(domain => domain.name),
        ready: deploymentObservationIsUsable(project) && vercelProductionPublished(project.production),
        remote: { id: project.id, connectionId: project.connectionId, observedAt: project.observedAt, linkMethod: project.linkMethod },
      })) : []),
      ...(railway.status === "fulfilled" ? railway.value.projects.flatMap(project =>
        railwayProductionServices(project.services, project.productionEnvironmentId).map(service => ({
          id: service.id, name: service.name, provider: "railway" as const, projectId: project.projectId, domains: service.domains,
          ready: deploymentObservationIsUsable(project) && service.activeDeployments.some(deployment => deployment.status === "SUCCESS"),
          remote: { id: project.id, connectionId: project.connectionId, observedAt: project.observedAt, linkMethod: project.linkMethod },
        }))) : []),
      ...(hosting.status === "fulfilled" ? [...hosting.value.values()].flat().filter(site => !site.ignored && !site.missingSince && site.suggestedEnvironment === "production").map(site => ({
        id: site.id, name: site.domains[0] || site.kind, provider: "o2switch" as const, projectId: site.project?.id ?? null,
        domains: [...site.domains, ...site.aliases],
        ready: !site.inspectionError && observationIsFresh(site.observedAt, wordpressObservationLifetime),
      })) : []),
    ];
    const db = persist ? await hostingStorage() : null;
    const recent = persist ? await readCatalogReports<ProjectRoutingReport>(projects.map(project => reportKey(project.id))) : null;
    const observations = await mapConcurrent(projects, 8, async project => {
      const url = URL.parse(project.url);
      if (!url || url.protocol !== "https:") return { projectId: project.id, project: project.name, report: null };
      const previous = recent?.get(reportKey(project.id));
      if (previous?.host === ownedDomain(url.hostname) && observationIsFresh(previous.checkedAt, 9 * 60_000))
        return { projectId: project.id, project: project.name, report: previous };
      const publicSite = await inspect(project.url).catch(() => ({}));
      const report = productionRouting(project, publicSite, assignments, new Date().toISOString(), previous);
      if (report && db) {
        const expiresAt = new Date(Date.parse(report.checkedAt) + 60 * 60_000).toISOString();
        await db.prepare("INSERT INTO wordpress_catalog(cache_key,data,expires_at) VALUES(?,?,?) ON CONFLICT(cache_key) DO UPDATE SET data=excluded.data,expires_at=excluded.expires_at WHERE wordpress_catalog.expires_at<excluded.expires_at")
          .run(reportKey(project.id), JSON.stringify(report), expiresAt);
      }
      return { projectId: project.id, project: project.name, report };
    });
    if (persist) for (const [index, item] of observations.entries()) {
      if (!item.report) continue;
      try {
        if (item.report.provider === "railway") await reconcileRailwayServiceMove(projects[index], item.report, options.verifyRailwayDomain);
        else await attachConfirmedDestination(projects[index], item.report, assignments);
      } catch (error) {
        if (!(error instanceof ApiError && error.status === 409)) throw error;
      }
    }
    return observations;
  } finally { await release?.(); }
}
