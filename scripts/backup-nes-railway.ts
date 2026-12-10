import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { hasVerifiedBackup, runBackup, verifyBackupRoundtrip } from "../src/lib/backups";
import { nesRuntime } from "./nes-host-runtime";
import { nesStorage, packNesData } from "./nes-host-storage";

import { captureDatabase } from "./platform-backup";
import { nesRailway } from "./platform-backup-targets";
import { assertPlatformBackupLink } from "./check-platform-backup-link";

const { remoteId: projectId, projectId: vigieProjectId } = nesRailway;
const environmentId = "b3ca01d9-0295-4dab-ac62-7860ba87df95";
const backendId = "0bcc758c-7650-4500-9388-54b5fecbe170";
const appServices = new Map([
  [backendId, "/backend"],
  ["328ed447-5dc3-4a55-9032-c9a86b9637c3", "/docs-site"],
  ["99406b78-0bf3-4f5e-aeaa-9748b2b3a723", "/frontend"],
]);
const supabaseRef = "yaakyyvqcdsizchkiozq";
const digest = z.string().regex(/^sha256:[0-9a-f]{64}$/);
const serviceSchema = z.object({
  serviceId: z.uuid(),
  serviceName: z.string(),
  rootDirectory: z.string().nullable(),
  builder: z.string().nullable(),
  dockerfilePath: z.string().nullable(),
  source: z.object({ image: z.string().nullable() }),
  activeDeployments: z.array(z.object({
    id: z.uuid(), status: z.literal("SUCCESS"),
    meta: z.object({ imageDigest: digest }),
  })).length(1),
});

async function inspectRailway() {
  const token = process.env.VIGIE_NES_RAILWAY_TOKEN;
  if (!token) throw new Error("Jeton Railway NES App absent.");
  const response = await fetch("https://backboard.railway.com/graphql/v2", {
    method: "POST", redirect: "error", signal: AbortSignal.timeout(30_000),
    headers: { "Project-Access-Token": token, "Content-Type": "application/json" },
    body: JSON.stringify({
      query: `query BackupNesApp($id:String!,$project:String!,$backend:String!) {
        projectToken { projectId environmentId }
        variables(projectId:$project,environmentId:$id,serviceId:$backend)
        environment(id:$id) {
          id
          volumeInstances(first:20) { edges { node { volumeId } } pageInfo { hasNextPage } }
          serviceInstances(first:20) {
            pageInfo { hasNextPage }
            edges { node {
              serviceId serviceName rootDirectory builder dockerfilePath source { image }
              activeDeployments { id status meta }
            } }
          }
        }
      }`,
      variables: { id: environmentId, project: projectId, backend: backendId },
    }),
  });
  if (!response.ok) throw new Error("Inventaire de production Railway indisponible.");
  const body = await response.json();
  const parsed = z.object({
    projectToken: z.object({ projectId: z.literal(projectId), environmentId: z.literal(environmentId) }),
    variables: z.object({ SUPABASE_URL: z.string().regex(new RegExp("^https://" + supabaseRef + "\\.supabase\\.co/?$")) }),
    environment: z.object({
      id: z.literal(environmentId),
      volumeInstances: z.object({ edges: z.array(z.unknown()).length(0), pageInfo: z.object({ hasNextPage: z.literal(false) }) }),
      serviceInstances: z.object({
        pageInfo: z.object({ hasNextPage: z.literal(false) }),
        edges: z.array(z.object({ node: serviceSchema })).length(4),
      }),
    }),
  }).safeParse(body.data);
  if (body.errors || !parsed.success) throw new Error("Le périmètre Railway a changé ou contient un volume à qualifier.");
  const services = parsed.data.environment.serviceInstances.edges.map(({ node }) => node)
    .sort((left, right) => left.serviceId.localeCompare(right.serviceId));
  if (![...appServices].every(([id, root]) => services.some(service => service.serviceId === id && service.rootDirectory === root)) ||
      services.filter(service => service.serviceName === "tailscale" && service.source.image?.startsWith("docker.io/tailscale/tailscale@sha256:")).length !== 1) {
    throw new Error("Services de NES App différents du périmètre validé.");
  }
  const deployments = services.map(service => {
    const [{ id: deploymentId, meta }] = service.activeDeployments;
    return {
      service: service.serviceName, serviceId: service.serviceId, deploymentId, root: service.rootDirectory,
      builder: service.builder, dockerfile: service.dockerfilePath, image: service.source.image,
      imageDigest: meta.imageDigest,
    };
  });
  return { deployments, variables: body.data.variables as Record<string, string> };
}


function postgresEnvironment() {
  const password = process.env.VIGIE_NES_DATABASE_PASSWORD;
  const ca = process.env.VIGIE_NES_SUPABASE_CA;
  if (!password || !ca) throw new Error("Accès Supabase du worker incomplet.");
  const env: NodeJS.ProcessEnv = {
    NODE_ENV: "production", PATH: process.env.PATH, SYSTEMROOT: process.env.SYSTEMROOT, WINDIR: process.env.WINDIR,
    PGHOST: "aws-0-eu-west-3.pooler.supabase.com", PGPORT: "5432",
    PGUSER: "vigie_nes_backup." + supabaseRef, PGPASSWORD: password, PGDATABASE: "postgres",
    PGSSLMODE: "verify-full", PGSSLROOTCERT: resolve(ca), PGCONNECT_TIMEOUT: "15",
    PGAPPNAME: "vigie-nes-backup",
  };
  if (process.platform === "win32") env.WSLENV = "PGHOST:PGPORT:PGUSER:PGPASSWORD:PGDATABASE:PGSSLMODE:PGSSLROOTCERT/p:PGCONNECT_TIMEOUT:PGAPPNAME";
  return env;
}

