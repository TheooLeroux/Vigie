import { Client } from "pg";
import { z } from "zod";
import { claimHostingObservation, hostingStorage, readCatalogReports } from "../src/lib/hosting-storage";
import { ExtensionCatalogError, postgresAdvisories, readExtensionAdvisories, supabaseDiagnostics } from "../src/lib/supabase-advisories";
import {
  extensionInventoryKey, supabaseMonitorKey, supabaseMonitorInterval, supabaseTargets,
  type SupabaseBuild, type SupabaseInventory, type SupabaseReading, type SupabaseReport, type SupabaseSourceStatus, type SupabaseTarget,
} from "../src/lib/supabase-monitor";
import { postgresPool } from "../src/lib/storage";
import { readPgvectorAdvisories } from "../src/lib/pgvector-advisories";

class SourceError extends Error {
  constructor(readonly status: SupabaseSourceStatus) { super(status); }
}

async function source<T>(last: SupabaseReading<T> | undefined, read: () => Promise<T>): Promise<SupabaseReading<T>> {
  try {
    const value = await read();
    const at = new Date().toISOString();
    return { status: "ok", checkedAt: at, lastSuccess: { at, value } };
  } catch (error) {
    if (error instanceof ExtensionCatalogError) console.warn(error.message);
    return { status: error instanceof SourceError ? error.status : "error", checkedAt: new Date().toISOString(), lastSuccess: last?.lastSuccess };
  }
}

async function readSql(target: SupabaseTarget): Promise<SupabaseInventory> {
  const password = process.env[target.passwordKey];
  const ca = process.env.VIGIE_NES_SUPABASE_CA;
  if (!password || !ca) throw new SourceError("not_configured");
  const user = target.role ?? "vigie_supabase_monitor";
  const client = new Client({
    host: target.poolerHost, user: `${user}.${target.ref}`, database: "postgres", password, port: 5432, application_name: "vigie-supabase-monitor",
    ssl: { ca, rejectUnauthorized: true }, connectionTimeoutMillis: 10_000, query_timeout: 8_000,
  });
  const start = performance.now();
  try {
    await client.connect();
    const { rows } = await client.query<{ version: string; version_num: number; banner: string; extensions: SupabaseInventory["extensions"] }>(`
      SELECT current_setting('server_version') AS version, current_setting('server_version_num')::integer AS version_num, version() AS banner,
        (SELECT coalesce(json_agg(json_build_object('name', e.extname, 'version', e.extversion, 'availableVersions',
          ARRAY(SELECT a.version FROM pg_catalog.pg_available_extension_versions a WHERE a.name = e.extname ORDER BY a.version)
        ) ORDER BY e.extname), '[]'::json) FROM pg_catalog.pg_extension e) AS extensions
    `);
    const row = rows[0];
    return { version: row.version, major: Math.floor(row.version_num / 10_000), extensions: row.extensions,
      serverBits: Number(row.banner.match(/\b(32|64)-bit\b/)?.[1]) || undefined, elapsedMs: Math.round(performance.now() - start) };
  } catch (error) {
    const code = (error as { code?: string }).code ?? "";
    if (/^(28|42501)/.test(code)) throw new SourceError("access_denied");
    if (/^(08|57P0|E(?:CONN|TIMEDOUT|HOST|PIPE|AI_AGAIN|NET)|ENOTFOUND)/.test(code) ||
      /timeout/i.test(error instanceof Error ? error.message : "")) throw new SourceError("unavailable");
    throw error;
  } finally { await client.end().catch(() => undefined); }
}

async function supabaseApi(target: SupabaseTarget, path: "" | "/advisors/security") {
  const token = process.env[target.managementKey];
  if (!token) throw new SourceError("not_configured");
  const url = `https://api.supabase.com/v1/projects/${target.ref}${path}`;
  const response = await fetch(url, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(10_000), redirect: "error" });
  if (response.status === 401 || response.status === 403) throw new SourceError("access_denied");
  if (!response.ok) throw new SourceError("unavailable");
  return response.json();
}

