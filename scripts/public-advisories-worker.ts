import { refreshPublicAdvisories } from "../src/lib/public-advisory-feed";
import { postgresPool } from "../src/lib/storage";

async function main() {
  if (!process.env.DATABASE_URL) throw new Error("Configuration manquante.");
  try {
    const feed = await refreshPublicAdvisories(process.env.GITHUB_TOKEN);
    if (!feed) {
      console.log("Collecte des avis déjà réservée ou récente.");
      return;
    }
    console.log(`Avis publics vérifiés jusqu’au ${feed.through}. ${feed.items.length} avis disponibles pour le dashboard.`);
  } finally {
    await postgresPool().end();
  }
}

main().catch(() => {
  console.error("La collecte des avis publics a échoué. Le dernier relevé valide reste disponible.");
  process.exitCode = 1;
});
