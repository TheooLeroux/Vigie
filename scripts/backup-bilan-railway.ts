import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { hasVerifiedBackup, runBackup } from "../src/lib/backups";
import { railwayPostgresTarget as project } from "../src/lib/railway-postgres-monitor";
import { withRailwayInstances } from "../src/lib/updates/docker-node";
import { runCommand } from "../src/lib/updates/process";
import { railwayConnectionRequest } from "../src/lib/updates/providers";
import { railwayPostgresCommand, transferRailwayArchive } from "./backup-railway-linked";
import { assertPlatformBackupLink } from "./check-platform-backup-link";
import { captureDatabase } from "./platform-backup";
import { bilanRailway as link } from "./platform-backup-targets";
import { platformBackupInventory } from "./platform-backup-inventory";
import { backupSecondary } from "./backup-secondary-postgres";

const ids = {
  frontend: "e885823c-d1d0-4dce-80d4-246eeb3e293b",
  backend: "5de40fc8-627c-4fc4-8ee1-57bb0d784bf9",
  database: project.serviceId,
};


function service(id: string, name: string) {
  return z.object({
    serviceId: z.literal(id), serviceName: z.literal(name),
    activeDeployments: z.array(z.object({
      id: z.uuid(), status: z.literal("SUCCESS"),
      meta: z.object({ imageDigest: z.string().regex(/^sha256:[a-f0-9]{64}$/) }),
    })).length(1),
  }).transform(value => ({
    serviceId: value.serviceId, deploymentId: value.activeDeployments[0].id,
    imageDigest: value.activeDeployments[0].meta.imageDigest,
  }));
}

async function inventory(connectionId: string) {
  await assertPlatformBackupLink({ ...link, connectionId });
  const result = await railwayConnectionRequest(connectionId, `query BilanBackup($env:String!, $project:String!, $front:String!, $back:String!, $db:String!){
    environment(id:$env){id projectId name isEphemeral volumeInstances(first:50){edges{node{serviceId volumeId mountPath state}} pageInfo{hasNextPage}}}
    frontend:serviceInstance(environmentId:$env,serviceId:$front){...BilanService}
    backend:serviceInstance(environmentId:$env,serviceId:$back){...BilanService}
    database:serviceInstance(environmentId:$env,serviceId:$db){...BilanService}
    ref:variables(projectId:$project,environmentId:$env,serviceId:$back,unrendered:true)
    config:variables(projectId:$project,environmentId:$env,serviceId:$back)
    dbConfig:variables(projectId:$project,environmentId:$env,serviceId:$db)
  } fragment BilanService on ServiceInstance {serviceId serviceName activeDeployments{id status meta}}`,
  { env: project.environmentId, project: project.railwayProjectId, front: ids.frontend, back: ids.backend, db: ids.database });
  const data = z.object({
    environment: z.object({ id: z.literal(project.environmentId), projectId: z.literal(project.railwayProjectId),
      name: z.literal("production"), isEphemeral: z.literal(false), volumeInstances: z.object({
        pageInfo: z.object({ hasNextPage: z.literal(false) }),
        edges: z.array(z.object({ node: z.object({ serviceId: z.string().nullable(), volumeId: z.uuid(), mountPath: z.string(), state: z.string() }) })),
      }) }),
    frontend: service(ids.frontend, "frontend"), backend: service(ids.backend, "backend"), database: service(ids.database, project.name),
    ref: z.object({ DATABASE_URL: z.string() }), config: z.object({ DATABASE_URL: z.string() }), dbConfig: z.record(z.string(), z.string()),
  }).parse(result);
  const ref = /^\$\{\{Postgres\.(DATABASE_URL|DATABASE_PUBLIC_URL)\}\}$/.exec(data.ref.DATABASE_URL);
  if (!ref || data.dbConfig[ref[1]] !== data.config.DATABASE_URL) throw new Error("Liaison PostgreSQL de production modifiée.");
  const url = new URL(data.config.DATABASE_URL);
  const name = decodeURIComponent(url.pathname.slice(1));
  if (!["postgresql:", "postgres:"].includes(url.protocol) || !/^[A-Za-z0-9_][A-Za-z0-9_-]{0,62}$/.test(name) || url.searchParams.has("options")) {
    throw new Error("Cible PostgreSQL ambiguë.");
  }
  const volumes = data.environment.volumeInstances.edges.map(e => e.node);
  const dbVolumes = volumes.filter(v => v.serviceId === ids.database);
  if (dbVolumes.length !== 1 || dbVolumes[0].mountPath !== "/var/lib/postgresql/data" || dbVolumes[0].state !== "READY" ||
      volumes.some(v => v.serviceId === ids.frontend || v.serviceId === ids.backend)) throw new Error("Montages de production à requalifier.");
  return { frontend: data.frontend, backend: data.backend, database: { ...data.database, name, volumeId: dbVolumes[0].volumeId } };
}

