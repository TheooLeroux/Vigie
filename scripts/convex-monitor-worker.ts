import { z } from "zod";
import { readConvexMetadata } from "../src/lib/connectors/convex-monitor";
import { convexMonitorInterval, convexMonitorKey, convexTarget, type ConvexReport } from "../src/lib/convex-monitor";
import { readDatabaseSource, DatabaseSourceError } from "../src/lib/database-monitor";
import { claimHostingObservation, hostingStorage, readCatalogReports } from "../src/lib/hosting-storage";
import { postgresPool } from "../src/lib/storage";
import { activeDatabaseLinkTargets } from "../src/lib/project-databases";
import { railwayConnectionRequest } from "../src/lib/updates/providers";

const key = convexMonitorKey;
const runningService = (serviceId: string) => z.object({
  serviceId: z.literal(serviceId),
  activeDeployments: z.array(z.object({ status: z.literal("SUCCESS") })).min(1).max(1),
});
const settings = z.object({
  environment: z.object({ id: z.literal(convexTarget.environmentId), projectId: z.literal(convexTarget.railwayProjectId),
    name: z.literal("production"), isEphemeral: z.literal(false) }),
  monitor: runningService(convexTarget.monitorId),
  front: runningService(convexTarget.frontendId),
  existingKey: z.object({ MONITOR_CONVEX_DEPLOY_KEY: z.string().optional() }),
  frontend: z.object({ VITE_CONVEX_URL: z.string() }),
});

const bindingQuery = `query ConvexProductionBindings($project:String!,$env:String!,$monitor:String!,$front:String!){
  environment(id:$env){id projectId name isEphemeral}
  monitor:serviceInstance(serviceId:$monitor,environmentId:$env){serviceId activeDeployments{status}}
  front:serviceInstance(serviceId:$front,environmentId:$env){serviceId activeDeployments{status}}
  existingKey:variables(projectId:$project,environmentId:$env,serviceId:$monitor)
  frontend:variables(projectId:$project,environmentId:$env,serviceId:$front)
}`;

async function main() {
  const db = await hostingStorage();
  const { projectId, railwayProjectId, environmentId, monitorId, frontendId } = convexTarget;
  const shared = (await activeDatabaseLinkTargets()).has("convex:" + convexTarget.deployment);
  const rows = await db.prepare(`SELECT r.connection_id FROM railway_projects r JOIN projects p ON p.id=r.project_id
    WHERE p.workspace='live' AND p.id=? AND (json_extract(p.data,'$.lifecycle')='active' OR ?=1)
      AND r.remote_id=? AND r.missing_since IS NULL`).all(projectId, shared ? 1 : 0, railwayProjectId) as { connection_id: string }[];
  if (rows.length === 0) return;
  if (rows.length !== 1) throw new Error("Plusieurs connexions correspondent au projet Convex.");
  const release = await claimHostingObservation(key, convexMonitorInterval);
  if (!release) return;
  let saved = false;
  try {
    const checkedAt = new Date().toISOString();
    const previous = (await readCatalogReports<ConvexReport>([key])).get(key);
    const api = await readDatabaseSource(previous?.api, async () => {
      const result = await railwayConnectionRequest(rows[0].connection_id, bindingQuery, {
        project: railwayProjectId, env: environmentId, monitor: monitorId, front: frontendId,
      });
      const binding = settings.safeParse(result);
      if (!binding.success) throw new DatabaseSourceError("unavailable");
      return readConvexMetadata(binding.data.frontend.VITE_CONVEX_URL, binding.data.existingKey.MONITOR_CONVEX_DEPLOY_KEY ?? "");
    }, () => console.warn("Convex Francofil · métadonnées non confirmées pour ce cycle."));
    const report: ConvexReport = { checkedAt, runId: process.env.GITHUB_RUN_ID ?? null, api };
    const expiresAt = new Date(Date.parse(checkedAt) + 365 * 24 * 60 * 60_000).toISOString();
    await db.prepare(`INSERT INTO wordpress_catalog(cache_key,data,expires_at) VALUES(?,?,?)
      ON CONFLICT(cache_key) DO UPDATE SET data=excluded.data,expires_at=excluded.expires_at
      WHERE wordpress_catalog.expires_at < excluded.expires_at`).run(key, JSON.stringify(report), expiresAt);
    saved = true;
    console.log(`Convex Francofil · API ${api.status}`);
  } finally {
    if (!saved) await release();
  }
}

main().catch(() => { console.error("La collecte Convex a échoué."); process.exitCode = 1; })
  .finally(() => postgresPool().end());
