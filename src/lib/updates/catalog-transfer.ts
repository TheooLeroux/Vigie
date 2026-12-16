import { createHash, randomBytes } from "node:crypto";
import { gzipSync, gunzipSync } from "node:zlib";
import { openConnectorSecret, sealConnectorSecret } from "../connector-secrets";
import { postgresPool } from "../storage";

// Single-use, short-lived delivery of a public npm lock to one build.
// Keys are never persisted or put into URLs. Never include a project archive.
const digest=(s:string)=>createHash("sha256").update(s).digest("hex");
const prefix="vigie:catalog-lock:";
const retained="vigie:reviewed-npm:";
export function reviewedKey(deployment:string,expected:string){
  if (!/^dpl_[\w-]+$/.test(deployment) || !/^[a-f0-9]{64}$/.test(expected)) throw Error("Candidat invalide.");
  return retained+deployment+":"+expected;
}

// Keep only the public catalog lock, never the source tree. Separate from
// the single-use delivery and bounded by the lifetime of the review.
export async function retainCatalogLock(raw:string,expected:string,deployment:string,checkedAt:number){
  const key=reviewedKey(deployment,expected);
  const expires=checkedAt+24*3600000;
  if (!Number.isSafeInteger(checkedAt) || checkedAt>Date.now() || expires<=Date.now() ||
    Buffer.byteLength(raw)>3000000 || digest(raw)!==expected) throw Error("Verrou ou validité non confirmés.");
  const db=postgresPool();
  await db.query("DELETE FROM wordpress_catalog WHERE cache_key LIKE $1 AND expires_at <= $2",[retained+"%",new Date().toISOString()]);
  await db.query("INSERT INTO wordpress_catalog(cache_key,data,expires_at) VALUES($1,$2,$3) ON CONFLICT(cache_key) DO NOTHING",
    [key,sealConnectorSecret(gzipSync(raw).toString("base64"),key),new Date(expires).toISOString()]);
}

export async function reviewedCatalogLock(deployment:string,expected:string){
  const key=reviewedKey(deployment,expected);
  const {rows:[row]}=await postgresPool().query("SELECT data FROM wordpress_catalog WHERE cache_key=$1 AND expires_at>$2",
    [key,new Date().toISOString()]);
  if (!row) return;
  const raw=gunzipSync(Buffer.from(openConnectorSecret(row.data,key),"base64"),{maxOutputLength:3000000}).toString();
  if(digest(raw)!==expected)throw Error("Le verrou conservé a changé.");
  return raw;
}
export async function offerCatalogLock(raw:string,expected:string){
  if(Buffer.byteLength(raw)>3000000 || digest(raw)!==expected)throw Error("Verrou non confirmé");
  const db=postgresPool(), token=randomBytes(32).toString("hex"), key=prefix+digest(token);
  const sealed=sealConnectorSecret(gzipSync(raw).toString("base64"),key);
  await db.query("DELETE FROM wordpress_catalog WHERE cache_key LIKE $1 AND expires_at <= $2",[prefix+"%",new Date().toISOString()]);
  await db.query("INSERT INTO wordpress_catalog(cache_key,data,expires_at) VALUES($1,$2,$3)",[key,sealed,new Date(Date.now()+15*60_000).toISOString()]);
  return {token,revoke:()=>db.query("DELETE FROM wordpress_catalog WHERE cache_key=$1",[key])};
}

export async function takeCatalogLock(token:string){
  if(!/^[a-f0-9]{64}$/.test(token))return;
  const key=prefix+digest(token);
  const {rows:[row]}=await postgresPool().query("DELETE FROM wordpress_catalog WHERE cache_key=$1 AND expires_at>$2 RETURNING data",
    [key,new Date().toISOString()]);
  if(row)return gunzipSync(Buffer.from(openConnectorSecret(row.data,key),"base64"),{maxOutputLength:3000000}).toString();
}
