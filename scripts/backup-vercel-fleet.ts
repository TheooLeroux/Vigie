import { appendFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { backupStores } from "../src/lib/backup-store";
import { runBackup, hasVerifiedBackup } from "../src/lib/backups";
import { postgresPool } from "../src/lib/storage";
import { databaseTargets } from "../src/lib/project-database-catalog";
import { runtimeEvidence } from "../src/lib/connectors/vercel-analysis";
import { vercelConnectionRequest } from "../src/lib/updates/providers";
import { runCommand } from "../src/lib/updates/process";
import { readStaticFile } from "../src/lib/updates/vercel-static";
import { platformBackupInventory } from "./platform-backup-inventory";
import { assertPlatformBackupLink } from "./check-platform-backup-link";
import { Capture, OutsideProfile, publishedStatic, sha, sourceFiles } from "./vercel-static-files";
import { filesOnlyProjects } from "./vercel-backup-scope";

type Target = { provider: "vercel"; connectionId: string; projectId: string; remoteId: string };
async function qualify(target: Target, domains: { name: string; verified: boolean; redirect: string | null; environment: string }[]) {
  const api = (path: string) => vercelConnectionRequest(target.connectionId, path);
  const projectPath = "/v9/projects/" + target.remoteId;
  const production = async () => {
    const project = await api(projectPath);
    if (project.id !== target.remoteId || !/^dpl_[\w-]+$/.test(project.targets?.production?.id)) throw new Error("Production inconnue.");
    return project.targets.production.id as string;
  };
  const id = await production();
  const deployment = await api("/v13/deployments/" + id);
  if (deployment.projectId !== target.remoteId || deployment.id !== id || deployment.target !== "production" || deployment.readyState !== "READY")
    throw new Error("Production non confirmée.");
  let listing: unknown;
  try { listing = await api("/v6/deployments/" + id + "/files"); }
  catch (e) { if (!(e instanceof Error && e.message.includes("(404)"))) throw e; }
  const method = listing === undefined ? "publication HTTP (API 404)" : "fichiers Vercel";
  const unsupported = (reason: string): never => { throw new OutsideProfile(method + " · " + reason); };
  const checkData = async () => {
    if (filesOnlyProjects().has(target.remoteId)) return;
    const [links, env, stores] = await Promise.all([
      postgresPool().query("SELECT project_id FROM project_database_links WHERE project_id=$1 AND workspace='live' LIMIT 1", [target.projectId]),
      api(projectPath + "/env"), api("/v1/storage/stores"),
    ]);
    if (!Array.isArray(env.envs) || !Array.isArray(stores.stores) || !Array.isArray(deployment.env) ||
        env.pagination?.next != null || stores.pagination?.next != null) unsupported("inventaire de données incomplet.");
    if (links.rowCount || databaseTargets.some(d => d.owners.includes(target.projectId)) ||
        stores.stores.some((s: any) => s.projectsMetadata?.some((p: any) => p.projectId === target.remoteId)))
      unsupported("base ou stockage lié, export et restauration à intégrer.");
    if (env.envs.some((v: any) => !Array.isArray(v.target) || v.target.includes("production")) ||
        deployment.env.some((v: string) => !/^(?:VERCEL(?:_|$)|NX_DAEMON$|TURBO_(?:CACHE|DOWNLOAD_LOCAL_ENABLED|PLATFORM_ENV|REMOTE_ONLY|RUN_SUMMARY)$)/.test(v)))
      unsupported("configuration applicative ou données à qualifier.");
  };
  await checkData();
  if (!Array.isArray(deployment.lambdas) || deployment.lambdas.some((g: any) => g.readyState !== "READY" ||
      !Array.isArray(g.output) || g.output.some((f: any) => f.type !== "file")) ||
      runtimeEvidence(deployment.meta?.lambdaRuntimeStats).length || deployment.crons?.length || Object.keys(deployment.functions || {}).length)
    unsupported("fonctions, tâches ou sorties serveur à intégrer.");
  const capture = new Capture();
  const hosts = domains.filter(d => d.verified && d.environment === "production" && !d.redirect);
  const host = hosts.find(d => !d.name.endsWith(".vercel.app"))?.name ?? hosts[0]?.name;
  if (!host || !/^[a-z0-9.-]+$/.test(host)) unsupported("domaine de production inconnu.");
  const checkAlias = async () => {
    const alias = await api("/v4/aliases/" + host);
    if (alias.projectId !== target.remoteId || alias.deploymentId !== id) throw new Error("Le domaine a changé de déploiement.");
  };
  await checkAlias();
  try {
    if (listing !== undefined) {
      if (deployment.projectSettings?.framework || deployment.projectSettings?.buildCommand || deployment.projectSettings?.rootDirectory ||
          deployment.projectSettings?.outputDirectory || deployment.projectSettings?.installCommand) unsupported("construction à reproduire.");
      await sourceFiles(p => p.startsWith("/v6/") ? Promise.resolve(listing) : api(p), id, capture);
      const live = await readStaticFile(new URL("https://" + host), 12_000_000);
      if (!capture.files.get("index.html")?.equals(live)) unsupported("page servie différente de l’entrée archivée.");
    } else {
      const framework = deployment.projectSettings?.framework ?? null;
      if (framework !== null && !["astro", "vite"].includes(framework)) unsupported("inventaire du build et du routage à qualifier.");
      const aliases = new Set(domains.filter(d => d.verified && d.environment === "production" && (d.name === host || d.redirect === host)).map(d => d.name));
      await publishedStatic(api, id, new URL("https://" + host), aliases, capture, framework);
    }
  } catch (e) {
    if (e instanceof OutsideProfile && !e.message.startsWith(method)) unsupported(e.message);
    throw e;
  }
  const recheck = async () => {
    await assertPlatformBackupLink(target);
    if (await production() !== id) throw new Error("La production a changé.");
    await Promise.all([checkAlias(), checkData()]);
  };
  await recheck();
  const entries = [...capture.files].map(([path, bytes]) => ({ path, bytes: bytes.length, sha256: sha(bytes) }));
  const manifest = { version: 1, method, deployment: id, project: target.remoteId, host, capturedAt: new Date().toISOString(),
    scope: "Fichiers du site. Extraire et déployer le dossier site/.", files: entries,
    dataScope: filesOnlyProjects().has(target.remoteId) ? "files-only" : "no-linked-database-detected",
    browserStorageDetected: capture.browserStorage, externalDomains: [...capture.dependencies].sort() };
  const pack = async (_scratch: string, zip: string) => {
    const files = [...capture.files].map(([path, bytes]) => ({ path, data: bytes.toString("base64") }));
    await runCommand(process.platform === "win32" ? "python" : "python3", ["scripts/pack-vercel-static.py", zip], {
      input: JSON.stringify({ manifest, files }), timeout: 180_000,
    });
    await recheck();
  };
  return { pack, method, count: entries.length, browserStorage: capture.browserStorage };
}

async function main() {
  const mode = process.argv[2];
  if (!["check","capture"].includes(mode) || process.argv.length !== 3) throw new Error("Mode attendu: check ou capture.");
  if (mode === "capture" && !backupStores().remote) throw new Error("Stockage R2 manquant.");
  const report: string[] = [];
  const counts = { eligible: 0, saved: 0, existing: 0, review: 0, errors: 0 };
  for (const { row, outOfScope, blocked } of await platformBackupInventory()) {
    if (row.provider !== "vercel" || outOfScope || !row.projectId) continue;
    if (process.env.VIGIE_BACKUP_ONLY_PROJECT && row.remoteId !== process.env.VIGIE_BACKUP_ONLY_PROJECT) continue;
    const target: Target = { provider: "vercel", connectionId: row.connectionId, remoteId: row.remoteId, projectId: row.projectId };
    let status: string;
    try {
      if (blocked) throw new OutsideProfile(blocked);
      const capture = await qualify(target, row.remote.domains);
      counts.eligible++;
      if (mode === "capture") {
        const saved = await runBackup(target, capture.pack);
        if (!saved && !await hasVerifiedBackup(target)) throw new Error("Créneau occupé ou copie absente.");
        counts[saved ? "saved" : "existing"]++;
        status = saved ? "ZIP publié et relu dans R2" : "Créneau déjà couvert dans R2";
      } else {
        const temp = await mkdtemp(join(process.env.VIGIE_BACKUP_SCRATCH_DIRECTORY || tmpdir(), "vercel-check-"));
        try { await capture.pack(temp, join(temp, "backup.zip")); } finally { await rm(temp, { recursive: true, force: true }); }
        status = "ZIP vérifié";
      }
      status += " · " + capture.method + " · " + capture.count + " fichiers" + (capture.browserStorage ? " · données navigateur hors archive" : "");
    } catch (e) {
      if (e instanceof OutsideProfile) { counts.review++; status = "À intégrer · " + e.message; }
      else { counts.errors++; status = "Échec technique"; if (!process.env.GITHUB_ACTIONS) console.error(e instanceof Error ? e.message : status); }
    }
    const label = process.env.GITHUB_ACTIONS ? row.projectId : row.remote.name;
    report.push("| " + label + " | " + status + " |"); console.log(label, status);
  }
  console.log(JSON.stringify(counts));
  if (process.env.GITHUB_STEP_SUMMARY) await appendFile(process.env.GITHUB_STEP_SUMMARY,
    ["## Sauvegardes Vercel sans Git", "", JSON.stringify(counts), "", "| Projet Vigie | Résultat |", "| --- | --- |", ...report, ""].join("\n"));
  const targeted = Boolean(process.env.VIGIE_BACKUP_ONLY_PROJECT);
  // A dynamic site is captured by the component collector in the next workflow step.
  if (counts.errors || (targeted ? !report.length : !counts.eligible)) process.exitCode = 1;
}
main().catch(() => { console.error("Impossible de démarrer la collecte Vercel."); process.exitCode = 1; })
  .finally(() => postgresPool().end());