async function main() {
  const args = process.argv.slice(2);
  if (args.length && (args.length !== 1 || !["--plan", "--verify"].includes(args[0]))) throw new Error("Mode inconnu.");
  const known = process.env.VIGIE_BACKUP_RAILWAY_KNOWN_HOST?.trim();
  if (!known || !/^ssh\.railway\.com ssh-ed25519 [A-Za-z0-9+/=]+$/.test(known)) throw new Error("Clé d’hôte manquante.");
  const matches = (await platformBackupInventory()).filter(({ row, blocked, outOfScope }) =>
    row.provider === link.provider && row.projectId === link.projectId && row.remoteId === link.remoteId && !blocked && !outOfScope);
  if (matches.length !== 1) throw new Error("Rattachement Vigie ambigu.");
  const target = { provider: link.provider, connectionId: matches[0].row.connectionId };
  // The secondary volume has its own slot. A failure must never prevent collection of the linked application.
  let failure: unknown;
  try { await primary(target, known, args); } catch (error) { failure = error; }
  await backupSecondary(target.connectionId, known, args[0]);
  if (failure) throw failure;
}

async function primary(target: {provider:"railway";connectionId:string}, known:string, args:string[]) {
  const initial = await inventory(target.connectionId);
  if (args[0] === "--plan") {
    console.log("Production vérifiée : frontend, backend et base liée " + initial.database.name + ".");
    return;
  }
  const started = new Date();
  if (await hasVerifiedBackup(project.projectId, started)) {
    console.log("Copie hebdomadaire présente dans le stockage.");
    return;
  }
  async function transfer(deploymentId: string, command: string, file: string) {
    await withRailwayInstances(target, deploymentId, 1, async (id, args, options) => {
      await transferRailwayArchive(["-T", "-a", "-x", ...args, id + "@ssh.railway.com", command], file, options);
      return {};
    }, undefined, known);
  }
  if (args[0] === "--verify") throw new Error("Copie hebdomadaire absente du stockage.");
  const saved = await runBackup(project.projectId, async (folder, zip) => {
    for (const role of ["frontend", "backend"] as const) {
      const current = initial[role];
      const paths = role === "frontend" ? "app assets" : "app";
      const command = 'test "$RAILWAY_SERVICE_ID" = ' + current.serviceId +
        ' && test "$RAILWAY_PROJECT_ID" = ' + project.railwayProjectId +
        ' && test "$RAILWAY_ENVIRONMENT_ID" = ' + project.environmentId +
        ' && test "$RAILWAY_DEPLOYMENT_ID" = ' + current.deploymentId +
        " && exec tar --exclude=.git -czf - -C / " + paths;
      await transfer(current.deploymentId, command, join(folder, role + ".tar.gz"));
      console.log("Fichiers Railway transférés pour le " + role + ".");
    }
    const db = initial.database;
    const command = railwayPostgresCommand({ ...db, environmentId: project.environmentId }, db.name);
    const dump = await captureDatabase(folder, { file: "database.dump", windowsClient: 18, requiredTables: [], allowEmpty: false,
      capture: file => transfer(db.deploymentId, command, file) });
    if (!isDeepStrictEqual(initial, await inventory(target.connectionId))) throw new Error("Production modifiée pendant la collecte.");
    await writeFile(join(folder, "manifest.json"), JSON.stringify({
      format: "vigie.bilan-railway", version: 1, projectId: project.projectId, railwayProjectId: project.railwayProjectId,
      environmentId: project.environmentId, capturedAt: started.toISOString(), frontend: initial.frontend, backend: initial.backend,
      database: { ...db, ...dump },
    }), { mode: 0o600 });
    await runCommand("python3", ["scripts/pack-railway-backup.py", folder, zip], { timeout: 15 * 60_000 });
    await assertPlatformBackupLink({ ...link, connectionId: target.connectionId });
    console.log("Archives validées et export vérifié pour " + dump.tableDataEntries + " tables ou partitions.");
  }, started);
  if (!saved && !await hasVerifiedBackup(project.projectId, started)) throw new Error("Créneau occupé ou en attente de reprise.");
  console.log("Sauvegarde Mon bilan Prévention vérifiée dans R2.");
}

main().catch(error => {
  // Provider and connection errors can carry credentials or private data.
  const reason = error instanceof Error ? error.message : "";
  const safe = /^(Copie hebdomadaire|Rattachement Vigie|Liaison PostgreSQL|Cible PostgreSQL|Montages de production|Production modifiée|Créneau occupé|Le transfert de l’archive|Données attendues|L’étape (pg_restore|python3)|Clé d’hôte)/;
  console.error("Échec de la sauvegarde Mon bilan Prévention.", safe.test(reason) ? reason : "Vérifier l’inventaire et les accès du worker.");
  process.exitCode = 1;
});
