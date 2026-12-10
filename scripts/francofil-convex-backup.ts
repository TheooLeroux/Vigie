import { GetObjectCommand, ListObjectsV2Command, S3Client } from "@aws-sdk/client-s3";
import { createHash } from "node:crypto";
import { createWriteStream } from "node:fs";
import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { z } from "zod";
import { convexTarget } from "../src/lib/convex-monitor";

const prefix = "francofil/" + convexTarget.deployment + "/v1/";
const maxBytes = 2 * 1024 ** 3;
const hash = z.string().regex(/^[a-f0-9]{64}$/);
const manifestSchema = z.object({
  version: z.literal(1), runId: z.uuid(), deployment: z.literal(convexTarget.deployment),
  snapshotAt: z.iso.datetime(), completedAt: z.iso.datetime(), objectKey: z.string(),
  encryptedBytes: z.number().int().positive().max(maxBytes), encryptedSha256: hash,
  archiveBytes: z.number().int().positive(), archiveSha256: hash, recipient: z.string().min(1),
  tableCount: z.number().int().positive(), documentCount: z.number().int().nonnegative(), fileCount: z.number().int().nonnegative(),
});

export function validateConvexManifest(raw: unknown, key: string, recipient: string, now: number) {
  const m = manifestSchema.parse(raw);
  const started = Date.parse(m.snapshotAt), completed = Date.parse(m.completedAt);
  if (key !== prefix + "completed/" + m.runId + ".json" || m.objectKey !== prefix + "archives/" + m.runId + ".zip.age" ||
      m.recipient !== recipient || completed < started || completed > now + 60_000 || now - started > 2 * 3600_000) {
    throw new Error("Export Convex périmé ou incohérent.");
  }
  return m;
}

async function copyFrom(folder: string, vars: Record<string, string>, secondary: boolean) {
  const name = secondary ? "BACKUP_SECONDARY_S3_" : "BACKUP_S3_";
  const endpoint = new URL(vars[name + "ENDPOINT"]);
  const trusted = secondary ? /^[a-f0-9]{32}\.eu\.r2\.cloudflarestorage\.com$/.test(endpoint.hostname) : endpoint.hostname === "t3.storageapi.dev";
  if (!trusted || endpoint.href !== "https://" + endpoint.hostname + "/") throw new Error("Destination source inattendue.");
  const Bucket = vars[name + "BUCKET"];
  const client = new S3Client({ endpoint: endpoint.origin, region: vars[name + "REGION"], forcePathStyle: vars[name + "PATH_STYLE"] === "true",
    credentials: { accessKeyId: vars[name + "ACCESS_KEY_ID"], secretAccessKey: vars[name + "SECRET_ACCESS_KEY"] } });
  try {
    let cursor: string | undefined;
    let latest: { key: string; tag: string; time: number } | undefined;
    do {
      const page = await client.send(new ListObjectsV2Command({ Bucket, Prefix: prefix + "completed/", ContinuationToken: cursor }));
      for (const o of page.Contents ?? []) {
        if (o.Key?.endsWith(".json") && o.ETag && o.LastModified && (!latest || o.LastModified.getTime() > latest.time)) {
          latest = { key: o.Key, tag: o.ETag, time: o.LastModified.getTime() };
        }
      }
      if (page.IsTruncated && (!page.NextContinuationToken || page.NextContinuationToken === cursor)) throw new Error("Pagination incomplète.");
      cursor = page.NextContinuationToken;
    } while (cursor);
    if (!latest) throw new Error("Manifeste Convex absent.");
    const object = await client.send(new GetObjectCommand({ Bucket, Key: latest.key, IfMatch: latest.tag }));
    if (!object.Body || !object.ContentLength || object.ContentLength > 65536) throw new Error("Manifeste Convex illisible.");
    const original = await object.Body.transformToByteArray();
    const m = validateConvexManifest(JSON.parse(Buffer.from(original).toString("utf8")), latest.key, vars.BACKUP_AGE_RECIPIENT, Date.now());
    const cipher = await client.send(new GetObjectCommand({ Bucket, Key: m.objectKey }));
    if (!cipher.Body || cipher.ContentLength !== m.encryptedBytes) throw new Error("Taille de la sauvegarde Convex incorrecte.");
    let bytes = 0;
    const digest = createHash("sha256");
    const verify = new Transform({ transform(chunk: Buffer, _encoding, done) {
      bytes += chunk.length;
      if (bytes > m.encryptedBytes) return done(new Error("Export Convex trop grand."));
      digest.update(chunk);
      done(null, chunk);
    } });
    await pipeline(cipher.Body as AsyncIterable<Uint8Array>, verify, createWriteStream(join(folder, "convex.zip.age"), { flags: "wx", mode: 0o600 }));
    if (bytes !== m.encryptedBytes || digest.digest("hex") !== m.encryptedSha256) throw new Error("Empreinte de la sauvegarde Convex incorrecte.");
    await writeFile(join(folder, "convex-manifest.json"), original, { mode: 0o600 });
    return { runId: m.runId, snapshotAt: m.snapshotAt, completedAt: m.completedAt, encryptedSha256: m.encryptedSha256,
      tableCount: m.tableCount, documentCount: m.documentCount, fileCount: m.fileCount, source: secondary ? "secondary" : "primary" };
  } finally { client.destroy(); }
}

export async function copyConvexBackup(folder: string, vars: Record<string, string>) {
  if (vars.BACKUP_EXPECTED_DEPLOYMENT !== convexTarget.deployment) throw new Error("Déploiement Convex inattendu.");
  try {
    return await copyFrom(folder, vars, false);
  } catch {
    await rm(join(folder, "convex.zip.age"), { force: true });
    console.log("Contrôle de la réplique Convex sur le stockage secondaire.");
    return copyFrom(folder, vars, true);
  }
}
