import { appendFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { readPublicFeed } from "../src/lib/public-advisory-feed";

async function main() {
  const { items, checkedAt } = await readPublicFeed(process.env.GITHUB_TOKEN);
  if (!items.length) throw new Error("La collecte réelle a renvoyé zéro avis actif.");
  if (new Set(items.map(item => item.id)).size !== items.length) throw new Error("Identifiants en double.");
  if (items.some((item, index) => index > 0 && item.publishedAt > items[index - 1].publishedAt)) {
    throw new Error("Les avis ne sont pas classés du plus récent au plus ancien.");
  }
  const digest = createHash("sha256").update(JSON.stringify(items)).digest("hex");
  const summary = [
    "### Collecte des avis publics", "",
    `Lecture du ${checkedAt}. ${items.length} avis actifs sur la première page des 30 derniers avis examinés par GitHub.`,
    "", `Empreinte SHA-256 du résultat normalisé · \`${digest}\``,
    "", "Cinq premiers avis", "",
    ...items.slice(0, 5).map(item => `- [${item.id}](${item.url}) · ${item.publishedAt}`), "",
  ].join("\n");
  console.log(summary);
  if (process.env.GITHUB_STEP_SUMMARY) await appendFile(process.env.GITHUB_STEP_SUMMARY, summary);
}

main().catch(error => {
  console.error(error instanceof Error ? error.message : "Échec de la collecte.");
  process.exitCode = 1;
});
