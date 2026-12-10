import { randomBytes } from "node:crypto";
import { captureDatabase, runPlatformBackup } from "./platform-backup";
import { hasVerifiedBackup, runBackup } from "../src/lib/backups";
import { runCommand } from "../src/lib/updates/process";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { vigieVercel } from "./platform-backup-targets";
import { assertPlatformBackupLink } from "./check-platform-backup-link";
import {
  neonDatabaseFingerprint, runtimeProofSchema, runtimeSignature, vercelRuntimePath, verifyRuntimeSignature,
} from "../src/lib/updates/vercel-runtime-protocol";

const { remoteId: vercelProjectId, projectId: vigieProjectId } = vigieVercel;
const origin = "https://vigie-azure.vercel.app";
const repository = "TheooLeroux/Vigie";
const githubApp = Boolean(process.env.VIGIE_BACKUP_GITHUB_APP_ID || process.env.VIGIE_BACKUP_GITHUB_APP_KEY);
const serviceRoot = "/";

async function productionDeployment() {
  const options = { redirect: "error", cache: "no-store", signal: AbortSignal.timeout(25_000) } as const;
  const page = await fetch(origin + "/connexion", options);
  if (!page.ok) throw new Error("Page de production de Vigie indisponible.");
  const ids = new Set(Array.from((await page.text()).matchAll(/data-dpl-id="(dpl_[a-zA-Z0-9]+)"/g), match => match[1]));
  if (ids.size !== 1) throw new Error("Identifiant du déploiement Vercel introuvable ou ambigu.");
  const [deploymentId] = ids;
  const nonce = randomBytes(32).toString("hex");
  const body = JSON.stringify({ projectId: vercelProjectId, deploymentId, nonce, database: true });
  const timestamp = String(Math.floor(Date.now() / 1000));
  const response = await fetch(origin + vercelRuntimePath, {
    ...options,
    method: "POST", body,
    headers: {
      "Content-Type": "application/json", "X-Vigie-Time": timestamp,
      "X-Vigie-Signature": runtimeSignature(vercelProjectId, "request", body, timestamp),
    },
  });
  if (!response.ok) throw new Error("Le déploiement de production n’a pas pu être attesté.");
  const proof = await response.json();
  const payload = runtimeProofSchema.parse(proof.payload);
  verifyRuntimeSignature(vercelProjectId, "response", JSON.stringify(payload), proof.timestamp, proof.signature);
  if (payload.nonce !== nonce || payload.projectId !== vercelProjectId || payload.deploymentId !== deploymentId ||
      payload.repository !== repository || !payload.commit) {
    throw new Error("Le déploiement de Vigie ne correspond pas au dépôt attendu.");
  }
  const sourceDatabase = neonDatabaseFingerprint(vercelProjectId, process.env.VIGIE_SELF_SOURCE_DATABASE_URL);
  const catalogDatabase = neonDatabaseFingerprint(vercelProjectId, process.env.DATABASE_URL);
  if (payload.databaseFingerprint !== sourceDatabase || catalogDatabase !== sourceDatabase) {
    throw new Error("La base à sauvegarder et le catalogue doivent correspondre à la base de production de Vigie.");
  }
  return { service: "Vigie", root: serviceRoot, deploymentId, commit: payload.commit,
    repository, branch: payload.branch, node: payload.node, region: payload.region };
}

function postgresEnvironment() {
  const source = new URL(process.env.VIGIE_SELF_SOURCE_DATABASE_URL ?? "");
  if (source.protocol !== "postgresql:" || !source.hostname.endsWith(".neon.tech") ||
      source.hostname.includes("-pooler.") || source.username !== "vigie_self_dump" ||
      !source.password || (source.port && source.port !== "5432") || source.pathname.length <= 1) {
    throw new Error("Connexion directe Neon de sauvegarde invalide.");
  }
  const env: NodeJS.ProcessEnv = {
    NODE_ENV: "production", PATH: process.env.PATH, SYSTEMROOT: process.env.SYSTEMROOT, WINDIR: process.env.WINDIR,
    PGHOST: source.hostname, PGPORT: "5432", PGDATABASE: decodeURIComponent(source.pathname.slice(1)),
    PGUSER: source.username, PGPASSWORD: decodeURIComponent(source.password), PGCONNECT_TIMEOUT: "15",
    PGSSLMODE: "verify-full", PGSSLROOTCERT: "system", PGCHANNELBINDING: "require", PGAPPNAME: "vigie-self-backup",
  };
  if (process.platform === "win32") {
    env.WSLENV = Object.keys(env).filter(name => name.startsWith("PG")).join(":");
  }
  return env;
}

async function databaseOnly() {
  const source = { ...vigieVercel, component:"postgres" as const };
  await assertPlatformBackupLink(source);
  const current = (await productionDeployment()).deploymentId;
  const saved = await runBackup(source,async (folder,zip) => {
    const root=join(folder,"component"); await mkdir(root,{mode:0o700});
    const dump = await captureDatabase(root,{file:"database.dump",windowsClient:18,requiredTables:["public projects","public project_backups","public vercel_connections"],
      environment:postgresEnvironment,dumpOptions:["--no-owner","--no-acl"]},postgresEnvironment());
    await runCommand("python3",["scripts/pack-backup-component.py",root,zip],{ input:JSON.stringify({version:1,component:"postgres",deployment:current,details:dump}),timeout:600_000 });
    await assertPlatformBackupLink(source);
    if ((await productionDeployment()).deploymentId !== current) throw new Error("Production modifiée pendant la collecte.");
  });
  if (!saved && !await hasVerifiedBackup(source)) throw new Error("Créneau occupé.");
  console.log(saved ? "Base de Vigie publiée et relue dans R2." : "Base de Vigie déjà vérifiée pour le créneau.");
}

(process.argv[2] === "--database-only" ? databaseOnly() : runPlatformBackup({
  projectId: vigieProjectId,
  name: "Vigie",
  inventory: async () => [await productionDeployment()],
  assertLinked: () => assertPlatformBackupLink(vigieVercel),
  sameInventory: ([before], [after]) => before.deploymentId === after.deploymentId && before.commit === after.commit,
  git: { repository, transport: githubApp ? "github-app" : "https", checkout: !githubApp },
  databases: [{
    file: "database.dump",
    windowsClient: 18,
    environment: postgresEnvironment,
    requiredTables: ["public projects", "public project_backups", "public session", "public hosting_connections", "public vercel_connections"],
  }],
  manifest: (services, sources, [{ tableDataEntries }]) => ({
    format: "vigie.vercel-backup", version: 1, project: "Vigie", vercelProjectId, origin,
    capturedAt: new Date().toISOString(), services, sources,
    database: { provider: "neon", format: "pg_dump custom", tableDataEntries },
  }),
}, process.argv.slice(2))).catch(error => {
  console.error("Sauvegarde Vigie en échec.", error instanceof Error ? error.message : "");
  process.exitCode = 1;
});
