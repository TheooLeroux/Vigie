import { lookup } from "node:dns/promises";
import { request } from "node:https";
import { observerUrl, parseObserverPayload, publicAddress } from "../src/lib/connectors/wordpress-observer";
import { inventoryFingerprint } from "./pilot-wp-inventory-fingerprint";

class PilotFailure extends Error {}

async function main() {
  const packet = JSON.parse(process.env.VIGIE_PILOT_REQUEST ?? "{}");
  if (!packet.headers) throw new PilotFailure("Demande de lecture absente.");
  const at = Number(packet.headers["X-Vigie-Time"]);
  const age = Math.floor(Date.now() / 1000) - at;
  if (!Number.isFinite(age) || age < 0 || age > 110) throw new PilotFailure("Demande expirée avant envoi.");
  const target = await observerUrl(packet.site);
  const addresses = await lookup(target.hostname, { all: true });
  if (!addresses.length || addresses.some(item => !publicAddress(item.address))) throw new PilotFailure("Adresse non admissible.");
  const address = addresses.find(item => item.family === 4) ?? addresses[0];
  const body = JSON.stringify({ refresh: false });
  const data = await new Promise<Buffer>((resolve, reject) => {
    const req = request({
      hostname: address.address, family: address.family, servername: target.hostname, port: 443,
      path: target.pathname + target.search, method: "POST", signal: AbortSignal.timeout(45_000),
      headers: { ...packet.headers, Host: target.hostname, "Content-Length": Buffer.byteLength(body) },
    }, response => {
      if (response.statusCode !== 200) {
        reject(new PilotFailure(`Le point de collecte a répondu HTTP ${response.statusCode}.`));
        response.destroy();
        return;
      }
      const chunks: Buffer[] = [];
      let size = 0;
      response.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > 2_000_000) {
          reject(new PilotFailure("Réponse trop volumineuse."));
          response.destroy();
        } else chunks.push(chunk);
      });
      response.on("error", reject);
      response.on("end", () => resolve(Buffer.concat(chunks)));
    });
    req.on("error", reject);
    req.end(body);
  });
  const inventory = parseObserverPayload(JSON.parse(data.toString("utf8")), packet.headers["X-Vigie-Nonce"], packet.root);
  if (inventory.collectionMode !== "normal" || !inventory.wordpress?.version || !inventory.php?.version) {
    throw new PilotFailure("Inventaire incomplet.");
  }
  if (inventoryFingerprint(inventory) !== packet.expected) throw new PilotFailure("Écart avec la fiche Vigie.");
  console.log("HTTP 200. Cœur, PHP, extensions et thèmes identiques à la fiche Vigie.");
}

main().catch(error => {
  console.error(error instanceof PilotFailure ? error.message : "La connexion ou la validation de la réponse a échoué.");
  process.exitCode = 1;
});
