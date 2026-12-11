import { hostingStorage } from "../hosting-storage";
import { matchesBrowserProof, type BrowserTestProof } from "./browser-test-proof";

const key = (target: string, commit: string, production: string) => ["updates:browser-test:v1",target,commit,production].join(":");

export async function saveBrowserTestProof(target: string, proof: BrowserTestProof) {
  if (!matchesBrowserProof(proof, proof)) throw new Error("Preuve de tests navigateur invalide.");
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
