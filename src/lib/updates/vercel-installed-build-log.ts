import { ApiError } from "../http";
import { installedBuildManifest, matchesInstalledDeployment, type InstalledDeployment } from "../vercel-installed-packages";
import { readInstalledBuildPayload } from "./installed-build-log";

export function readInstalledBuildLog(events: unknown, expected: InstalledDeployment, environment: "preview" | "production") {
  if (!Array.isArray(events)) throw new ApiError("Journal du build Vercel non reconnu.", 422);
  const lines = events.flatMap(event => {
    const text = event?.text ?? event?.payload?.text;
    return typeof text === "string" ? [text] : [];
  });
  const { payload, digest } = readInstalledBuildPayload(lines, "Vercel");
  const manifest = installedBuildManifest.parse(payload);
  if (!matchesInstalledDeployment(manifest, expected) || manifest.environment !== environment) {
    throw new ApiError("Inventaire Vercel réutilisé depuis un autre déploiement.", 409);
  }
  return { manifest, digest };
}
