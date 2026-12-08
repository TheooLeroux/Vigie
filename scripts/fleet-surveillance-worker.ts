import { observeFleetAvailability, recordGithubScheduledCheck, monitoredPublicUrl } from "../src/lib/fleet-availability";
import { inspectPublicProduction } from "../src/lib/public-production";
import { auditProductionRouting } from "../src/lib/production-routing";
import { reconcileDependencyBuilds } from "../src/lib/updates/preview-service";
import { isPostgres, postgresPool } from "../src/lib/storage";

async function main() {
  if (!isPostgres() || !process.env.VIGIE_CONNECTOR_ENCRYPTION_KEY) throw new Error("Configuration manquante.");
  try {
    const snapshot = await observeFleetAvailability(process.env.GITHUB_RUN_ID);
    if (!snapshot) { console.log("Contrôle public déjà réservé par un autre cycle."); return; }
    const checks = new Map(snapshot.projects.flatMap(project => project.targets.map(target => [target.url, target] as const)));
    const tasks = await Promise.allSettled([
      auditProductionRouting({ persist: true, inspect: async url => checks.get(monitoredPublicUrl(url) ?? "") ?? inspectPublicProduction(url) }),
      reconcileDependencyBuilds(),
    ]);
    const status = new Map<string, number>();
    for (const target of checks.values()) status.set(target.state, (status.get(target.state) ?? 0) + 1);
    console.log(JSON.stringify({ date: snapshot.checkedAt, projects: snapshot.projects.length, urls: checks.size,
      states: Object.fromEntries(status), missingPrimary: snapshot.projects.filter(item => !item.primaryUrl).length }));
    if (tasks.some(task => task.status === "rejected")) throw new Error("Rapprochement hébergeur incomplet.");
    if (process.env.GITHUB_EVENT_NAME === "schedule") await recordGithubScheduledCheck();
  } finally { await postgresPool().end(); }
}

main().catch(() => {
  console.error("La surveillance ou le rapprochement du parc reste à reprendre.");
  process.exitCode = 1;
});
