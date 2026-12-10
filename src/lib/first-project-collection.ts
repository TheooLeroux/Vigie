import { requireProject } from "./db";
import { claimHostingObservation } from "./hosting-storage";
import { githubRequest, updateRunner } from "./updates/github";

export async function collectNewProject(projectId: string): Promise<{ queued: boolean }> {
  const project = await requireProject(projectId, "live");
  const runner = updateRunner();
  if (project.lifecycle !== "active" || !runner) return { queued: false };
  const release = await claimHostingObservation("new-project-collection", 60_000);
  if (!release) return { queued: false };
  try {
    await githubRequest(`/repos/${runner.repository}/actions/workflows/vigie-wordpress-agents.yml/dispatches`, runner.token,
      "POST", { ref: runner.ref, inputs: { security_only: true } },
      (url, options) => fetch(url, { ...options, signal: AbortSignal.timeout(5_000) }));
    return { queued: true };
  } catch {
    await release().catch(() => undefined);
    return { queued: false };
  }
}
