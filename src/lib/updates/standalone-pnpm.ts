import { createHash } from "node:crypto";
import { parse } from "yaml";
import { hostingStorage, readCatalogReports } from "../hosting-storage";

export type StandalonePnpm = { commit: string; workspaceHash: string };
export function standaloneBuildHash(receipt: StandalonePnpm | undefined, commit: string, manager: string) {
  if (manager === "pnpm" && /^[a-f0-9]{40}$/.test(commit) && receipt?.commit === commit && /^[a-f0-9]{64}$/.test(receipt.workspaceHash))
    return receipt.workspaceHash;
}
const key = (id: string, commit: string) => "dependency:standalone-pnpm:v1:" + id + ":" + commit;

export function standaloneWorkspace(raw: string, manifest: Record<string, any>, lock: { importers?: object } | null) {
  const config = parse(raw);
  if (!config || typeof config !== "object" || Array.isArray(config) ||
      !Object.keys(config).every(k => ["ignoredBuiltDependencies", "onlyBuiltDependencies", "allowBuilds", "overrides"].includes(k)) ||
      manifest.workspaces || Object.keys(lock?.importers ?? {}).join(",") !== ".") return;
  const specs = JSON.stringify([manifest.dependencies, manifest.devDependencies, manifest.optionalDependencies, config, lock?.importers]);
  if (/(?:workspace:|link:|file:)/.test(specs)) return;
  return createHash("sha256").update(raw).digest("hex");
}

export async function recordStandalonePnpm(id: string, receipt: StandalonePnpm) {
  const db = await hostingStorage();
  await db.prepare("INSERT INTO wordpress_catalog(cache_key,data,expires_at) VALUES(?,?,?) ON CONFLICT(cache_key) DO UPDATE SET data=excluded.data,expires_at=excluded.expires_at")
    .run(key(id, receipt.commit), JSON.stringify(receipt), "9999-12-31T23:59:59Z");
}
export async function readStandalonePnpm(ids: { id: string; commit?: string | null }[]) {
  const pairs = ids.flatMap(t => t.commit ? [[t.id, key(t.id, t.commit)]] : []);
  const rows = await readCatalogReports<StandalonePnpm>(pairs.map(([, k]) => k));
  return new Map(pairs.map(([id, k]) => [id, rows.get(k)]));
}
