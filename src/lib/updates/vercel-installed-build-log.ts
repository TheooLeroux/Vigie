import { createDecipheriv, createHash, createPrivateKey, createPublicKey, diffieHellman, hkdfSync } from "node:crypto";
import { gunzipSync } from "node:zlib";
import { ApiError } from "../http";
import { installedBuildManifest, matchesInstalledDeployment, type InstalledDeployment } from "../vercel-installed-packages";

const context = Buffer.from("vigie:installed-build-log:v2");
const marker = /(?:^|\n)VIGIE_INSTALLED_V2 ([a-f0-9]{64}) (\d{1,3})\/(\d{1,3}) ([A-Za-z0-9_-]{1,900})(?=$|\n)/g;

function open(sealed: string) {
  const credential = process.env.VIGIE_CONNECTOR_ENCRYPTION_KEY ?? "";
  if (!/^[a-f0-9]{64}$/i.test(credential)) throw new ApiError("Clé d’inventaire Vercel indisponible.", 503);
  const bytes = Buffer.from(sealed, "base64url");
  if (bytes.length <= 72 || bytes.length > 60_100) throw new ApiError("Inventaire Vercel hors limites.", 422);
  const seed = Buffer.from(hkdfSync("sha256", Buffer.from(credential, "hex"), Buffer.alloc(0), "vigie:installed-build-log:x25519:v2", 32));
  const privateKey = createPrivateKey({
    key: Buffer.concat([Buffer.from("302e020100300506032b656e04220420", "hex"), seed]), format: "der", type: "pkcs8",
  });
  const publicKey = createPublicKey({ key: bytes.subarray(0, 44), format: "der", type: "spki" });
  const salt = bytes.subarray(44, 56);
  const shared = diffieHellman({ privateKey, publicKey });
  const key = Buffer.from(hkdfSync("sha256", shared, salt, context, 32));
  const decipher = createDecipheriv("aes-256-gcm", key, salt);
  decipher.setAAD(context);
  decipher.setAuthTag(bytes.subarray(-16));
  const compressed = Buffer.concat([decipher.update(bytes.subarray(56, -16)), decipher.final()]);
  return installedBuildManifest.parse(JSON.parse(gunzipSync(compressed, { maxOutputLength: 512_000 }).toString("utf8")));
}

export function readInstalledBuildLog(events: unknown, expected: InstalledDeployment, environment: "preview" | "production") {
  if (!Array.isArray(events)) throw new ApiError("Journal du build Vercel non reconnu.", 422);
  const chunks = new Map<number, string>();
  let hash: string | undefined, total: number | undefined;
  for (const event of events) {
    const text = event?.text ?? event?.payload?.text;
    if (typeof text !== "string") continue;
    for (const [, digest, ordinal, count, part] of text.trim().matchAll(marker)) {
      const index = Number(ordinal), length = Number(count);
      if (hash && hash !== digest || total !== undefined && total !== length ||
          length > 100 || index < 1 || index > length || chunks.has(index) && chunks.get(index) !== part) {
        throw new ApiError("Fragments d’inventaire Vercel incohérents.", 422);
      }
      hash = digest;
      total = length;
      chunks.set(index, part);
    }
  }
  if (!hash || chunks.size !== total) throw new ApiError("Inventaire absent ou incomplet dans ce build Vercel.", 404);
  const sealed = [...chunks.entries()].sort(([a],[b]) => a - b).map(([, part]) => part).join("");
  if (createHash("sha256").update(sealed).digest("hex") !== hash) throw new ApiError("Empreinte de l’inventaire Vercel invalide.", 422);
  const manifest = open(sealed);
  if (!matchesInstalledDeployment(manifest, expected) || manifest.environment !== environment) {
    throw new ApiError("Inventaire Vercel réutilisé depuis un autre déploiement.", 409);
  }
  return { manifest, digest: hash };
}
