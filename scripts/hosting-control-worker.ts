import { claimWatchAlerts } from "../src/lib/watch-alerts";
import { reconcileHostingConnections } from "../src/lib/hosting-controls";
import { reportWatchResult } from "./watch-workflow-result";
import { postgresPool } from "../src/lib/storage";
import { hostingConnections } from "../src/lib/hosting-connections";
import { hostingDiscovery } from "../src/lib/hosting-discovery";
import { wordpressInventoryRetryAt, wordpressObservationNeedsRefresh } from "../src/lib/observation-freshness";
import { refreshWordPressWeb } from "../src/lib/updates/wordpress-web-check";
import { mapConcurrent } from "../src/lib/updates/planning";
import { readWorkerMaintenancePlan, refreshWorkerMaintenanceCache } from "./maintenance-plan";
import { collectO2switchProductionVersions } from "../src/lib/o2switch-version-observations";

async function refreshWordPressObservations(installationIds?: readonly string[]) {
  const projectId = process.env.VIGIE_CONTROL_PROJECT_ID;
  const directFirst = process.env.VIGIE_SURVEILLANCE_V1 === "1";
  const connections = (await hostingConnections()).filter(connection => connection.configured);
  const sites = (await Promise.all(connections.map(async connection => (await hostingDiscovery(connection.id)).installations)))
    .flat().filter(site => site.project?.lifecycle === "active" && (!projectId || site.project.id === projectId) &&
      (installationIds ? installationIds.includes(site.id) && wordpressInventoryRetryAt(site.inventory) <= Date.now() && !site.ignored && !site.missingSince && site.observerConfigured && site.kind === "wordpress" : wordpressObservationNeedsRefresh(site)));
  const results = await mapConcurrent(sites, 3, async site => {
    try {
      return await refreshWordPressWeb({
        remoteId: site.id, projectId: site.project!.id, connectionId: site.connectionId, root: site.documentRoot,
      }, { directFirst });
    }
    catch { return "failed" as const; }
  });
  return { checked: results.filter(r => r === "checked").length, failed: results.filter(r => r === "failed" || r === "opened").length,
    known: results.filter(r => r === "known").length, deferred: results.filter(r => r === "deferred").length };
}

async function main() {
  const provider = process.env.VIGIE_CONTROL_PROVIDER;
  if (provider !== "o2switch" && provider !== "vercel" && provider !== "railway") throw new Error("Hébergeur non défini.");
  const plan = await readWorkerMaintenancePlan();
  const wordpress = process.argv.includes("--wordpress-observations");
  if (wordpress ? plan.wordpress !== "all" && !plan.wordpress.length : !plan.observations[provider]) {
    console.log("Vigie : relevé déjà couvert par le cache Vercel, aucune connexion Neon.");
    return;
  }
  if (!process.env.DATABASE_URL || !process.env.VIGIE_CONNECTOR_ENCRYPTION_KEY) throw new Error("Configuration manquante.");
  try {
    if (wordpress) {
      const observations = await refreshWordPressObservations(plan.wordpress === "all" ? undefined : plan.wordpress);
      observations.failed += await claimWatchAlerts("wordpress", process.env.VIGIE_CONTROL_PROJECT_ID);
      process.exitCode = await reportWatchResult("Inventaires WordPress", observations);
      await refreshWorkerMaintenanceCache();
      return;
    }
    const dueOnly = process.env.VIGIE_SURVEILLANCE_V1 === "1" && process.env.GITHUB_EVENT_NAME === "schedule";
    const result = await reconcileHostingConnections(provider, undefined, dueOnly);
    result.failed += await claimWatchAlerts(provider);
    process.exitCode = await reportWatchResult(`Relevés ${provider}`, result);
    if (provider === "o2switch" && process.env.VIGIE_SURVEILLANCE_V1 === "1") {
      const versions = await collectO2switchProductionVersions(process.env.VIGIE_CONTROL_PROJECT_ID);
      const versionExit = await reportWatchResult("Versions des sites o2switch via cPanel", versions);
      process.exitCode = Math.max(process.exitCode, versionExit);
    }
    await refreshWorkerMaintenanceCache();
  } finally { await postgresPool().end(); }
}
main().catch(() => { console.error("Contrôle hébergeur incomplet. Consultez les connexions dans Vigie."); process.exitCode = 1; });
