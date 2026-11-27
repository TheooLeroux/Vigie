import { hostingStorage } from "./hosting-storage";

type Scope = "wordpress" | "vercel" | "railway" | "o2switch";

// An observation can originate in the web app. The next worker for that scope
// claims its opening once, including when a primary and a fallback cycle overlap.
export async function queueWatchAlert(scope: Scope, id: string, owner = "") {
  await (await hostingStorage()).prepare("INSERT INTO wordpress_catalog(cache_key,data,expires_at) VALUES(?,?,?) ON CONFLICT(cache_key) DO NOTHING")
    .run(`watch:opening:${scope}:${id}`, JSON.stringify(owner), "9999-12-31T00:00:00.000Z");
}

export async function clearWatchAlert(scope: Scope, id: string) {
  await (await hostingStorage()).prepare("DELETE FROM wordpress_catalog WHERE cache_key=?").run(`watch:opening:${scope}:${id}`);
}

export async function claimWatchAlerts(scope: Scope, projectId?: string) {
  const db = await hostingStorage();
  const prefix = `watch:opening:${scope}:%`;
  const removed = projectId
    ? await db.prepare("DELETE FROM wordpress_catalog WHERE cache_key LIKE ? AND data=?").run(prefix, JSON.stringify(projectId))
    : await db.prepare("DELETE FROM wordpress_catalog WHERE cache_key LIKE ?").run(prefix);
  return Number(removed.changes);
}
