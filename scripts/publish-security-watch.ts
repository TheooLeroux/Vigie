import { refreshSecurityWatchSnapshot } from "../src/lib/security-watch-cache";
import { postgresPool } from "../src/lib/storage";

async function main() {
  if (!process.env.DATABASE_URL || !process.env.VIGIE_CONNECTOR_ENCRYPTION_KEY) throw new Error("Configuration manquante.");
  try {
    await refreshSecurityWatchSnapshot(AbortSignal.timeout(120_000), undefined, true);
  } finally {
    await postgresPool().end();
  }
}

main().catch(() => {
  console.error("Le dernier bilan reste affiché. Sa publication sera reprise.");
  process.exitCode = 1;
});
