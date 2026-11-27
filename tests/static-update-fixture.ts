import type { VercelProject } from "../src/lib/vercel-types";
import { qualifySources } from "../src/lib/updates/capabilities";
import { writeAutomaticControl } from "../src/lib/automatic-control-storage";

// Exercise the general update lifecycle using a supported, qualified deployment.
export async function qualifyStaticFixture(connectionId: string, remote: VercelProject) {
  const checkedAt = new Date().toISOString();
  const commit = "a".repeat(40);
  remote.framework = "vite";
  remote.production = {
    id: "dpl_" + remote.id, url: null, state: "READY", target: "production", createdAt: checkedAt,
    framework: "vite", nodeBranch: "24.x", repository: remote.repository, branch: remote.productionBranch,
    commit, regions: [], analysis: { status: "observed", checkedAt, truncated: false, languages: [], technologies: [], runtimes: [] },
  };
  await writeAutomaticControl({
    targetId: `vercel:${connectionId}:${remote.id}`, attemptedAt: checkedAt, identity: remote.production.id,
    checks: [], updates: [], warnings: [],
    sourceQualification: qualifySources({ repository: remote.repository, root: "" }, commit, ["package.json", "package-lock.json"],
      { scripts: { build: "vite build" }, devDependencies: { vite: "1.0.0" } }),
  });
}
