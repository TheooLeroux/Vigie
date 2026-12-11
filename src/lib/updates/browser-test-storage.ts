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

export async function saveBrowserTestProof(target: string, proof: BrowserTestProof) {
  if (!matchesBrowserProof(proof, proof)) throw new Error("Preuve de tests navigateur invalide.");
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
