import { projectDetail } from "./db";
import { projectHostingInstallations } from "./hosting-discovery";
import { vercelState } from "./vercel";
import { railwayTrackingState } from "./railway";
import { listRailwayMoveCandidates } from "./railway-relocations";
import { readProjectRouting } from "./production-routing";
import { monitoredPublicUrl, readFleetAvailability } from "./fleet-availability";
import type { ProjectDetail, Workspace } from "./types";
import { readCatalogReports } from "./hosting-storage";
import { supabaseMonitorKey, supabaseTargets, type SupabaseReport } from "./supabase-monitor";
import { neonMonitorKey, neonTargets, type NeonReport } from "./neon-monitor";
import { railwayPostgresMonitorKey, railwayPostgresTarget, type RailwayPostgresReport } from "./railway-postgres-monitor";
import { convexMonitorKey, convexTarget, type ConvexReport } from "./convex-monitor";
import { installedReportKey, matchesInstalledDeployment, vigieInstalledTarget, type InstalledReport } from "./vercel-installed-packages";
import { vercelProductionPublished } from "./production-observation";

// The stored project record contains no provider observations. Both HTTP views
// and background scans must assemble the same complete snapshot.
export async function observedProjectDetail(id: string, workspace: Workspace): Promise<ProjectDetail> {
  const detail = await projectDetail(id, workspace);
  const supabaseLinks = workspace === "live" ? supabaseTargets.filter(target => target.projectIds.includes(id)) : [];
  const neonLinks = workspace === "live" ? neonTargets.filter(target => target.projectId === id) : [];
  const railwayPostgresTracked = workspace === "live" && id === railwayPostgresTarget.projectId;
  const convexTracked = workspace === "live" && detail.project.lifecycle === "active" && id === convexTarget.projectId;
  const installedTracked = workspace === "live" && detail.project.lifecycle === "active" && id === vigieInstalledTarget.projectId;
  const [hosting, vercel, railway, routing, railwayMoves, availability, supabase, neon, railwayPostgres, convex, installed] = await Promise.allSettled([
    projectHostingInstallations(id), vercelState({ projectIds: [id] }), railwayTrackingState({ projectIds: [id], includeDisplayLabels: true }),
    workspace === "live" ? readProjectRouting(id, detail.project.url) : null,
    workspace === "live" ? listRailwayMoveCandidates(id) : [],
    workspace === "live" ? readFleetAvailability() : null,
    readCatalogReports<SupabaseReport>(supabaseLinks.map(supabaseMonitorKey)),
    readCatalogReports<NeonReport>(neonLinks.map(neonMonitorKey)),
    railwayPostgresTracked ? readCatalogReports<RailwayPostgresReport>([railwayPostgresMonitorKey]) : null,
    convexTracked ? readCatalogReports<ConvexReport>([convexMonitorKey]) : null,
    installedTracked ? readCatalogReports<InstalledReport>([installedReportKey]) : null,
  ]);
  const prod = vercel.status === "fulfilled" ? vercel.value.projects.find(project => project.id === vigieInstalledTarget.remoteId && !project.excluded && !project.missingSince)?.production : null;
  const lastInstalled = installed.status === "fulfilled" ? installed.value?.get(installedReportKey) : undefined;
  const installedReport = lastInstalled && vercelProductionPublished(prod) && prod.commit && matchesInstalledDeployment(lastInstalled.manifest, {
    projectId: vigieInstalledTarget.remoteId, deploymentId: prod.id, commit: prod.commit,
  }) ? lastInstalled : null;
  const unavailableProviders = [
    ...(hosting.status === "rejected" ? ["o2switch" as const] : []),
    ...(vercel.status === "rejected" ? ["vercel" as const] : []),
    ...(railway.status === "rejected" ? ["railway" as const] : []),
  ];
  const fleet = availability.status === "fulfilled" ? availability.value : null;
  const health = fleet?.projects.find(project => project.id === id && project.primaryUrl === monitoredPublicUrl(detail.project.url));
  return { ...detail, ...(supabaseLinks.length > 0 && { supabase: supabaseLinks.map(target => ({
    ref: target.ref,
    report: supabase.status === "fulfilled" ? supabase.value.get(supabaseMonitorKey(target)) ?? null : null,
  })) }), ...(neonLinks.length > 0 && { neon: neonLinks.map(target => ({
    ref: target.ref,
    report: neon.status === "fulfilled" ? neon.value.get(neonMonitorKey(target)) ?? null : null,
  })) }), ...(railwayPostgresTracked && {
    railwayPostgres: railwayPostgres.status === "fulfilled" ? railwayPostgres.value?.get(railwayPostgresMonitorKey) ?? null : null,
  }), ...(convexTracked && {
    convex: convex.status === "fulfilled" ? convex.value?.get(convexMonitorKey) ?? null : null,
  }), ...(installedTracked && { vercelInstalled: installedReport }), unavailableProviders, hosting: hosting.status === "fulfilled" ? hosting.value : [],
    vercel: vercel.status === "fulfilled" ? vercel.value.projects : [], railway: railway.status === "fulfilled" ? railway.value.projects : [],
    railwayMoves: railwayMoves.status === "fulfilled" ? railwayMoves.value : undefined,
    publicAvailability: fleet && health ? { checkedAt: fleet.checkedAt, project: health } : undefined,
    routing: routing.status === "fulfilled" ? routing.value : null };
}
