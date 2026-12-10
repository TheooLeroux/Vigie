import { database } from "../storage";
import { openConnectorSecret, sealConnectorSecret } from "../connector-secrets";
import type { Files } from "./npm-proposal";
import type { UpdateTarget } from "./types";
import { readRailwayInstance, vercelConnectionRequest } from "./providers";
import { deploymentEvidence, githubRepository } from "../connectors/railway-evidence";
import { normalizeImageDigest } from "../image-reference";
import type { RailwayPublication } from "../automatic-control-state";
import { captureRailwayNpmBuild, type RailwayNpmBuild } from "./railway-build-inventory";
import { hash } from "./npm-hash";

type Source = {
  projectId: string;
  connectionId: string;
  repository: string;
  root: string;
  commit: string;
  lockName: string;
  node: string;
  files: Files;
  buildRequestId?: string;
  buildInventory?: RailwayNpmBuild;
};
async function storage() {
  const db = database();
  await db.initialize(
    "CREATE TABLE IF NOT EXISTS npm_release_sources(target_id TEXT PRIMARY KEY,deployment_id TEXT NOT NULL,source_cipher TEXT NOT NULL)"
  );
  return db;
}
export async function saveNpmReleaseSource(
  target: UpdateTarget,
  deploymentId: string,
  commit: string,
  lockName: string,
  node: string,
  files: Files,
  buildRequestId?: string
) {
  if (!target.repository || !/^[a-f0-9]{40}$/.test(commit)) throw new Error("Source de la publication non identifiée.");
  const source: Source = {
    projectId: target.projectId,
    connectionId: target.connectionId,
    repository: target.repository,
    root: target.root,
    commit,
    lockName,
    node,
    files,
    ...(buildRequestId && { buildRequestId }),
  };
  const cipher = sealConnectorSecret(JSON.stringify(source), "vigie:npm-release:" + target.id);
  await (
    await storage()
  )
    .prepare(
      `INSERT INTO npm_release_sources(target_id,deployment_id,source_cipher) VALUES(?,?,?)
       ON CONFLICT(target_id) DO UPDATE SET deployment_id=excluded.deployment_id,source_cipher=excluded.source_cipher
       ${buildRequestId ? "WHERE npm_release_sources.deployment_id<>excluded.deployment_id" : ""}`
    )
    .run(target.id, deploymentId, cipher);
}
export async function recordedNpmDeployments(ids: string[]) {
  if (!ids.length) return new Map<string, string>();
  const db = await storage();
  const rows = await db.prepare("SELECT target_id,deployment_id FROM npm_release_sources WHERE target_id IN (" +
    ids.map(() => "?").join(",") + ")").all(...ids) as {target_id: string; deployment_id: string}[];
  return new Map(rows.map(row => [row.target_id, row.deployment_id]));
}
export async function activeNpmReleaseSource(id: string, publication?: RailwayPublication) {
  const row = await releaseRow(id);
  if (!row || publication && row.deployment_id !== publication.deploymentId) return;
  const source = releaseFromRow(id, row);
  const [provider, connectionId, remoteId, environmentId] = id.split(":");
  if (source.connectionId !== connectionId) return;
  if (provider === "railway") {
    const data = await readRailwayInstance({ connectionId, remoteId, environmentId });
    const instance = data.serviceInstance;
    const active = instance.activeDeployments;
    if (active?.length !== 1 || active[0].status !== "SUCCESS" || active[0].id !== row.deployment_id) return;
    if (publication && (normalizeImageDigest(deploymentEvidence(active[0].meta)?.imageDigest) !== publication.imageDigest ||
      githubRepository(instance.source?.repo) !== source.repository ||
      (instance.rootDirectory || "").replace(/^\/+|\/+$/g, "") !== source.root)) return;
  } else if (provider === "vercel") {
    const data = await vercelConnectionRequest(connectionId, "/v9/projects/" + encodeURIComponent(remoteId));
    if (data.targets?.production?.id !== row.deployment_id) return;
  } else return;
  return { ...source, deploymentId: row.deployment_id };
}

type ReleaseRow = { deployment_id: string; source_cipher: string };
async function releaseRow(id: string) {
  return (await (await storage()).prepare("SELECT deployment_id,source_cipher FROM npm_release_sources WHERE target_id=?")
    .get(id)) as ReleaseRow | undefined;
}

function releaseFromRow(id: string, row: ReleaseRow): Source {
  return JSON.parse(openConnectorSecret(row.source_cipher, "vigie:npm-release:" + id));
}

export async function collectNpmReleaseBuild(target: UpdateTarget, deploymentId: string, expectedImage?: string) {
  if (target.provider !== "railway") return;
  const row = await releaseRow(target.id);
  if (row?.deployment_id !== deploymentId) return;
  const release = releaseFromRow(target.id, row);
  if (!release.buildRequestId || release.projectId !== target.projectId || release.connectionId !== target.connectionId ||
    release.repository !== target.repository || release.root !== target.root) return;
  const lockHash = hash(release.files.lock);
  const existing = release.buildInventory;
  if (existing?.deploymentId === deploymentId && existing.manifest.lockHash === lockHash && existing.manifest.requestId === release.buildRequestId &&
    (!expectedImage || existing.imageDigest === expectedImage)) return existing;
  const inventory = await captureRailwayNpmBuild(target, deploymentId, release.buildRequestId, lockHash);
  if (!inventory || expectedImage && inventory.imageDigest !== expectedImage) return;
  const cipher = sealConnectorSecret(JSON.stringify({ ...release, buildInventory: inventory }), "vigie:npm-release:" + target.id);
  await (await storage()).prepare("UPDATE npm_release_sources SET source_cipher=? WHERE target_id=? AND deployment_id=? AND source_cipher=?")
    .run(cipher, target.id, deploymentId, row.source_cipher);
  return inventory;
}
