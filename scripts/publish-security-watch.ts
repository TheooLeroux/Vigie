import { refreshSecurityWatchSnapshot } from "../src/lib/security-watch-cache";
import { isPostgres, postgresPool } from "../src/lib/storage";

async function main() {
  if (!isPostgres() || !process.env.VIGIE_CONNECTOR_ENCRYPTION_KEY) throw new Error("Configuration manquante.");
  try {
    await refreshSecurityWatchSnapshot(AbortSignal.timeout(120_000), undefined, true);
  } finally { await postgresPool().end(); }
}

main().catch(() => {
  console.error("La synthèse du parc doit être reprise. Le dernier relevé reste visible.");
  process.exitCode = 1;
});
