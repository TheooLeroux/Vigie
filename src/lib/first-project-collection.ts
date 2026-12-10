import { requireProject } from "./db";
import { claimHostingObservation } from "./hosting-storage";
import { database } from "./storage";
import { githubRequest, updateRunner } from "./updates/github";

export async function collectNewProject(projectId: string): Promise<{ queued: boolean }> {
  const project = await requireProject(projectId, "live");
  const runner = updateRunner();
  if (project.lifecycle !== "active" || !runner) return { queued: false };
  const linked = await database().prepare(`SELECT 1 WHERE EXISTS (
    SELECT 1 FROM vercel_projects WHERE project_id=? AND missing_since IS NULL
    UNION ALL SELECT 1 FROM railway_projects WHERE project_id=? AND missing_since IS NULL
    UNION ALL SELECT 1 FROM hosting_installations WHERE project_id=? AND workspace='live'
  )`).get(projectId, projectId, projectId);
  if (!linked) return { queued: false };
  const release = await claimHostingObservation("new-project-collection", 60_000);
  if (!release) return { queued: false };
  try {
    await githubRequest(`/repos/${runner.repository}/actions/workflows/vigie-wordpress-agents.yml/dispatches`, runner.token,
      "POST", { ref: runner.ref, inputs: { security_only: true } });
    return { queued: true };
  } catch {
    await release().catch(() => undefined);
    return { queued: false };
  }
}
