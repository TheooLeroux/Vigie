import { ApiError } from "../src/lib/http";
import { hostingStorage, readCatalogReports } from "../src/lib/hosting-storage";
import { postgresPool } from "../src/lib/storage";
import { mapConcurrent } from "../src/lib/updates/planning";
import { readInstalledBuildLog } from "../src/lib/updates/vercel-installed-build-log";
import { nextInstalledApi, nextInstalledLogs, nextInstalledProduction } from "../src/lib/updates/vercel-installed-fleet";
import { installedKey, matchesInstalledDeployment, type InstalledReport } from "../src/lib/vercel-installed-packages";
import { nextInstalledTargets, type NextInstalledTarget } from "../src/lib/vercel-installed-targets";

async function observe(target: NextInstalledTarget) {
  try {
    await nextInstalledApi(target, async api => {
      const current = await nextInstalledProduction(target, api);
      const key = installedKey(target.remoteId);
      const last = (await readCatalogReports<InstalledReport>([key])).get(key);
      if (last && matchesInstalledDeployment(last.manifest, current.expected)) {
        console.log(`Vercel ${target.name} · ${last.manifest.packages.length} versions vérifiées · ${last.manifest.deploymentId}.`);
        return;
      }
      if (last) console.log(`Vercel ${target.name} · ancien relevé écarté · ${last.manifest.deploymentId}.`);
      const proof = readInstalledBuildLog(await nextInstalledLogs(api, current.deployment.id), current.expected, "production");
      const after = await nextInstalledProduction(target, api);
      if (!matchesInstalledDeployment(proof.manifest, after.expected)) throw new ApiError("La production a changé pendant le relevé.", 409);
      const report: InstalledReport = { ...proof, checkedAt: new Date().toISOString(), runId: process.env.GITHUB_RUN_ID ?? null };
      const db = await hostingStorage();
      await db.prepare(`INSERT INTO wordpress_catalog(cache_key,data,expires_at) VALUES(?,?,?)
        ON CONFLICT(cache_key) DO UPDATE SET data=excluded.data,expires_at=excluded.expires_at`).run(
        key, JSON.stringify(report), new Date(Date.now() + 365 * 24 * 60 * 60_000).toISOString(),
      );
      console.log(`Vercel ${target.name} · ${proof.manifest.packages.length} versions vérifiées · ${proof.manifest.installedCount} paquets installés · ${proof.manifest.deploymentId}.`);
    });
    return true;
  } catch (error) {
    const status = error instanceof ApiError ? " (HTTP " + error.status + ")" : "";
    console.log(`Vercel ${target.name} · inventaire du déploiement actif non confirmé${status}.`);
    return false;
  }
}

mapConcurrent([...nextInstalledTargets], 5, observe)
  .then(results => console.log(`Vercel · ${results.filter(Boolean).length}/${results.length} inventaires Next.js confirmés.`))
  .catch(() => { console.error("La collecte des inventaires Next.js a échoué."); process.exitCode = 1; })
  .finally(() => postgresPool().end());
