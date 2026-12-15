import { createHash, randomBytes } from "node:crypto";
import { gzipSync, gunzipSync } from "node:zlib";
import { openConnectorSecret, sealConnectorSecret } from "../connector-secrets";
import { postgresPool } from "../storage";

// Single-use, short-lived delivery of a public npm lock to one build.
// Keys are never persisted or put into URLs. Never include a project archive.
const digest=(s:string)=>createHash("sha256").update(s).digest("hex");
const prefix="vigie:catalog-lock:";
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
