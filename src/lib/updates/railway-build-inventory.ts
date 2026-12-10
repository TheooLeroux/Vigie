import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { z } from "zod";
import { deploymentEvidence } from "../connectors/railway-evidence";
import { ApiError } from "../http";
import { normalizeImageDigest } from "../image-reference";
import { installedCountsMatch, installedDigest, installedInventory, installedVersion } from "../vercel-installed-packages";
import { installedBuildPublicKey, readInstalledBuildPayload } from "./installed-build-log";
import { railwayUpdateRequest, readRailwayInstance } from "./providers";
import type { UpdateTarget } from "./types";

const npmLocks = z.enum(["package-lock.json", "npm-shrinkwrap.json"]);
const buildManifest = installedInventory.extend({
  schema: z.literal("vigie-railway-installed-v1"), requestId: z.uuid(), lockHash: installedDigest,
  manager: z.literal("npm"), managerVersion: installedVersion,
}).strict().refine(installedCountsMatch, "Inventaire Railway incomplet.");
const installedMarker = "VIGIE_INSTALLED_V2";
const logsQuery = `query VigieBuildInventory($deploymentId: String!, $filter: String!) {
  buildLogs(deploymentId: $deploymentId, limit: 500, filter: $filter) { message }
}`;

export async function railwayNpmBuildCommand(requestId: string, lockName: string) {
  const source = await readFile(join(process.cwd(), "scripts", "collect-installed-build-log.mjs"));
  const bundled = gzipSync(source).toString("base64");
  const loader = `
    import { gunzipSync } from "node:zlib";
    try {
      const [bundle, requestId, lockName, key] = process.argv.slice(1);
      const source = gunzipSync(Buffer.from(bundle, "base64")).toString("base64");
      const collector = await import("data:text/javascript;base64," + source);
      await collector.collectRailwayInstalledBuildLog(requestId, lockName, key);
    } catch {
      console.warn("Vigie : inventaire npm du build indisponible.");
    }
  `;
  // Railpack can reconstruct a command without its shell quotes. Every argument also has to survive whitespace splitting.
  const encoded = encodeURIComponent(loader).replace(/[!'()*]/g, character => "%" + character.charCodeAt(0).toString(16));
  return ["node", "--import=data:text/javascript," + encoded, "--eval=0", bundled,
    z.uuid().parse(requestId), npmLocks.parse(lockName), installedBuildPublicKey()].join(" ");
}

export type RailwayNpmBuild = {
  deploymentId: string;
  imageDigest: string;
  manifest: z.infer<typeof buildManifest>;
};

export function readRailwayBuildLog(events: unknown, requestId: string, lockHash: string) {
  const rows = z.array(z.object({ message: z.string().max(8192) })).max(500).parse(events);
  const lines = rows.flatMap(row => row.message.split(/\r?\n/).map(line => line.replace(/^#\d+\s+\d+(?:\.\d+)?\s+/, "")));
  const { payload } = readInstalledBuildPayload(lines, "Railway");
  const manifest = buildManifest.parse(payload);
  if (manifest.requestId !== requestId || manifest.lockHash !== lockHash) {
    throw new ApiError("Le relevé npm ne correspond pas à cette publication Railway.", 409);
  }
  return manifest;
}

const readers = { instance: readRailwayInstance, logs: railwayUpdateRequest };
export async function captureRailwayNpmBuild(target: UpdateTarget, deploymentId: string, requestId: string, lockHash: string, read = readers): Promise<RailwayNpmBuild | undefined> {
  if (target.provider !== "railway" || !z.uuid().safeParse(deploymentId).success || !z.uuid().safeParse(requestId).success) return;
  async function activeDigest() {
    const { serviceInstance } = await read.instance(target);
    const active = serviceInstance.activeDeployments;
    if (active?.length !== 1 || active[0].id !== deploymentId || active[0].status !== "SUCCESS" ||
      active[0].meta?.cliMessage !== "vigie-update-" + requestId) return null;
    return normalizeImageDigest(deploymentEvidence(active[0].meta)?.imageDigest);
  }
  const imageDigest = await activeDigest();
  if (!imageDigest) return;
  const result = await read.logs(target, logsQuery, { deploymentId, filter: installedMarker });
  const manifest = readRailwayBuildLog(result.buildLogs, requestId, lockHash);
  if (await activeDigest() !== imageDigest) return;
  return { deploymentId, imageDigest, manifest };
}
