import { setTimeout as delay } from "node:timers/promises";
import { readAutomaticControl } from "../automatic-control-storage";
import { readCatalogReports } from "../hosting-storage";
import { vercelState } from "../vercel";
import { installedReportKey, matchesInstalledDeployment, vigieInstalledTarget, type InstalledReport } from "../vercel-installed-packages";

async function inventoryReady(commit: string) {
  const { projectId, remoteId } = vigieInstalledTarget;
  const { projects } = await vercelState({ projectIds: [projectId], includeDisplayLabels: false });
  const project = projects.find(p => p.id === remoteId && !p.excluded && !p.missingSince);
  if (!project?.production || project.production.commit !== commit) return false;
  const [inventory, control] = await Promise.all([
    readCatalogReports<InstalledReport>([installedReportKey]),
    readAutomaticControl(`vercel:${project.connectionId}:${remoteId}`),
  ]);
  const manifest = inventory.get(installedReportKey)?.manifest;
  if (!manifest || !matchesInstalledDeployment(manifest, { projectId: remoteId, deploymentId: project.production.id, commit }) ||
      !control || control.error || control.sourceQualification?.commit !== commit) return false;
  const deployments = JSON.parse(control.identity)[5];
  return Array.isArray(deployments) && deployments.length === 1 && deployments[0]?.[0] === manifest.deploymentId &&
    deployments[0]?.[1] === commit;
}

// GitHub can start a self-assessment before Vercel has published this revision.
// Wait before taking any lock or freezing a source. The normal preflight still
// decides what is live, including when a newer commit has already superseded it.
export async function waitForSelfInventory(projectId: string, commit: string | undefined,
  ready = inventoryReady, sleep: (ms: number) => Promise<void> = delay) {
  if (projectId !== vigieInstalledTarget.projectId || !commit || !/^[a-f0-9]{40}$/.test(commit)) return;
  for (let attempt = 0; attempt < 6; attempt++) {
    if (await ready(commit)) return;
    await sleep(15_000);
  }
}
