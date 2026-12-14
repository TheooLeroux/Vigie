import { ApiError } from "../src/lib/http";
import { resolveTailscaleCandidates } from "../src/lib/updates/image-registry";
import { tailscaleChannel } from "../src/lib/updates/image-policy";

// Exercise the production reader even if the Railway runtime probe fails.
// No deployment identity, client credentials or active version is required.
async function checkCatalogue() {
  if (!process.env.VIGIE_RELEASES_READ_TOKEN) throw new Error("Missing GitHub token");
  let versions = 0, stable = false;
  for await (const image of resolveTailscaleCandidates("0.0.0")) {
    if (image.version) versions++;
    if (image.channel === tailscaleChannel) stable = true;
  }
  if (!versions || !stable) throw new ApiError("Aucun manifeste versionné ou canal stable non confirmé.", 502);
  console.log(`Accès aux versions GitHub et au registre Docker confirmé. Canal stable et ${versions} manifeste(s) versionné(s) vérifiés. Aucun accès à Railway.`);
}

checkCatalogue().catch(error => {
  console.error(error instanceof ApiError ? error.message : "Lecture du catalogue Tailscale non confirmée.");
  process.exitCode = 1;
});