const database = {
  file: "database.dump",
  windowsClient: 17,
  environment: postgresEnvironment,
  dumpOptions: ["--no-owner", "--no-acl", "--schema=public", "--schema=auth", "--schema=storage", "--schema=supabase_migrations"],
  requiredTables: ["public profiles", "auth users", "auth identities", "storage objects"],
};

async function collectData(folder: string, zip: string, includeRuntime: boolean) {
  const startedAt = new Date().toISOString();
  console.log("Contrôle des déploiements et des fichiers Railway.");
  const first = await inspectRailway();
  const runtime = includeRuntime ? await nesRuntime(folder, first.deployments, environmentId) : [];
  console.log("Inventaire des objets et export PostgreSQL.");
  const env = postgresEnvironment();
  const store = nesStorage(first.variables, supabaseRef, env);
  try {
    const snapshot = await store.inventory(id => captureDatabase(folder, {
      ...database, dumpOptions: [...database.dumpOptions, "--snapshot=" + id],
    }, env));
    const dump = snapshot.dump;
    console.log("Inventaire hébergeur vérifié, " + snapshot.objects.length + " objets à copier.");
    const dumpPath = join(folder, database.file);
    const hash = createHash("sha256");
    for await (const chunk of createReadStream(dumpPath)) hash.update(chunk);
    await packNesData("create", folder, zip, []);
    const objects = await store.archive(folder, zip, snapshot.objects);
    const last = await inspectRailway();
    const latestStore = nesStorage(last.variables, supabaseRef, env);
    try {
      if (!isDeepStrictEqual(first.deployments, last.deployments) || !isDeepStrictEqual(store.identity, latestStore.identity)) {
        throw new Error("La production ou la configuration des stockages a changé pendant la collecte.");
      }
    } finally { latestStore.close(); }
    const manifest = {
      format: "vigie.nes-host-data", version: 1, projectId, environmentId, supabaseRef,
      startedAt, capturedAt: new Date().toISOString(), coverage: ["postgres", "supabase-storage", "r2-objects", ...(includeRuntime ? ["railway-runtime"] : [])], runtime,
      deployments: first.deployments, buckets: snapshot.buckets, r2Account: store.identity.account,
      database: { ...dump, bytes: (await stat(dumpPath)).size, sha256: hash.digest("hex") }, objects,
    };
    await writeFile(join(folder, "manifest.json"), JSON.stringify(manifest), { mode: 0o600 });
    await packNesData("finish", folder, zip, []);
    console.log("Archive relue et vérifiée, " + objects.length + " objets et " + dump.tableDataEntries + " tables ou partitions.");
  } finally { store.close(); }
}

async function main(args: string[]) {
  const mode = args[0] ?? "--capture";
  if (args.length > 1 || !["--capture", "--automatic", "--verify", "--automatic-verify", "--verify-r2", "--verify-data"].includes(mode)) {
    throw new Error("Mode de sauvegarde NES inconnu.");
  }
  const includeRuntime = mode !== "--verify-data";
  await assertPlatformBackupLink(nesRailway);
  const collect = async (folder: string, zip: string) => {
    await collectData(folder, zip, includeRuntime);
    await assertPlatformBackupLink(nesRailway);
  };
  if (mode === "--capture" || mode === "--automatic") {
    const started = new Date();
    if (await hasVerifiedBackup(vigieProjectId, started)) {
      console.log("Copie hebdomadaire NES présente dans le stockage.");
      return;
    }
    const saved = await runBackup(vigieProjectId, collect, started);
    if (!saved && !await hasVerifiedBackup(vigieProjectId, started)) {
      throw new Error("Créneau NES réservé ou en attente de reprise.");
    }
    console.log("Archive NES vérifiée dans R2.");
    return;
  }
  if (mode === "--verify-r2") {
    console.log("Archive NES relue dans R2, " + await verifyBackupRoundtrip(collect) + " octets.");
    return;
  }
  const scratch = process.env.VIGIE_BACKUP_SCRATCH_DIRECTORY;
  if (!scratch) throw new Error("Répertoire privé de sauvegarde manquant.");
  const info = await lstat(scratch);
  if (!info.isDirectory() || (process.platform !== "win32" && (info.mode & 0o077))) throw new Error("Répertoire de sauvegarde non privé.");
  const folder = await mkdtemp(join(resolve(scratch), "nes-data-"));
  const zip = join(folder, "nes-data.zip");
  try {
    await collect(folder, zip);
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
}

main(process.argv.slice(2)).catch(error => {
  // Provider errors may contain object keys or credential values.
  const message = error instanceof Error && !(error instanceof z.ZodError) ? error.message : "";
  console.error("Sauvegarde NES App en échec.", /^(Inventaire |Objet |La production |Le périmètre |L’étape |Données attendues |Répertoire |Accès Supabase |Jeton Railway |Créneau NES |Clé d’hôte Railway |Le transfert de l’archive Railway |Rattachement de NES |Archive Railway |Services de NES |Le lien de production |La vérification du lien )/.test(message) ? message : "Vérifier les accès et la capacité du stockage.");
  process.exitCode = 1;
});
