import { projectDetail } from "./db";
import { projectHostingInstallations } from "./hosting-discovery";
import { vercelState } from "./vercel";
import { railwayTrackingState } from "./railway";
import { listRailwayMoveCandidates } from "./railway-relocations";
import { readProjectRouting } from "./production-routing";
import { monitoredPublicUrl, readFleetAvailability } from "./fleet-availability";
import type { ProjectDetail, Workspace } from "./types";

// The stored project record contains no provider observations. Both HTTP views
// and background scans must assemble the same complete snapshot.
export async function observedProjectDetail(id: string, workspace: Workspace): Promise<ProjectDetail> {
  const detail = await projectDetail(id, workspace);
  const [hosting, vercel, railway, routing, railwayMoves, availability] = await Promise.allSettled([
    projectHostingInstallations(id), vercelState({ projectIds: [id] }), railwayTrackingState({ projectIds: [id], includeDisplayLabels: true }),
    workspace === "live" ? readProjectRouting(id, detail.project.url) : null,
    workspace === "live" ? listRailwayMoveCandidates(id) : [],
    workspace === "live" ? readFleetAvailability() : null,
  ]);
  const unavailableProviders = [
    ...(hosting.status === "rejected" ? ["o2switch" as const] : []),
    ...(vercel.status === "rejected" ? ["vercel" as const] : []),
    ...(railway.status === "rejected" ? ["railway" as const] : []),
  ];
  const fleet = availability.status === "fulfilled" ? availability.value : null;
  const health = fleet?.projects.find(project => project.id === id && project.primaryUrl === monitoredPublicUrl(detail.project.url));
  return { ...detail, unavailableProviders, hosting: hosting.status === "fulfilled" ? hosting.value : [],
    vercel: vercel.status === "fulfilled" ? vercel.value.projects : [], railway: railway.status === "fulfilled" ? railway.value.projects : [],
    railwayMoves: railwayMoves.status === "fulfilled" ? railwayMoves.value : undefined,
    publicAvailability: fleet && health ? { checkedAt: fleet.checkedAt, project: health } : undefined,
    routing: routing.status === "fulfilled" ? routing.value : null };
}
