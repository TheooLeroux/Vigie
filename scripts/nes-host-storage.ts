import { createHash } from "node:crypto";
import { createWriteStream } from "node:fs";
import { readFile, unlink } from "node:fs/promises";
import { join } from "node:path";
import { Transform } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { pipeline } from "node:stream/promises";
import { GetObjectCommand, ListObjectsV2Command, S3Client } from "@aws-sdk/client-s3";
import { Client } from "pg";
import { z } from "zod";
import { runCommand } from "../src/lib/updates/process";

const bucketName = z.string().regex(/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/);
const storageConfig = z.object({
  R2_ACCOUNT_ID: z.string().regex(/^[0-9a-f]{32}$/),
  R2_ACCESS_KEY_ID: z.string().min(1), R2_SECRET_ACCESS_KEY: z.string().min(1),
  R2_BUCKET_GCODE: bucketName, R2_BUCKET_STL: bucketName, R2_BUCKET_THUMBNAILS: bucketName,
  SUPABASE_SERVICE_ROLE_KEY: z.string().min(1),
});
type Entry = { provider: "r2" | "supabase"; bucket: string; key: string; bytes: number; etag: string; version?: string };
const maxBytes = 6 * 1024 ** 3;
const maxObjects = 20_000;

export function nesStorage(variables: Record<string, string>, projectRef: string, env: NodeJS.ProcessEnv) {
  const config = storageConfig.parse(variables);
  const buckets = [config.R2_BUCKET_GCODE, config.R2_BUCKET_STL, config.R2_BUCKET_THUMBNAILS].sort();
  if (new Set(buckets).size !== 3 || Object.keys(variables).filter(key => key.startsWith("R2_BUCKET_")).length !== 3) {
    throw new Error("La liste des buckets R2 de NES a changé.");
  }
  const client = new S3Client({ region: "auto", endpoint: "https://" + config.R2_ACCOUNT_ID + ".r2.cloudflarestorage.com",
    credentials: { accessKeyId: config.R2_ACCESS_KEY_ID, secretAccessKey: config.R2_SECRET_ACCESS_KEY } });
  async function inventory<T>(captureSnapshot: (snapshot: string) => Promise<T>) {
    const objects: Entry[] = [];
    let bytes = 0;
    function add(entry: Entry) {
      bytes += entry.bytes;
      if (!entry.key || !entry.etag || !Number.isSafeInteger(entry.bytes) || entry.bytes < 0 ||
          bytes > maxBytes || objects.length >= maxObjects) throw new Error("Inventaire d’objets invalide ou supérieur à la capacité du pilote.");
      objects.push(entry);
    }
    for (const bucket of buckets) {
      let cursor: string | undefined;
      do {
        const page = await client.send(new ListObjectsV2Command({ Bucket: bucket, ContinuationToken: cursor }));
        for (const item of page.Contents ?? []) add({ provider: "r2", bucket, key: item.Key!, bytes: item.Size!, etag: item.ETag! });
        if (page.IsTruncated && (!page.NextContinuationToken || page.NextContinuationToken === cursor)) throw new Error("Pagination R2 incomplète.");
        cursor = page.NextContinuationToken;
      } while (cursor);
    }
    const db = new Client({ host: env.PGHOST, port: Number(env.PGPORT), database: env.PGDATABASE,
      user: env.PGUSER, password: env.PGPASSWORD, ssl: { ca: await readFile(env.PGSSLROOTCERT!, "utf8"), rejectUnauthorized: true },
      connectionTimeoutMillis: 15000, statement_timeout: 30000 });
    let supabaseBuckets: string[];
    let dump: T;
    try {
      await db.connect();
      await db.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
      supabaseBuckets = (await db.query<{ id: string }>("SELECT id FROM storage.buckets ORDER BY id")).rows.map(row => row.id);
      const result = await db.query(`SELECT bucket_id, name, version, metadata->>'size' AS bytes, metadata->>'eTag' AS etag
        FROM storage.objects ORDER BY bucket_id, name LIMIT $1`, [maxObjects + 1]);
      for (const row of result.rows) {
        if (!row.version || row.bytes === null || !supabaseBuckets.includes(row.bucket_id)) throw new Error("Métadonnées Storage incomplètes.");
        add({ provider: "supabase", bucket: row.bucket_id, key: row.name, bytes: Number(row.bytes), etag: row.etag, version: row.version });
      }
      const snapshot = (await db.query<{ snapshot: string }>("SELECT pg_export_snapshot() AS snapshot")).rows[0].snapshot;
      dump = await captureSnapshot(snapshot);
      await db.query("COMMIT");
    } finally { await db.end(); }
    objects.sort((a, b) => Number(b.provider === 'supabase') - Number(a.provider === 'supabase'));
    return { dump, buckets: { r2: buckets, supabase: supabaseBuckets }, objects };
  }

  async function download(entry: Entry, path: string) {
    const signal = AbortSignal.timeout(5 * 60_000);
    let body: AsyncIterable<Uint8Array>;
    let contentType: string | undefined;
    if (entry.provider === "r2") {
      const result = await client.send(new GetObjectCommand({ Bucket: entry.bucket, Key: entry.key, IfMatch: entry.etag }), { abortSignal: signal });
      if (!result.Body) throw new Error("Objet R2 illisible.");
      body = result.Body as AsyncIterable<Uint8Array>;
      contentType = result.ContentType;
    } else {
      const parts = [entry.bucket, ...entry.key.split("/")];
      if (parts.some(part => !part || part === "." || part === "..")) throw new Error("Clé Supabase non prise en charge.");
      const url = "https://" + projectRef + ".supabase.co/storage/v1/object/authenticated/" + parts.map(encodeURIComponent).join("/");
      const request = () => fetch(url, { redirect: "error", signal, headers: {
        apikey: config.SUPABASE_SERVICE_ROLE_KEY, Authorization: "Bearer " + config.SUPABASE_SERVICE_ROLE_KEY,
        "Accept-Encoding": "identity",
      } });
      let res = await request();
      for (const wait of [500, 1500, 3000]) {
        if (res.ok || ![400, 404, 408, 429, 500, 502, 503, 504].includes(res.status)) break;
        await res.body?.cancel();
        await delay(wait, undefined, { signal });
        res = await request();
      }
      if (!res.ok || !res.body || res.headers.get("etag")?.replace(/^W\//, "") !== entry.etag) {
        await res.body?.cancel();
        throw new Error("Objet Supabase " + (res.ok ? "modifié" : "illisible (HTTP " + res.status + ")") + ".");
      }
      body = res.body as unknown as AsyncIterable<Uint8Array>;
      contentType = res.headers.get("content-type") ?? undefined;
    }
    let bytes = 0;
    const hash = createHash("sha256");
    const check = new Transform({ transform(chunk: Buffer, _, callback) {
      bytes += chunk.length;
      if (bytes > entry.bytes) return callback(new Error("Objet plus volumineux que prévu."));
      hash.update(chunk);
      callback(null, chunk);
    } });
    await pipeline(body, check, createWriteStream(path, { flags: "wx", mode: 0o600 }), { signal });
    if (bytes !== entry.bytes) throw new Error("Objet incomplet.");
    return { ...entry, contentType, sha256: hash.digest("hex") };
  }

  async function archive(folder: string, zip: string, objects: Entry[]) {
    const catalog = [];
    for (let start = 0; start < objects.length; start += 8) {
      const group = objects.slice(start, start + 8);
      const results = await Promise.allSettled(group.map(async (entry, index) => {
        const file = "object-" + (start + index);
        return { ...await download(entry, join(folder, file)), file };
      }));
      const batch = results.map(result => { if (result.status === "rejected") throw result.reason; return result.value; });
      await packNesData("append", folder, zip, batch.map(item => item.file));
      await Promise.all(batch.map(item => unlink(join(folder, item.file))));
      catalog.push(...batch);
    }
    return catalog;
  }
  return { identity: { account: config.R2_ACCOUNT_ID, buckets }, inventory, archive, close: () => client.destroy() };
}

export function packNesData(mode: "create" | "append" | "finish", folder: string, zip: string, files: string[]) {
  return runCommand(process.platform === "win32" ? "python" : "python3",
    ["scripts/pack-nes-data.py", mode, folder, zip, ...files], { timeout: 10 * 60_000 });
}
