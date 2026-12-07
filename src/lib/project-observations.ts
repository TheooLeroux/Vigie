import { projectDetail } from "./db";
import { projectHostingInstallations } from "./hosting-discovery";
import { vercelState } from "./vercel";
import { railwayState } from "./railway";
import { readProjectRouting } from "./production-routing";
import type { ProjectDetail, Workspace } from "./types";

// The stored project record contains no provider observations. Both HTTP views
// and background scans must assemble the same complete snapshot.
export async function observedProjectDetail(id: string, workspace: Workspace): Promise<ProjectDetail> {
  const detail = await projectDetail(id, workspace);
  const [hosting, vercel, railway, routing] = await Promise.allSettled([
    projectHostingInstallations(id), vercelState({ projectIds: [id] }), railwayState({ projectIds: [id] }),
    workspace === "live" ? readProjectRouting(id, detail.project.url) : null,
  ]);
  const unavailableProviders = [
    ...(hosting.status === "rejected" ? ["o2switch" as const] : []),
    ...(vercel.status === "rejected" ? ["vercel" as const] : []),
    ...(railway.status === "rejected" ? ["railway" as const] : []),
  ];
  return { ...detail, unavailableProviders, hosting: hosting.status === "fulfilled" ? hosting.value : [],
    vercel: vercel.status === "fulfilled" ? vercel.value.projects : [], railway: railway.status === "fulfilled" ? railway.value.projects : [],
    routing: routing.status === "fulfilled" ? routing.value : null };
}
