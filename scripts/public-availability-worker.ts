import { observeAvailability, pilotAvailabilityKey } from "../src/lib/availability-pilot";
import { claimHostingObservation, hostingStorage } from "../src/lib/hosting-storage";
import { postgresPool } from "../src/lib/storage";

async function main() {
  if (!process.env.DATABASE_URL) throw new Error("Configuration manquante.");
  try {
    const key = pilotAvailabilityKey;
    const release = await claimHostingObservation(key, 4 * 60_000);
    if (!release) return;
    try {
      const report = await observeAvailability();
      const expiresAt = new Date(Date.parse(report.checkedAt) + 60 * 60_000).toISOString();
      const db = await hostingStorage();
      await db.prepare(`INSERT INTO wordpress_catalog(cache_key,data,expires_at) VALUES(?,?,?)
        ON CONFLICT(cache_key) DO UPDATE SET data=excluded.data,expires_at=excluded.expires_at
        WHERE wordpress_catalog.expires_at<excluded.expires_at`).run(key, JSON.stringify(report), expiresAt);
      console.log(`Site témoin · ${report.state} · HTTP ${report.status ?? "sans réponse"} · ${report.checkedAt}.`);
    } catch (error) {
      await release();
      throw error;
    }
  } finally { await postgresPool().end(); }
}

main().catch(() => {
  console.error("La publication du relevé de disponibilité a échoué.");
  process.exitCode = 1;
});
