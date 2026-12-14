import { list } from "./db";
import { projectHostingInstallationsByProject } from "./hosting-discovery";
import { claimHostingObservation, hostingStorage, readCatalogReports } from "./hosting-storage";
import { observationIsFresh } from "./observation-freshness";
import { productionTargetHeld, railwayProductionServices } from "./production-observation";
import { inspectPublicProduction, publicUrl } from "./public-production";
import { readProjectRoutings } from "./production-routing";
import { railwayTrackingState } from "./railway";
import type { Environment, Project, Service } from "./types";
import { mapConcurrent } from "./updates/planning";
import { cabinesHealthUrl, cabinesHost } from "./updates/fastify-function-inventory";
import { vercelState } from "./vercel";

export type AvailabilityState = "available" | "unavailable" | "protected" | "rate-limited" | "redirect" | "unknown";
export type AvailabilityTarget = {
  url: string;
  primary: boolean;
  status?: number;
  state: AvailabilityState;
  redirect?: "followed" | "outside-scope";
  htmlTitle?: boolean;
  provider?: "vercel" | "railway" | "o2switch" | "shopify";
};
export type FleetProjectAvailability = { id: string; name: string; primaryUrl: string | null; targets: AvailabilityTarget[] };
export type FleetAvailability = { checkedAt: string; runId?: string; projects: FleetProjectAvailability[] };
export const fleetAvailabilityKey = "production:availability:2:live";
const schedulerKey = "maintenance:github-primary:1";
export const fleetAvailabilityLifetime = 15 * 60_000;

export function availabilityState(status?: number): AvailabilityState {
  if (!status) return "unknown";
  if (status === 401 || status === 403) return "protected";
  if (status === 429) return "rate-limited";
  if (status >= 200 && status < 300) return "available";
  if (status >= 300 && status < 400) return "redirect";
  return "unavailable";
}

export function monitoredPublicUrl(value: string) {
  const parsed = publicUrl(value);
  if (!parsed) return null;
  parsed.search = "";
  parsed.hash = "";
  // The Fastify API exposes no homepage. Use its declared readiness route
  // for the project and provider aliases without changing navigation links.
  if (parsed.hostname === cabinesHost && parsed.pathname === "/") return cabinesHealthUrl;
  return parsed.href;
}

export async function readFleetAvailability() {
  return (await readCatalogReports<FleetAvailability>([fleetAvailabilityKey])).get(fleetAvailabilityKey) ?? null;
}

export async function fleetDispatchState() {
  const db = await hostingStorage();
  const rows = await db.prepare(`SELECT cache_key, json_extract(data,'$.checkedAt') AS checked_at
    FROM wordpress_catalog WHERE cache_key IN (?,?) AND expires_at>?`)
    .all(fleetAvailabilityKey, schedulerKey, new Date().toISOString()) as { cache_key: string; checked_at: string }[];
  const dates = new Map(rows.map(row => [row.cache_key, row.checked_at]));
  const observedAt = dates.get(fleetAvailabilityKey);
  const healthFresh = observationIsFresh(observedAt, 4 * 60_000);
  return {
    githubPrimary: healthFresh && observationIsFresh(dates.get(schedulerKey), 12 * 60_000),
    healthDue: !healthFresh && observationIsFresh(observedAt, 30 * 60_000),
  };
}

export async function recordGithubScheduledCheck() {
  const now = Date.now();
  const db = await hostingStorage();
  await db.prepare(`INSERT INTO wordpress_catalog(cache_key,data,expires_at) VALUES(?,?,?)
    ON CONFLICT(cache_key) DO UPDATE SET data=excluded.data,expires_at=excluded.expires_at
    WHERE wordpress_catalog.expires_at<excluded.expires_at`).run(
      schedulerKey, JSON.stringify({ checkedAt: new Date(now).toISOString() }), new Date(now + 12 * 60_000).toISOString(),
    );
}

