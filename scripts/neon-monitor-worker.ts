import { Client } from "pg";
import { claimHostingObservation, hostingStorage, readCatalogReports } from "../src/lib/hosting-storage";
import { neonMonitorInterval, neonMonitorKey, neonMonitorRole, neonTargets, neonVersion, type NeonInventory, type NeonReport } from "../src/lib/neon-monitor";
import { readPgvectorAdvisories } from "../src/lib/pgvector-advisories";
import { ExtensionCatalogError, postgresAdvisories, readExtensionAdvisories } from "../src/lib/supabase-advisories";
import { DatabaseSourceError, extensionInventoryKey, readDatabaseSource, type DatabaseReading } from "../src/lib/database-monitor";
import { postgresPool } from "../src/lib/storage";
import { activeDatabaseLinkTargets } from "../src/lib/project-databases";

type Target = (typeof neonTargets)[number];

function source<T>(last: DatabaseReading<T> | undefined, read: () => Promise<T>) {
  return readDatabaseSource(last, read, error => {
    if (error instanceof ExtensionCatalogError) console.warn(error.message);
  });
}

async function readSql(target: Target): Promise<NeonInventory> {
  const password = process.env[target.passwordKey];
  if (!password) throw new DatabaseSourceError("not_configured");
  const client = new Client({
    host: target.host, port: 5432, database: target.database, user: neonMonitorRole, password,
    ssl: { rejectUnauthorized: true }, enableChannelBinding: true,
    connectionTimeoutMillis: 12_000, query_timeout: 8_000, application_name: "vigie-neon-monitor",
  });
  const start = performance.now();
  try {
    await client.connect();
    await client.query("BEGIN READ ONLY");
    const { rows: [row] } = await client.query<{
      database: string; version: string; version_num: number; banner: string; extensions: NeonInventory["extensions"];
    }>(`
      SELECT current_database() AS database, current_setting('server_version') AS version,
        current_setting('server_version_num')::integer AS version_num, version() AS banner,
        (SELECT coalesce(json_agg(json_build_object('name', extname, 'version', extversion) ORDER BY extname),
          '[]'::json) FROM pg_catalog.pg_extension) AS extensions
    `);
    if (row.database !== target.database) throw new DatabaseSourceError("error");
    const elapsedMs = Math.round(performance.now() - start);
    await client.query("ROLLBACK");
    return { ...neonVersion(row.version, row.version_num), elapsedMs, extensions: row.extensions,
      serverBits: Number(row.banner.match(/\b(32|64)-bit\b/)?.[1]) || undefined };
  } catch (error) {
    const code = (error as { code?: string }).code ?? "";
    if (/^(28|42501)/.test(code)) throw new DatabaseSourceError("access_denied");
    if (/^(08|57P0|E(?:CONN|TIMEDOUT|HOST|PIPE|AI_AGAIN|NET)|ENOTFOUND)/.test(code) ||
      /timeout/i.test(error instanceof Error ? error.message : "")) throw new DatabaseSourceError("unavailable");
    throw error;
  } finally { await client.end().catch(() => undefined); }
}

const catalogs = new Map<number, Promise<string>>();
function postgresCatalog(major: number) {
  let catalog = catalogs.get(major);
  if (!catalog) {
    catalog = fetch(`https://www.postgresql.org/support/security/${major}/`, {
      signal: AbortSignal.timeout(10_000), redirect: "error",
    }).then(response => {
      if (!response.ok) throw new DatabaseSourceError("unavailable");
      return response.text();
    });
    catalogs.set(major, catalog);
  }
  return catalog;
}

async function observeTarget(db: Awaited<ReturnType<typeof hostingStorage>>, target: Target) {
  const key = neonMonitorKey(target);
  const release = await claimHostingObservation(key, neonMonitorInterval);
  if (!release) return;
  let saved = false;
  try {
    const checkedAt = new Date().toISOString();
    const previous = (await readCatalogReports<NeonReport>([key])).get(key);
    const sql = await source(previous?.sql, () => readSql(target));
    const inventory = sql.lastSuccess?.value;
    const [postgres, extensions] = await Promise.all([
      source(previous?.postgres, async () => {
        if (!inventory) throw new DatabaseSourceError("unavailable");
        const { version, major } = inventory;
        return { version, items: postgresAdvisories(await postgresCatalog(major), version, major) };
      }),
      source(previous?.extensions, async () => {
        if (!inventory) throw new DatabaseSourceError("unavailable");
        const token = process.env.GITHUB_TOKEN;
        if (!token) throw new DatabaseSourceError("not_configured");
        const vector = inventory.extensions.find(extension => extension.name === "vector");
        const [catalog, pgvector] = await Promise.all([
          readExtensionAdvisories(inventory.extensions, token),
          vector ? readPgvectorAdvisories(vector.version, inventory.serverBits) : [],
        ]);
        return { inventory: extensionInventoryKey(inventory.extensions), items: [...catalog.items, ...pgvector],
          uncovered: catalog.uncovered.filter(name => name !== "vector") };
      }),
    ]);
    const report: NeonReport = { checkedAt, runId: process.env.GITHUB_RUN_ID ?? null, sql, postgres, extensions };
    const expiresAt = new Date(Date.parse(checkedAt) + 365 * 24 * 60 * 60_000).toISOString();
    await db.prepare(`INSERT INTO wordpress_catalog(cache_key,data,expires_at) VALUES(?,?,?)
      ON CONFLICT(cache_key) DO UPDATE SET data=excluded.data,expires_at=excluded.expires_at
      WHERE wordpress_catalog.expires_at < excluded.expires_at`).run(key, JSON.stringify(report), expiresAt);
    saved = true;
    console.log(`Neon ${target.name} · SQL ${sql.status} · PostgreSQL ${postgres.status} · extensions ${extensions.status}`);
  } finally {
    if (!saved) await release();
  }
}

async function main() {
  const db = await hostingStorage();
  const projects = await db.prepare("SELECT id FROM projects WHERE workspace='live'").all() as { id: string }[];
  const active = new Set(projects.map(({ id }) => id));
  const linked = await activeDatabaseLinkTargets();
  const targets = neonTargets.filter(target => active.has(target.projectId) || linked.has("neon:" + target.ref));
  const results = await Promise.allSettled(targets.map(target => observeTarget(db, target)));
  for (const [index, result] of results.entries()) {
    if (result.status === "rejected") {
      console.error(`Neon ${targets[index].name} · publication du relevé en échec.`);
      process.exitCode = 1;
    }
  }
}

main().catch(() => { console.error("La collecte Neon a échoué."); process.exitCode = 1; })
  .finally(() => postgresPool().end());
