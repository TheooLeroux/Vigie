import { ApiError } from "../http";
import { installedBuildManifest, matchesInstalledDeployment, type InstalledDeployment } from "../vercel-installed-packages";
import { readInstalledBuildPayload } from "./installed-build-log";

export function readInstalledBuildLog(events: unknown, expected: InstalledDeployment, environment: "preview" | "production", allowPartial = false) {
  if (!Array.isArray(events)) throw new ApiError("Journal du build Vercel non reconnu.", 422);
  const lines = events.flatMap(event => {
    const text = event?.text ?? event?.payload?.text;
    return typeof text === "string" ? text.split(/\r?\n/).map(line => line.trim()) : [];
  });
  // Prebuild hooks can emit inventories for abandoned attempts. The worker
  // emits its final one immediately after confirming the tested lock.
  const confirmed = lines.indexOf("VIGIE_NPM_OK");
  const final = lines.slice(confirmed + 1);
  const hasFinal = confirmed > 0 && /^VIGIE_NPM_LOCK [a-f0-9]{64}$/.test(lines[confirmed - 1]) &&
    lines.lastIndexOf("VIGIE_NPM_OK") === confirmed && final.some(line => line.startsWith("VIGIE_INSTALLED_V2 "));
  const { payload, digest } = readInstalledBuildPayload(hasFinal ? final : lines, "Vercel");
  const manifest = installedBuildManifest.parse(payload);
  if (manifest.graph && !allowPartial) throw new ApiError("Inventaire physique sans confirmation du graphe des dépendances.", 422);
  if (!matchesInstalledDeployment(manifest, expected) || manifest.environment !== environment) {
    throw new ApiError("Inventaire Vercel réutilisé depuis un autre déploiement.", 409);
  }
  return { manifest, digest };
}
