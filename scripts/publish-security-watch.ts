import { publishSecurityWatchSnapshot } from "../src/lib/security-watch-publication";
import { isPostgres, postgresPool } from "../src/lib/storage";

async function main() {
  if (!isPostgres() || !process.env.VIGIE_CONNECTOR_ENCRYPTION_KEY) throw new Error("Configuration manquante.");
  try {
    await publishSecurityWatchSnapshot(AbortSignal.timeout(120_000));
  } finally { await postgresPool().end(); }
}

main().catch(() => {
  console.error("La synthèse du parc doit être reprise. Le dernier relevé reste visible.");
  process.exitCode = 1;
});
