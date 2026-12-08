import { getCache } from "@vercel/functions";
import { claimHostingObservation, hostingStorage } from "./hosting-storage";
import { currentWatch, securityWatchSnapshotKey, type ProjectFinding, type SecurityWatchSnapshot } from "./security-watch";
import { transaction } from "./storage";
import { securityWatch } from "./security-watch-data";

const runtimeKey = "vigie:security-watch:1:live";
const trackingKey = "security-watch:history:1:live";
const refreshIntervalMs = 14 * 60_000;
const snapshotLifetime = 24 * 60 * 60_000;
type WatchEntry = { snapshot: SecurityWatchSnapshot; expiresAt: string };
type WatchCache = Pick<ReturnType<typeof getCache>, "get" | "set">;

function runtimeWatchCache(): WatchCache | undefined {
  if (process.env.VERCEL === "1" && process.env.VERCEL_ENV === "production") return getCache();
}

export async function loadSecurityWatchSnapshot(minimumRevision?: string | null, cache = runtimeWatchCache()): Promise<{
  snapshot: SecurityWatchSnapshot | null;
  source: "cache" | "neon";
}> {
  if (cache && minimumRevision !== null) {
    const entry = await cache.get(runtimeKey).catch(() => null) as WatchEntry | null;
    const expires = Date.parse(entry?.expiresAt ?? "");
    if (entry?.snapshot?.watch && expires > Date.now() &&
      (!minimumRevision || expires >= Date.parse(minimumRevision))) {
      return { snapshot: { ...entry.snapshot, watch: currentWatch(entry.snapshot.watch) }, source: "cache" };
    }
  }
  try {
    const db = await hostingStorage();
    const row = await db.prepare("SELECT data FROM wordpress_catalog WHERE cache_key=? AND expires_at>?")
      .get(securityWatchSnapshotKey, new Date().toISOString()) as { data: string } | undefined;
    const snapshot: SecurityWatchSnapshot | null = row ? JSON.parse(row.data) : null;
    return { snapshot: snapshot && { ...snapshot, watch: currentWatch(snapshot.watch) }, source: "neon" };
  } catch {
    return { snapshot: null, source: "neon" };
  }
}

export async function readSecurityWatchSnapshot() {
  return (await loadSecurityWatchSnapshot()).snapshot;
}

export async function maintainSecurityWatchFallback(signal: AbortSignal, cache = runtimeWatchCache()) {
  const cached = await cache?.get(runtimeKey).catch(() => null) as WatchEntry | null | undefined;
  const age = (snapshot?: SecurityWatchSnapshot | null) => Date.now() - Date.parse(snapshot?.savedAt ?? "");
  const cachedAge = age(cached?.snapshot);
  if (cached?.snapshot.watch.coverage && cachedAge >= 0 && cachedAge < refreshIntervalMs) return;
  if (signal.aborted) return;
  const { snapshot } = await loadSecurityWatchSnapshot(null, cache);
  const storedAge = age(snapshot);
  if (snapshot?.watch.coverage && storedAge >= 0 && storedAge < 25 * 60_000) {
    if (cache && snapshot.savedAt !== cached?.snapshot.savedAt) {
      const expiresAt = new Date(Date.parse(snapshot.savedAt) + snapshotLifetime).toISOString();
      await cacheSnapshot(cache, snapshot, expiresAt);
    }
    return;
  }
  await refreshSecurityWatchSnapshot(signal, cache);
}

async function cacheSnapshot(cache: WatchCache, snapshot: SecurityWatchSnapshot, expiresAt: string) {
  if (Buffer.byteLength(JSON.stringify(snapshot)) < 1_950_000) {
    await cache.set(runtimeKey, { snapshot, expiresAt }, { ttl: 20 * 60, name: "Vigie · veille sécurité" })
      .catch(() => console.warn("Vigie : publication du cache Vercel indisponible."));
  }
}

export async function refreshSecurityWatchSnapshot(signal: AbortSignal, cache = runtimeWatchCache(), required = false) {
  if (signal.aborted) return;
  // A recently published snapshot covers this tick without acquiring a SQL lease.
  const cached = await cache?.get(runtimeKey).catch(() => null) as WatchEntry | null | undefined;
  const age = Date.now() - Date.parse(cached?.snapshot?.savedAt ?? "");
  if (cached?.snapshot?.watch?.coverage && age >= 0 && age < refreshIntervalMs &&
    Date.parse(cached.expiresAt) > Date.now()) return;
  if (signal.aborted) return;
  // The cron ticks every five minutes. Keep the lease across successful runs
  // to rebuild about every 15 minutes, allowing one minute of scheduling jitter.
  const release = await claimHostingObservation("security-watch", refreshIntervalMs);
  if (!release) return;
  let published = false;
  try {
    const started = Date.now();
    const db = await hostingStorage();
    const row = await db.prepare("SELECT data FROM wordpress_catalog WHERE cache_key=?").get(trackingKey) as { data: string } | undefined;
    const previous: ProjectFinding[] = row ? JSON.parse(row.data) : [];
    const { tracking, ...watch } = await securityWatch("live", signal, previous);
    if (signal.aborted || !watch.coverage) {
      if (required) throw new Error("Les relevés du parc sont indisponibles.");
      return;
    }
    const snapshot: SecurityWatchSnapshot = { savedAt: new Date(started).toISOString(), watch };
    const expiresAt = new Date(started + snapshotLifetime).toISOString();
    const data = JSON.stringify(snapshot);
    const result = await transaction(async () => {
      const saved = await db.prepare("INSERT INTO wordpress_catalog(cache_key,data,expires_at) VALUES(?,?,?) ON CONFLICT(cache_key) DO UPDATE SET data=excluded.data,expires_at=excluded.expires_at WHERE wordpress_catalog.expires_at<excluded.expires_at")
        .run(securityWatchSnapshotKey, data, expiresAt);
      if (saved.changes) await db.prepare("INSERT INTO wordpress_catalog(cache_key,data,expires_at) VALUES(?,?,?) ON CONFLICT(cache_key) DO UPDATE SET data=excluded.data")
        .run(trackingKey, JSON.stringify(tracking), "9999-12-31T00:00:00.000Z");
      return saved;
    });
    published = true;
    if (result.changes && cache) await cacheSnapshot(cache, snapshot, expiresAt);
  } finally {
    if (!published) await release();
  }
}