const buildSchema = z.object({ ref: z.string(), status: z.string().min(1),
  database: z.object({ version: z.string().min(1) }) });
async function readBuild(target: SupabaseTarget): Promise<SupabaseBuild> {
  const { ref, status, database } = buildSchema.parse(await supabaseApi(target, ""));
  if (ref !== target.ref) throw new SourceError("error");
  return { version: database.version, status };
}

async function observeTarget(db: Awaited<ReturnType<typeof hostingStorage>>, target: SupabaseTarget) {
  const key = supabaseMonitorKey(target);
  const release = await claimHostingObservation(key, supabaseMonitorInterval);
  if (!release) return;
  let saved = false;
  try {
    const checkedAt = new Date().toISOString();
    const previous = (await readCatalogReports<SupabaseReport>([key])).get(key);
    const [sql, build, advisors] = await Promise.all([
      source(previous?.sql, () => readSql(target)), source(previous?.build, () => readBuild(target)),
      source(previous?.advisors, async () => supabaseDiagnostics(await supabaseApi(target, "/advisors/security"))),
    ]);
    const inventory = sql.lastSuccess?.value;
    const [postgres, extensions] = await Promise.all([
      source(previous?.postgres, async () => {
        if (!inventory) throw new SourceError("unavailable");
        const response = await fetch(`https://www.postgresql.org/support/security/${inventory.major}/`, {
          signal: AbortSignal.timeout(10_000), redirect: "error",
        });
        if (!response.ok) throw new SourceError("unavailable");
        return { version: inventory.version, items: postgresAdvisories(await response.text(), inventory.version, inventory.major) };
      }),
      source(previous?.extensions, async () => {
        if (!inventory) throw new SourceError("unavailable");
        const token = process.env.GITHUB_TOKEN;
        if (!token) throw new SourceError("not_configured");
        const vector = inventory.extensions.find(extension => extension.name === "vector");
        const [catalog, pgvector] = await Promise.all([
          readExtensionAdvisories(inventory.extensions, token),
          vector ? readPgvectorAdvisories(vector.version, inventory.serverBits).catch(error => {
            if (error instanceof ExtensionCatalogError) throw error;
            throw new ExtensionCatalogError("Le catalogue PostgreSQL CNA de pgvector est indisponible.");
          }) : [],
        ]);
        return { inventory: extensionInventoryKey(inventory.extensions), items: [...catalog.items, ...pgvector],
          uncovered: catalog.uncovered.filter(name => name !== "vector") };
      }),
    ]);
    const expiresAt = new Date(Date.parse(checkedAt) + 365 * 24 * 60 * 60_000).toISOString();
    const report: SupabaseReport = { checkedAt, runId: process.env.GITHUB_RUN_ID ?? null, sql, build, advisors, postgres, extensions };
    await db.prepare(`INSERT INTO wordpress_catalog(cache_key,data,expires_at) VALUES(?,?,?)
      ON CONFLICT(cache_key) DO UPDATE SET data=excluded.data,expires_at=excluded.expires_at
      WHERE wordpress_catalog.expires_at < excluded.expires_at`).run(key, JSON.stringify(report), expiresAt);
    saved = true;
    console.log(`Supabase ${target.name} · SQL ${sql.status} · build ${build.status} · diagnostics ${advisors.status} · PostgreSQL ${postgres.status} · extensions ${extensions.status}`);
  } finally {
    if (!saved) await release();
  }
}

async function main() {
  const db = await hostingStorage();
  const projects = await db.prepare("SELECT id FROM projects WHERE workspace='live'").all() as { id: string }[];
  const active = new Set(projects.map(({ id }) => id));
  const targets = supabaseTargets.filter(target => target.projectIds.some(id => active.has(id)));
  const results = await Promise.allSettled(targets.map(target => observeTarget(db, target)));
  for (const [index, result] of results.entries()) {
    if (result.status === "rejected") {
      console.error(`Supabase ${targets[index].name} · publication du relevé en échec.`);
      process.exitCode = 1;
    }
  }
}

main().catch(() => { console.error("La collecte Supabase a échoué."); process.exitCode = 1; })
  .finally(() => postgresPool().end());
