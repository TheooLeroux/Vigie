import { setTimeout as delay } from "node:timers/promises";
import type { UpdateRun } from "./types";
import { readAutomaticControl } from "../automatic-control-storage";
import { readCatalogReports } from "../hosting-storage";
import { vercelState } from "../vercel";
import { installedReportKey, matchesInstalledDeployment, vigieInstalledTarget, type InstalledReport } from "../vercel-installed-packages";

async function currentIdentity(expectedCommit?: string) {
  const { projectId, remoteId } = vigieInstalledTarget;
  const { projects } = await vercelState({ projectIds: [projectId], includeDisplayLabels: false });
  const project = projects.find(p => p.id === remoteId && !p.excluded && !p.missingSince);
  const commit = project?.production?.commit;
  if (!project?.production || !commit || (expectedCommit && commit !== expectedCommit)) return;
  const [inventory, control] = await Promise.all([
    readCatalogReports<InstalledReport>([installedReportKey]),
    readAutomaticControl(`vercel:${project.connectionId}:${remoteId}`),
  ]);
  const manifest = inventory.get(installedReportKey)?.manifest;
  if (!manifest || !matchesInstalledDeployment(manifest, { projectId: remoteId, deploymentId: project.production.id, commit }) ||
      !control || control.error || control.sourceQualification?.commit !== commit) return;
  const deployments = JSON.parse(control.identity)[5];
  return Array.isArray(deployments) && deployments.length === 1 && deployments[0]?.[0] === manifest.deploymentId &&
    deployments[0]?.[1] === commit ? control.identity : undefined;
}

async function inventoryReady(commit: string) {
  return !!await currentIdentity(commit);
}

const moved = new Set([
  "La récolte ne décrit plus la production Vercel active.",
  "La production Vercel a changé depuis le début du bilan.",
  "La production Vercel a changé. Actualisez le relevé.",
]);

function deployment(identity: string | undefined, targetId: string) {
  if (!identity) return;
  try {
    const data = JSON.parse(identity);
    const list = data[5];
    if (data[0] === targetId && Array.isArray(list) && list.length === 1 &&
        Array.isArray(list[0]) && typeof list[0][0] === "string") return list[0][0];
  } catch { return; }
}

// The first attempt is final and its locks have been released. Only a
// different, attested deployment of Vigie can justify one new assessment.
export async function replacementInventory(run: UpdateRun, read = () => currentIdentity(),
  sleep: (ms: number) => Promise<void> = delay) {
  const [target] = run.targets, [result] = run.results;
  if (run.projectId !== vigieInstalledTarget.projectId || run.purpose !== "assessment" || run.stage !== "failed" ||
      run.assessmentOrigin === "maintenance" || (run.requestId && (!run.workflowRunId || run.requestId !== "fleet-" + run.workflowRunId + "-" + run.projectId)) ||
      (run.assessmentOrigin === "manual" && !run.requestId) || run.reviewOnlyIds?.length ||
      run.targets.length !== 1 || target.provider !== "vercel" || target.remoteId !== vigieInstalledTarget.remoteId ||
      run.results.length !== 1 || result.targetId !== target.id || result.stage !== "failed" || !moved.has(result.message)) return;
  const previous = deployment(run.assessmentSources?.[target.id], target.id);
  if (!previous) return;
  for (let attempt = 0; attempt < 6; attempt++) {
    if (attempt) await sleep(15_000);
    const identity = await read();
    const next = deployment(identity, target.id);
    if (next && next !== previous) return identity;
  }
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
