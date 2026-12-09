import { getCache } from "@vercel/functions";
import { hostingStorage } from "./hosting-storage";
import { currentWatch, securityWatchSnapshotKey, type SecurityWatchSnapshot } from "./security-watch";

const runtimeKey = "vigie:security-watch:1:live";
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
    const row = await db.prepare("SELECT data,expires_at FROM wordpress_catalog WHERE cache_key=? AND expires_at>?")
      .get(securityWatchSnapshotKey, new Date().toISOString()) as { data: string; expires_at: string } | undefined;
    const snapshot: SecurityWatchSnapshot | null = row ? JSON.parse(row.data) : null;
    if (cache && row && snapshot?.watch.coverage && minimumRevision !== null &&
      (!minimumRevision || Date.parse(row.expires_at) >= Date.parse(minimumRevision)) &&
      Buffer.byteLength(JSON.stringify(snapshot)) < 1_950_000) {
      await cache.set(runtimeKey, { snapshot, expiresAt: row.expires_at }, { ttl: 14 * 60, name: "Vigie · veille sécurité" })
        .catch(() => console.warn("Vigie : cache de lecture de la veille indisponible."));
    }
    return { snapshot: snapshot && { ...snapshot, watch: currentWatch(snapshot.watch) }, source: "neon" };
  } catch {
    return { snapshot: null, source: "neon" };
  }
}

export async function readSecurityWatchSnapshot() {
  return (await loadSecurityWatchSnapshot()).snapshot;
}
