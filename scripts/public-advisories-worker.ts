import { refreshPublicAdvisories } from "../src/lib/public-advisory-store";
import { postgresPool } from "../src/lib/storage";

async function main() {
  if (!process.env.DATABASE_URL) throw new Error("Configuration manquante.");
  try {
    const feed = await refreshPublicAdvisories(process.env.GITHUB_TOKEN);
    if (!feed) {
      console.log("Collecte des avis déjà réservée ou récente.");
      return;
    }
    const latest = feed.items[0];
    console.log(`${feed.items.length} avis publics enregistrés à ${feed.checkedAt}. Plus récent · ${latest.id} · ${latest.publishedAt}.`);
  } finally {
    await postgresPool().end();
  }
}

main().catch(() => {
  console.error("La collecte des avis publics a échoué. Le dernier relevé valide reste disponible.");
  process.exitCode = 1;
});
