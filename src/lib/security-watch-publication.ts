import { claimHostingObservation, hostingStorage } from "./hosting-storage";
import { securityWatchSnapshotKey, type ProjectFinding, type SecurityWatchSnapshot } from "./security-watch";
import { transaction } from "./storage";
import { securityWatch } from "./security-watch-data";

const trackingKey = "security-watch:history:1:live";
const refreshIntervalMs = 14 * 60_000;
const snapshotLifetime = 24 * 60 * 60_000;

export async function publishSecurityWatchSnapshot(signal: AbortSignal) {
  if (signal.aborted) return;
  // Keep the reservation after publication so five-minute cycles publish about every fifteen minutes.
  const release = await claimHostingObservation("security-watch", refreshIntervalMs);
  if (!release) return;
  let published = false;
  try {
    const started = Date.now();
    const db = await hostingStorage();
    const row = await db.prepare("SELECT data FROM wordpress_catalog WHERE cache_key=?").get(trackingKey) as { data: string } | undefined;
    const previous: ProjectFinding[] = row ? JSON.parse(row.data) : [];
    const { tracking, ...watch } = await securityWatch("live", signal, previous);
    if (signal.aborted || !watch.coverage) throw new Error("Les relevés du parc sont indisponibles.");
    const snapshot: SecurityWatchSnapshot = { savedAt: new Date(started).toISOString(), watch };
    const expiresAt = new Date(started + snapshotLifetime).toISOString();
    await transaction(async () => {
      const saved = await db.prepare("INSERT INTO wordpress_catalog(cache_key,data,expires_at) VALUES(?,?,?) ON CONFLICT(cache_key) DO UPDATE SET data=excluded.data,expires_at=excluded.expires_at WHERE wordpress_catalog.expires_at<excluded.expires_at")
        .run(securityWatchSnapshotKey, JSON.stringify(snapshot), expiresAt);
      if (saved.changes) await db.prepare("INSERT INTO wordpress_catalog(cache_key,data,expires_at) VALUES(?,?,?) ON CONFLICT(cache_key) DO UPDATE SET data=excluded.data")
        .run(trackingKey, JSON.stringify(tracking), "9999-12-31T00:00:00.000Z");
    });
    published = true;
  } finally {
    if (!published) await release();
  }
}
