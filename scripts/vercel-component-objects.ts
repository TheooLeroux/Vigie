import { createWriteStream } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { Readable, Transform } from "node:stream";
import { isDeepStrictEqual } from "node:util";
import { get, list } from "@vercel/blob";
import { sha } from "./vercel-static-files";
import { MissingAccess } from "./vercel-component-data";

type Item = { bucket: string; key: string; size: number; revision: string; mime: string | null };
async function saveObjects(root: string, inventory: () => Promise<{ buckets: unknown; items: Item[] }>,
  open: (item: Item) => Promise<ReadableStream<Uint8Array>>) {
  const snapshot = await inventory();
  const total = snapshot.items.reduce((n, item) => n + item.size, 0);
  if (!Number.isSafeInteger(total) || total > 850_000_000) throw new MissingAccess("Stockage hors capacité du runner.");
  await mkdir(join(root,"objects"));
  const files = [];
  for (const item of snapshot.items) {
    const file = sha(Buffer.from(JSON.stringify([item.bucket,item.key])));
    let size = 0;
    const guard = new Transform({ transform(chunk, _encoding, done) {
      size += chunk.length; done(size > item.size ? new Error("Objet modifié.") : null, chunk);
    } });
    await pipeline(Readable.fromWeb(await open(item) as Parameters<typeof Readable.fromWeb>[0]), guard,
      createWriteStream(join(root,"objects",file),{ flags:"wx",mode:0o600 }));
    if (size !== item.size) throw new Error("Taille de l’objet divergente.");
    files.push({ ...item, file: "objects/" + file });
  }
  if (!isDeepStrictEqual(snapshot, await inventory())) throw new Error("Stockage modifié pendant la capture.");
  await writeFile(join(root,"objects.json"),JSON.stringify({ buckets: snapshot.buckets, objects: files }),{ flag:"wx" });
  return { objects: files.length, bytes: total };
}
const sort = (items: Item[]) => items.sort((a,b) => a.bucket.localeCompare(b.bucket) || a.key.localeCompare(b.key));

export async function blobObjects(root: string, store: { id: string; access: "public" | "private" }, token: string) {
  const bucket = store.id;
  const host = bucket.replace(/^store_/, "").toLowerCase() + "." + store.access + ".blob.vercel-storage.com";
  return saveObjects(root, async () => {
    const items: Item[] = []; let cursor: string | undefined;
    const cursors = new Set<string>();
    do {
      const result = await list({ token, cursor, limit: 500, abortSignal: AbortSignal.timeout(45_000) });
      for (const row of result.blobs) {
        if (new URL(row.url).hostname !== host || !row.etag) throw new Error("Stockage Blob différent.");
        items.push({ bucket,key:row.pathname,revision:row.etag,size:row.size,mime:null });
      }
      if (result.hasMore && (!result.cursor || cursors.has(result.cursor))) throw new Error("Pagination Blob incomplète.");
      cursor = result.hasMore ? result.cursor : undefined;
      if (cursor) cursors.add(cursor);
      if (items.length > 20000) throw new MissingAccess("Inventaire Blob hors capacité.");
    } while (cursor);
    if (!items.length && !token.toLowerCase().includes(bucket.slice(6).toLowerCase())) throw new MissingAccess("Identité du stockage vide à confirmer.");
    return { buckets:[store], items:sort(items) };
  }, async item => {
    // Compare the stored representation with the strong ETag from the object inventory.
    const data = await get(item.key, { token, access: store.access, useCache: false,
      headers: { "accept-encoding": "identity" }, abortSignal: AbortSignal.timeout(120_000) });
    if (data?.statusCode !== 200 || data.blob.etag !== item.revision || new URL(data.blob.url).hostname !== host) throw new Error("Objet Blob différent.");
    return data.stream;
  });
}

