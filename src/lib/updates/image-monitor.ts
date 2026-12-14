import { mkdtemp, readFile, rm, lstat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { ApiError } from "../http";
import { deployedImageReference } from "../image-reference";
import type { AutomaticControl } from "../automatic-control-state";
import { parseTrivy, securityCheck } from "./security";
import { runCommand } from "./process";
import { uniqueImageFindings } from "./image-policy";

const packageReport = z.object({ Results: z.array(z.object({
  Type: z.string().max(80).optional(),
  Packages: z.array(z.object({ Name: z.string().min(1).max(512), Version: z.string().min(1).max(256) })).nullish(),
})) });

function imagePackages(raw: string) {
  const parsed = packageReport.safeParse(JSON.parse(raw));
  if (!parsed.success) return [];
  const inventory = new Map<string, {name:string; version:string; origin:string}>();
  for (const result of parsed.data.Results) for (const item of result.Packages || []) {
    const origin = "Image déployée · " + (result.Type || "Trivy");
    inventory.set(JSON.stringify([origin, item.Name, item.Version]), { name: item.Name, version: item.Version, origin });
    if (inventory.size > 5000) return [];
  }
  return [...inventory.values()];
}

export async function scanDeployedImage(image: string, execute = runCommand, cacheDirectory?: string): Promise<Pick<AutomaticControl, "checks" | "updates" | "warnings" | "securityCoverage">> {
  if (deployedImageReference(image, image.split("@")[1]) !== image) throw new ApiError("L’image doit être liée à une empreinte de déploiement et à un registre public pris en charge.");
  const folder = await mkdtemp(join(tmpdir(), "vigie-image-monitor-"));
  try {
    const path = join(folder, "report.json");
    // Remote inspection downloads layers only. It never starts the image or
    // mounts a Docker socket, and it receives no hosting/GitHub credentials.
    await execute("trivy", ["image", "--image-src", "remote", "--scanners", "vuln", "--list-all-pkgs", "--format", "json", "--output", path, "--quiet", "--exit-code=0", "--cache-dir", cacheDirectory || folder, "--timeout=5m", "--max-image-size=2GB", image], {
      cwd: folder, env: { NODE_ENV: "production", PATH: process.env.PATH, HOME: folder, TMPDIR: folder, DOCKER_CONFIG: folder }, timeout: 360_000,
    });
    const info = await lstat(path);
    if (!info.isFile() || info.size > 64 * 1024 * 1024) throw new ApiError("Le rapport d’image dépasse le budget de lecture ou n’est pas un fichier.", 502);
    const raw = await readFile(path, "utf8");
    const findings = uniqueImageFindings(parseTrivy(raw, true).map(finding => ({ ...finding, usage: "runtime" as const })));
    const inventory = imagePackages(raw);
    const limitations = inventory.length ? [] : ["Liste des paquets de l’image indisponible."];
    return { checks: [securityCheck("Trivy", "before", image, findings)], updates: [],
      warnings: ["Paquets identifiés dans l’image déployée. Les volumes, la configuration et le code métier ne sont pas analysés.", ...limitations],
      securityCoverage: { scope: "image", limitations, inventory, packages: inventory.length || undefined } };
  } catch (error) {
    if (error instanceof ApiError) throw error;
    throw new ApiError("L’image publique ou son rapport de vulnérabilités n’est pas accessible. Vérifier l’empreinte et les droits du registre.", 502);
  } finally { await rm(folder, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }); }
}
