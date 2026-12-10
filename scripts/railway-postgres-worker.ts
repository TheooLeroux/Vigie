import { z } from "zod";
import { DatabaseSourceError, readDatabaseSource } from "../src/lib/database-monitor";
import { claimHostingObservation, hostingStorage, readCatalogReports } from "../src/lib/hosting-storage";
import { railwayPostgresMonitorInterval, railwayPostgresMonitorKey, railwayPostgresTarget, type RailwayPostgresReport } from "../src/lib/railway-postgres-monitor";
import { postgresPool } from "../src/lib/storage";
import { postgresAdvisories } from "../src/lib/supabase-advisories";
import { readRailwayInstance } from "../src/lib/updates/providers";
import { readRailwayPostgresImage } from "../src/lib/updates/image-registry";

const deploymentSchema = z.object({
  service: z.object({ projectId: z.literal(railwayPostgresTarget.railwayProjectId) }),
  serviceInstance: z.object({
    source: z.object({
      repo: z.null(),
      image: z.string().regex(/^ghcr\.io\/railwayapp-templates\/postgres-ssl(?::[\w.-]+)?(?:@sha256:[a-f0-9]{64})?$/),
    }),
    activeDeployments: z.array(z.object({
      id: z.uuid(), status: z.literal("SUCCESS"),
      instances: z.array(z.object({ status: z.literal("RUNNING") })).min(1),
      meta: z.object({ imageDigest: z.string().regex(/^sha256:[a-f0-9]{64}$/) }),
    })).length(1),
  }),
});
const key = railwayPostgresMonitorKey;

async function activeDeployment(connectionId: string) {
  const instance = await readRailwayInstance({
    connectionId, remoteId: railwayPostgresTarget.serviceId, environmentId: railwayPostgresTarget.environmentId,
  });
  const result = deploymentSchema.safeParse(instance);
  if (!result.success) throw new DatabaseSourceError("unavailable");
  const { id, meta } = result.data.serviceInstance.activeDeployments[0];
  return { id, digest: meta.imageDigest };
}

async function main() {
  const db = await hostingStorage();
  const { projectId, railwayProjectId, environmentId } = railwayPostgresTarget;
  const rows = await db.prepare(`SELECT r.connection_id, r.data FROM railway_projects r JOIN projects p ON p.id=r.project_id
    WHERE p.workspace='live' AND p.id=? AND r.remote_id=? AND r.missing_since IS NULL`).all(projectId, railwayProjectId) as { connection_id: string; data: string }[];
  if (rows.length === 0) return;
  if (rows.length !== 1) throw new Error("Plusieurs connexions correspondent au PostgreSQL Railway.");
  const [{ connection_id, data }] = rows;
  const project = z.object({ environments: z.array(z.object({ id: z.string(), name: z.string(), ephemeral: z.boolean() })) }).parse(JSON.parse(data));
  if (!project.environments.some(environment => environment.id === environmentId && environment.name === "production" && !environment.ephemeral)) {
    throw new Error("L’environnement PostgreSQL Railway ne correspond plus à la production.");
  }
  const release = await claimHostingObservation(key, railwayPostgresMonitorInterval);
  if (!release) return;
  let saved = false;
  try {
    const checkedAt = new Date().toISOString();
    const previous = (await readCatalogReports<RailwayPostgresReport>([key])).get(key);
    const image = await readDatabaseSource(previous?.image, async () => {
      const active = await activeDeployment(connection_id);
      const old = previous?.image.lastSuccess?.value;
      const version = old?.digest === active.digest ? { version: old.version, build: old.build } : await readRailwayPostgresImage(active.digest);
      const after = await activeDeployment(connection_id);
      if (active.id !== after.id || active.digest !== after.digest) throw new DatabaseSourceError("unavailable");
      return { deploymentId: active.id, digest: active.digest, ...version };
    }, () => console.warn("PostgreSQL Railway · image du déploiement non confirmée pour ce cycle."));
    const advisories = await readDatabaseSource(previous?.advisories, async () => {
      const installed = image.lastSuccess?.value;
      if (!installed) throw new DatabaseSourceError("unavailable");
      const major = Number(installed.version.split(".")[0]);
      const response = await fetch(`https://www.postgresql.org/support/security/${major}/`, {
        redirect: "error", signal: AbortSignal.timeout(10_000),
      });
      if (!response.ok) throw new DatabaseSourceError("unavailable");
      return { digest: installed.digest, items: postgresAdvisories(await response.text(), installed.version, major) };
    }, () => console.warn("PostgreSQL Railway · avis PostgreSQL non confirmés pour ce cycle."));
    const report: RailwayPostgresReport = { checkedAt, runId: process.env.GITHUB_RUN_ID ?? null, image, advisories };
    const expiresAt = new Date(Date.parse(checkedAt) + 365 * 24 * 60 * 60_000).toISOString();
    await db.prepare(`INSERT INTO wordpress_catalog(cache_key,data,expires_at) VALUES(?,?,?)
      ON CONFLICT(cache_key) DO UPDATE SET data=excluded.data,expires_at=excluded.expires_at
      WHERE wordpress_catalog.expires_at < excluded.expires_at`).run(key, JSON.stringify(report), expiresAt);
    saved = true;
    console.log(`Railway Postgres · image ${image.status} · avis PostgreSQL ${advisories.status}`);
  } finally {
    if (!saved) await release();
  }
}

main().catch(() => { console.error("La collecte PostgreSQL Railway a échoué."); process.exitCode = 1; })
  .finally(() => postgresPool().end());
