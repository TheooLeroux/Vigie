import { mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { archiveTree } from "../src/lib/updates/vercel-archive-source";
import { sha } from "./vercel-static-files";
import { captureDatabase } from "./platform-backup";
import { neonBackupConnection } from "./backup-vercel-linked";
import type { PreviewApi } from "../src/lib/updates/preview-provider";
import type { SupabaseTarget } from "../src/lib/supabase-monitor";
import { runCommand } from "../src/lib/updates/process";

export async function supabaseSqlExport(cli: string, root: string, target: SupabaseTarget) {
  const work = await mkdtemp(join(dirname(root), "supabase-cli-"));
  try {
    await runCommand(cli, ["link","--project-ref",target.ref,"--workdir",work,"--yes"],{timeout:90_000});
    const files = [
      { name:"roles.sql", args:["--role-only"] },
      { name:"schema.sql", args:[] },
      { name:"data.sql", args:["--data-only","--use-copy"] },
    ];
    for (const f of files) {
      const path = join(root,f.name);
      await runCommand(cli,["db","dump","--linked","--workdir",work,...f.args,"--file",path],{timeout:1_200_000});
      if (!(await stat(path)).size) throw new Error("Export SQL vide.");
    }
    return { format:"supabase-cli", files:files.map(f=>f.name), managedSchemas:"Supabase CLI defaults", storageBinaries:false };
  } finally { await rm(work,{recursive:true,force:true}); }
}

export async function supabaseCliStorageKey(cli: string, ref: string) {
  const work=await mkdtemp(join(tmpdir(),"vigie-storage-cli-"));
  try {
    const data = JSON.parse(await runCommand(cli,["projects","api-keys","--project-ref",ref,"--workdir",work,"--output","json"],{timeout:45_000}));
    const key = Array.isArray(data) && data.find(v=>v.name === "service_role")?.api_key;
    if (typeof key !== "string" || !key) throw new MissingAccess("Accès Storage du compte Supabase indisponible.");
    return key;
  } finally { await rm(work,{recursive:true,force:true}); }
}

export class MissingAccess extends Error {}
export type Variable = { key: string; id: string; type: string; target: string[]; gitBranch?: string | null; createdAt?: number; updatedAt?: number };
export async function readProductionVariable(api: PreviewApi, project: string, key: string, vars: Variable[], deployed: { env: string[]; createdAt: number }) {
  const matches = vars.filter(v => v.key === key && v.target.includes("production") && !v.gitBranch);
  const v = matches[0];
  if (!deployed.env.includes(key) || matches.length !== 1 || !v || v.type === "sensitive" ||
      !Number.isFinite(v.updatedAt ?? v.createdAt) || (v.updatedAt ?? v.createdAt)! > deployed.createdAt)
    throw new MissingAccess("Identifiant de sauvegarde dédié requis.");
  const data = await api("/v1/projects/" + project + "/env/" + encodeURIComponent(v.id));
  if (data.id !== v.id || data.key !== key || typeof data.value !== "string" || !data.value) throw new MissingAccess("Valeur de production indisponible.");
  return data.value as string;
}

export async function hostedFiles(api: PreviewApi, id: string, nodes: unknown, root: string, prebuilt: boolean) {
  const tree = await archiveTree(p => p.startsWith("/v6/") ? Promise.resolve(nodes) : api(p), id);
  const files = prebuilt ? tree.files.filter(f => f.path.startsWith(".vercel/output/")) : tree.files;
  if (!files.length || prebuilt && !files.some(f => f.path === ".vercel/output/config.json")) throw new MissingAccess("Artefact incomplet.");
  const names = new Set<string>();
  let total = 0;
  for (const f of files) {
    if (f.path.split("/").some(part => /[<>:"|?*\x00-\x1f]|[ .]$/.test(part) || /^(?:\.git|\.env(?:\..*)?|\.npmrc|\.netrc|id_rsa|auth\.json)$/i.test(part)) ||
        /[.](?:pem|pfx|p12|key)$/i.test(f.path) || names.has(f.path.toLowerCase()))
      throw new MissingAccess("Chemin sensible ou ambigu dans les sources.");
    names.add(f.path.toLowerCase());
    const row = await api("/v8/deployments/" + id + "/files/" + f.hash);
    if (typeof row.data !== "string" || row.data.length > 64_000_000) throw new MissingAccess("Fichier hors capacité.");
    const bytes = Buffer.from(row.data,"base64");
    if (sha(bytes,"sha1") !== f.hash) throw new Error("Empreinte Vercel divergente.");
    total += bytes.length;
    if (total > 600_000_000) throw new MissingAccess("Artefact hors capacité.");
    const dst = join(root, "site", f.path);
    await mkdir(dirname(dst), { recursive: true });
    await writeFile(dst, bytes, { flag: "wx", mode: 0o600 | (f.mode & 0o100) });
  }
  return { entries: files.length, tree: tree.tree };
}

export async function postgresComponent(root: string, url: string | undefined, supabase?: { target: SupabaseTarget; password?: string }, capture = captureDatabase) {
  let env: NodeJS.ProcessEnv;
  if (supabase) {
    const { target, password } = supabase;
    let user = "postgres", secret = password;
    if (!secret && url) {
      const conn = new URL(url);
      if (!["postgresql:", "postgres:"].includes(conn.protocol) || conn.pathname !== "/postgres" ||
          !(conn.hostname === "db." + target.ref + ".supabase.co" || conn.hostname === target.poolerHost && decodeURIComponent(conn.username).endsWith("." + target.ref)))
        throw new MissingAccess("Rattachement SQL Supabase non confirmé.");
      user = decodeURIComponent(conn.username).replace("." + target.ref,"");
      secret = decodeURIComponent(conn.password);
    }
    if (!secret) throw new MissingAccess("Accès SQL Supabase de sauvegarde requis.");
    env = { NODE_ENV:"production", PATH: process.env.PATH, PGHOST: target.poolerHost, PGPORT: "5432", PGDATABASE: "postgres",
      PGUSER: user + "." + target.ref, PGPASSWORD: secret, PGSSLMODE: "verify-full", PGSSLROOTCERT: process.env.VIGIE_SUPABASE_BACKUP_CA || "system",
      PGCONNECT_TIMEOUT: "20", PGOPTIONS: "-c default_transaction_read_only=on" };
  } else {
    if (!url) throw new MissingAccess("Connexion PostgreSQL indisponible.");
    env = neonBackupConnection(url).environment();
  }
  // Managed storage binaries are captured by their own component.
  const scopes = supabase ? ["--schema=public", "--schema=auth", "--schema=storage"] : [];
  const dump = await capture(root, { file: "database.dump", windowsClient: 18, requiredTables: [],
    environment: () => env, dumpOptions: [...scopes, "--no-owner", "--no-acl"] }, env);
  return { ...dump, schemas: supabase ? ["public","auth","storage"] : "database", storageBinaries: false };
}
