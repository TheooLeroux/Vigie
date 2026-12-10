import { createHash } from "node:crypto";
import { z } from "zod";
import { ApiError } from "../api-error";
import { hostingStorage, readCatalogReports } from "../hosting-storage";
import type { PreviewApi } from "./preview-provider";

type Entry = { path: string; hash: string; mode: number };
export type ArchiveProfile = { kind: "html" | "empty" | "vite" | "unsupported"; tree: string; count: number; deploy: string; scripts?: string[] };
const key = (id: string, deploy: string) => "dependency:vercel-archive:v1:" + id + ":" + deploy;
const unsupported = () => new ApiError("Arborescence Vercel incomplète ou non prise en charge.", 409);

export async function archiveTree(api: PreviewApi, deploy: string) {
  if (!/^dpl_[\w-]+$/.test(deploy)) throw unsupported();
  const listing = await api("/v6/deployments/" + deploy + "/files");
  const source = Array.isArray(listing) && listing.find(n => n.name === "src" && n.type === "directory");
  const files: Entry[] = [];
  function walk(nodes: any[], prefix: string) {
    if (!Array.isArray(nodes) || prefix.length > 1024) throw unsupported();
    for (const n of nodes) {
      if (!n.name || /[/\\\x00-\x1f]/.test(n.name) || [".", ".."].includes(n.name) || files.length >= 10000) throw unsupported();
      const path = prefix + n.name;
      if (n.type === "directory") walk(n.children, path + "/");
      else if (n.type === "file" && (n.mode & 0o170000) === 0o100000 && /^[0-9a-f]{40}$/.test(n.uid)) files.push({ path, hash: n.uid, mode: n.mode });
      else throw unsupported();
    }
  }
  walk(source?.children, "");
  files.sort((a,b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
  if (!files.length || new Set(files.map(f => f.path)).size !== files.length) throw unsupported();
  const tree = createHash("sha256").update(JSON.stringify(files)).digest("hex");
  return { files, tree };
}

export async function inspectArchive(api: PreviewApi, projectId: string, deploy: string): Promise<ArchiveProfile> {
  const project = await api("/v9/projects/" + projectId);
  const base = await api("/v13/deployments/" + deploy);
  if (project.id !== projectId || project.targets?.production?.id !== deploy || base.id !== deploy || base.projectId !== projectId ||
      base.gitSource || base.target !== "production" || base.readyState !== "READY" || !(["cli", "drop"].includes(base.source) || base.meta?.vigieArchiveTree))
    throw new ApiError("Archive distincte de la production Vercel active.", 409);
  const { files, tree } = await archiveTree(api, deploy);
  const result = { tree, count: files.length, deploy };
  const names = files.map(f => f.path);
  const record = async (path: string) => {
    const file = files.find(f => f.path === path);
    if (!file) throw unsupported();
    const row = await api("/v8/deployments/" + deploy + "/files/" + file.hash);
    const bytes = Buffer.from(z.string().max(18_000_000).parse(row.data), "base64");
    if (createHash("sha1").update(bytes).digest("hex") !== file.hash) throw unsupported();
    return JSON.parse(bytes.toString("utf8"));
  };
  if (!names.includes("package.json")) return { ...result, kind: names.some(n => /(?:^|\/)index\.html$/.test(n)) &&
    !names.some(n => /(?:^|\/)(?:package\.json|composer\.json|requirements\.txt|pyproject\.toml|Cargo\.toml|go\.mod|Gemfile)$/.test(n)) ? "html" : "unsupported" };
  const manifest = await record("package.json");
  if (manifest.workspaces || names.some(n => /^(?:pnpm-lock\.yaml|pnpm-workspace\.yaml|yarn\.lock|bun\.lockb?|npm-shrinkwrap\.json)$|\/package\.json$/.test(n))) return { ...result, kind: "unsupported" };
  if (![manifest.dependencies, manifest.devDependencies, manifest.optionalDependencies, manifest.peerDependencies].some(d => Object.keys(d || {}).length)) return { ...result, kind: "empty" };
  if (!names.includes("package-lock.json") || !manifest.scripts?.build || base.projectSettings?.framework !== "vite" ||
      !(manifest.devDependencies?.vite || manifest.dependencies?.vite)) return { ...result, kind: "unsupported" };
  const lock = await record("package-lock.json");
  if (![2,3].includes(lock.lockfileVersion) || !lock.packages?.[""]) throw unsupported();
  for (const group of ["dependencies","devDependencies","optionalDependencies","peerDependencies"]) {
    const a = manifest[group] || {}, b = lock.packages[""][group] || {};
    if (Object.keys(a).length !== Object.keys(b).length || Object.keys(a).some(k => a[k] !== b[k])) throw unsupported();
  }
  return { ...result, kind: "vite", scripts: Object.keys(manifest.scripts) };
}

export async function recordArchive(id: string, profile: ArchiveProfile) {
  const db = await hostingStorage();
  await db.prepare("INSERT INTO wordpress_catalog(cache_key,data,expires_at) VALUES(?,?,?) ON CONFLICT(cache_key) DO UPDATE SET data=excluded.data,expires_at=excluded.expires_at")
    .run(key(id, profile.deploy), JSON.stringify(profile), "9999-12-31T23:59:59Z");
}
export async function archivedSources(ids: { id: string; deploy: string }[]) {
  const rows = await readCatalogReports<ArchiveProfile>(ids.map(t => key(t.id, t.deploy)));
  return new Map(ids.map(t => [t.id, rows.get(key(t.id,t.deploy))]));
}
