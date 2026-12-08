import { claimHostingObservation, hostingStorage, readCatalogReports } from "./hosting-storage";
import { readPublicFeed, type Feed } from "./public-advisory-feed";

const feedKey = "security-watch:public-advisories:1";
const refreshInterval = 14 * 60_000;
let bootstrapFeed: Feed | undefined;
let bootstrapRequest: Promise<Feed> | undefined;

export async function publicAdvisoriesForDashboard() {
  const saved = (await readCatalogReports<Feed>([feedKey])).get(feedKey);
  if (saved) return saved;

  // Keep the dashboard populated while the first Actions report is being deployed.
  if (bootstrapFeed && Date.now() - Date.parse(bootstrapFeed.checkedAt) < refreshInterval) return bootstrapFeed;
  bootstrapRequest ??= readPublicFeed()
    .then(feed => bootstrapFeed = feed)
    .finally(() => { bootstrapRequest = undefined; });
  return bootstrapRequest;
}

export async function refreshPublicAdvisories(token?: string) {
  const release = await claimHostingObservation(feedKey, refreshInterval);
  if (!release) return null;
  let published = false;
  try {
    const feed = await readPublicFeed(token);
    if (!feed.items.length) throw new Error("Le flux public ne contient aucun avis actif.");
    if (new Set(feed.items.map(item => item.id.toUpperCase())).size !== feed.items.length) {
      throw new Error("Le flux public contient des avis en double.");
    }
    const db = await hostingStorage();
    const expiresAt = new Date(Date.parse(feed.checkedAt) + 24 * 60 * 60_000).toISOString();
    await db.prepare(`INSERT INTO wordpress_catalog(cache_key,data,expires_at) VALUES(?,?,?)
      ON CONFLICT(cache_key) DO UPDATE SET data=excluded.data,expires_at=excluded.expires_at
      WHERE wordpress_catalog.expires_at<excluded.expires_at`).run(feedKey, JSON.stringify(feed), expiresAt);
    published = true;
    return feed;
  } finally {
    if (!published) await release();
  }
}