export async function planSupabaseObjects(ref: string, key: string) {
  if (!/^[a-z]{20}$/.test(ref)) throw new Error("Projet Supabase invalide.");
  const api = async (path: string, body?: unknown, probe = false) => {
    const res = await fetch("https://" + ref + ".supabase.co/storage/v1/" + path, { redirect:"error", signal:AbortSignal.timeout(120_000),
      headers:{ apikey:key, Authorization:"Bearer " + key, "Content-Type":"application/json", ...(probe ? {Range:"bytes=0-0"} : {}) },
      ...(body ? { method:"POST",body:JSON.stringify(body) } : {}) });
    if (res.status === 401 || res.status === 403) throw new MissingAccess("Droits d’export Storage requis.");
    if (!res.ok && probe && [400,404].includes(res.status)) {
      const error = await res.clone().json().catch(()=>({}));
      if (Number(error.statusCode) === 404 || error.code === "NoSuchKey") return res;
    }
    if (!res.ok) throw new Error("Lecture Supabase Storage refusée.");
    return res;
  };
  const inventory = async () => {
    const raw = await (await api("bucket")).json();
    if (!Array.isArray(raw)) throw new Error("Liste de buckets invalide.");
    const buckets = raw.map(b => ({ id:b.id, name:b.name, public:b.public, file_size_limit:b.file_size_limit, allowed_mime_types:b.allowed_mime_types })).sort((a,b)=>a.id.localeCompare(b.id));
    const items: Item[] = [];
    for (const bucket of buckets) {
      const dirs = new Set([""]);
      for (const prefix of dirs) {
        for (let offset=0;;offset+=100) {
          const page = await (await api("object/list/" + encodeURIComponent(bucket.id),{ prefix,limit:100,offset,sortBy:{column:"name",order:"asc"} })).json();
          if (!Array.isArray(page) || offset > 20000) throw new MissingAccess("Pagination Storage hors capacité.");
          for (const obj of page) {
            if (typeof obj.name !== "string" || !obj.name || /[/\\\x00]/.test(obj.name) || [".",".."].includes(obj.name)) throw new Error("Clé d’objet invalide.");
            const name = prefix ? prefix + "/" + obj.name : obj.name;
            if (obj.id == null && obj.metadata == null) dirs.add(name);
            else {
              if (!obj.id || !obj.updated_at || !Number.isSafeInteger(obj.metadata?.size) || obj.metadata.size < 0) throw new Error("Métadonnées d’objet incomplètes.");
              items.push({ bucket:bucket.id,key:name,size:obj.metadata.size,mime:obj.metadata.mimetype,revision:[obj.id,obj.updated_at,obj.metadata.eTag].join(":") });
            }
          }
          if (items.length+dirs.size>20000) throw new MissingAccess("Stockage hors capacité.");
          if (page.length<100) break;
        }
      }
    }
    return { buckets,items:sort(items) };
  };
  const objectPath = (item: Item) => "object/authenticated/" + [item.bucket,...item.key.split("/")].map(encodeURIComponent).join("/");
  const snapshot = await inventory();
  const missing = new Set<string>();
  const check = async (item: Item) => {
    // Zero-byte objects cannot satisfy a byte range. Download them normally.
    const res = await api(objectPath(item),undefined,item.size !== 0);
    await res.body?.cancel();
    return res.ok;
  };
  for (let i=0;i<snapshot.items.length;i+=6) {
    await Promise.all(snapshot.items.slice(i,i+6).map(async item=>{
      if (!await check(item)) missing.add(objectPath(item));
    }));
  }
  const available = async () => {
    const current = await inventory();
    if (!isDeepStrictEqual(snapshot,current)) throw new Error("Inventaire Storage modifié.");
    return { buckets:snapshot.buckets, items:snapshot.items.filter(item=>!missing.has(objectPath(item))) };
  };
  const collect = async (root: string) => {
    const saved = await saveObjects(root,available,async item => {
    const res = await api(objectPath(item));
    if (!res.body) throw new Error("Objet Storage vide de réponse.");
    return res.body;
    });
    const absent = snapshot.items.filter(item=>missing.has(objectPath(item)));
    if (absent.length) {
      for (const item of absent) if (await check(item)) throw new Error("Objet redevenu accessible.");
      await writeFile(join(root,"missing-objects.json"),JSON.stringify(absent),{flag:"wx"});
    }
    return { ...saved, listed:snapshot.items.length, missing:absent.length };
  };
  return { partial: missing.size > 0, collect };
}
