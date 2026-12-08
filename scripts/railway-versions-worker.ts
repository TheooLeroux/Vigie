import { appendFile } from "node:fs/promises";
import { collectRailwayProductionVersions, planRailwayVersions } from "../src/lib/railway-version-observations";
import { isPostgres, postgresPool } from "../src/lib/storage";
import { reportWatchResult } from "./watch-workflow-result";

async function main() {
  if (!isPostgres() || !process.env.VIGIE_CONNECTOR_ENCRYPTION_KEY) throw new Error("Configuration manquante.");
  try {
    if (process.argv.includes("--plan")) {
      const plan = await planRailwayVersions();
      if (process.env.GITHUB_OUTPUT) await appendFile(process.env.GITHUB_OUTPUT, `needed=${plan.needed}\nimages=${plan.images}\n`);
      return;
    }
    if (process.argv.includes("--dry-run")) {
      const report = await collectRailwayProductionVersions(undefined, undefined, observation => console.log(JSON.stringify(observation)));
      console.log(JSON.stringify({ summary: report }));
      process.exitCode = report.failed ? 1 : 0;
      return;
    }
    const report = await collectRailwayProductionVersions();
    process.exitCode = await reportWatchResult("Versions des services Railway déployés", report);
  } finally { await postgresPool().end(); }
}

main().catch(() => {
  console.error("La collecte des versions Railway a échoué. Les derniers relevés restent disponibles.");
  process.exitCode = 1;
});