export async function observeFleetAvailability(runId?: string, inspect = inspectPublicProduction): Promise<FleetAvailability | null> {
  const release = await claimHostingObservation(fleetAvailabilityKey, 4 * 60_000);
  if (!release) return null;
  try {
    const checkedAt = new Date().toISOString();
    const projects = (await list<Project>("projects", "live")).filter(project => project.lifecycle === "active");
    const [services, environments, vercel, railway, hosting, routing] = await Promise.all([
      list<Service>("services", "live"), list<Environment>("environments", "live"),
      vercelState({ includeDisplayLabels: false }), railwayTrackingState(),
      projectHostingInstallationsByProject(new Set(projects.map(project => project.id)), projects, false),
      readProjectRoutings(projects),
    ]);
    const environmentIds = new Set(environments.filter(item => item.kind === "production").map(item => item.id));
    const targets = new Map<string, Set<string>>();
    for (const project of projects) targets.set(project.id, new Set());
    const add = (projectId: string | null | undefined, value: string) => {
      if (!projectId || !targets.has(projectId)) return;
      const url = monitoredPublicUrl(value);
      if (url) targets.get(projectId)!.add(url);
    };
    const held = (id: string, provider: string, remote: string) => productionTargetHeld({ routing: routing.get(id) }, provider, remote);
    for (const project of projects) add(project.id, project.url);
    for (const environment of environments) if (environmentIds.has(environment.id)) add(environment.projectId, environment.url);
    for (const service of services) {
      if (environmentIds.has(service.environmentId) && ["web", "api"].includes(service.kind)) add(service.projectId, service.url);
    }
    for (const item of vercel.projects) {
      if (!item.projectId || item.excluded || item.missingSince || held(item.projectId, "vercel", item.id)) continue;
      for (const domain of item.domains) if (domain.environment === "production" && domain.verified) add(item.projectId, `https://${domain.name}/`);
    }
    for (const item of railway.projects) {
      if (!item.projectId || item.missingSince) continue;
      for (const service of railwayProductionServices(item.services, item.productionEnvironmentId)) {
        if (held(item.projectId, "railway", service.id)) continue;
        for (const domain of service.domains) {
          const base = publicUrl(`https://${domain}/`);
          if (!base) continue;
          add(item.projectId, base.href);
          const health = service.healthcheckPath && URL.parse(service.healthcheckPath, base);
          if (health && health.origin === base.origin) add(item.projectId, health.href);
        }
      }
    }
    for (const [projectId, sites] of hosting) {
      for (const site of sites) {
        if (site.ignored || site.missingSince || site.suggestedEnvironment !== "production" || held(projectId, "o2switch", site.id)) continue;
        for (const domain of site.domains) add(projectId, `https://${domain}/`);
      }
    }
    const urls = [...new Set([...targets.values()].flatMap(items => [...items]))];
    const checks = new Map(await mapConcurrent(urls, 8, async url => [url, await inspect(url, true)] as const));
    const snapshot: FleetAvailability = {
      checkedAt, ...(/^\d+$/.test(runId || "") && { runId }),
      projects: projects.map(project => {
        const primaryUrl = monitoredPublicUrl(project.url);
        return { id: project.id, name: project.name, primaryUrl, targets: [...targets.get(project.id)!].map(url => {
          const check = checks.get(url)!;
          return { url, primary: url === primaryUrl, state: availabilityState(check.status),
            status: check.status, redirect: check.redirect, htmlTitle: check.htmlTitle, provider: check.provider };
        }) };
      }),
    };
    const db = await hostingStorage();
    await db.prepare(`INSERT INTO wordpress_catalog(cache_key,data,expires_at) VALUES(?,?,?)
      ON CONFLICT(cache_key) DO UPDATE SET data=excluded.data,expires_at=excluded.expires_at
      WHERE wordpress_catalog.expires_at<excluded.expires_at`).run(
        fleetAvailabilityKey, JSON.stringify(snapshot), new Date(Date.parse(checkedAt) + 24 * 60 * 60_000).toISOString(),
      );
    return snapshot;
  } finally { await release(); }
}
