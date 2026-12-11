import { createHash, randomBytes } from "node:crypto";
import { gzipSync } from "node:zlib";
import { sealConnectorSecret, openConnectorSecret } from "../connector-secrets";
import { hostingStorage, readCatalogReports } from "../hosting-storage";
import { matchesBrowserProof, type BrowserTestProof } from "./browser-test-proof";

const key = (target: string, commit: string, production: string) => ["updates:browser-test:v1",target,commit,production].join(":");

const requirementKey = (target: string, commit: string) => ["updates:browser-host:v1",target,commit].join(":");

export async function rememberBrowserHost(target: string, commit: string) {
  if (!/^[a-f0-9]{40}$/.test(commit)) throw new Error("Commit de test navigateur invalide.");
  await (await hostingStorage()).prepare("INSERT INTO wordpress_catalog(cache_key,data,expires_at) VALUES(?,?,?) ON CONFLICT(cache_key) DO NOTHING")
    .run(requirementKey(target,commit), "true", "9999-12-31T23:59:59Z");
}

export async function readBrowserHosts(targets: { id: string; commit?: string | null }[]) {
  const keys = targets.flatMap(t => t.commit ? [[t.id, requirementKey(t.id,t.commit)]] : []);
  const rows = await readCatalogReports<boolean>(keys.map(([,key]) => key));
  return new Set(keys.filter(([,key]) => rows.get(key) === true).map(([id]) => id));
}

const lockPrefix = "updates:tested-lock:v1:";
const hash = (raw:string) => createHash("sha256").update(raw).digest("hex");
export const compressedLockLimit = 2_000_000;

export async function readTestedLock(access: string) {
  if (!/^[a-f0-9]{64}$/.test(access)) return;
  const key = lockPrefix+hash(access);
  const row = await (await hostingStorage()).prepare("SELECT data FROM wordpress_catalog WHERE cache_key=? AND expires_at>?")
    .get(key,new Date().toISOString()) as {data:string}|undefined;
  if (row) return Buffer.from(openConnectorSecret(row.data,key),"base64");
}

export async function saveBrowserTestProof(target: string, proof: BrowserTestProof, files?: {lock:string; originalManifest:string; originalLock:string}) {
  if (!matchesBrowserProof(proof, proof)) throw new Error("Preuve de tests navigateur invalide.");
  if (files) {
    if (Buffer.byteLength(files.lock)>20_000_000 || hash(files.lock)!==proof.lock) throw new Error("Verrou testé non confirmé.");
    const bytes = gzipSync(files.lock);
    if (bytes.length>compressedLockLimit) throw new Error("Le verrou testé dépasse la limite de transfert.");
    const access = randomBytes(32).toString("hex"), entry = lockPrefix+hash(access);
    const db = await hostingStorage();
    await db.prepare("DELETE FROM wordpress_catalog WHERE cache_key LIKE ? AND expires_at<=?").run(lockPrefix+"%",new Date().toISOString());
    await db.prepare("INSERT INTO wordpress_catalog(cache_key,data,expires_at) VALUES(?,?,?)")
      .run(entry,sealConnectorSecret(bytes.toString("base64"),entry),new Date(proof.checkedAt+6*60*60_000).toISOString());
    proof = {...proof,testedLock:{access,originalManifest:hash(files.originalManifest),originalLock:hash(files.originalLock)}};
  }
  await rememberBrowserHost(target, proof.commit);
  await (await hostingStorage()).prepare("INSERT INTO wordpress_catalog(cache_key,data,expires_at) VALUES(?,?,?) ON CONFLICT(cache_key) DO UPDATE SET data=excluded.data,expires_at=excluded.expires_at")
    .run(key(target,proof.commit,proof.production), JSON.stringify(proof), new Date(proof.checkedAt + 6*60*60_000).toISOString());
}

export async function readBrowserTestProof(target: string, commit: string, production: string) {
  const row = await (await hostingStorage()).prepare("SELECT data FROM wordpress_catalog WHERE cache_key=? AND expires_at>?")
    .get(key(target,commit,production), new Date().toISOString()) as {data:string} | undefined;
  if (!row) return;
  const proof: BrowserTestProof = JSON.parse(row.data);
  if (matchesBrowserProof(proof,{...proof,commit,production})) return proof;
}
