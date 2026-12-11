import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { hasVerifiedBackup, runBackup } from "../src/lib/backups";
import { withRailwayInstances } from "../src/lib/updates/docker-node";
import { runCommand } from "../src/lib/updates/process";
import { railwayConnectionRequest } from "../src/lib/updates/providers";
import { transferRailwayArchive } from "./backup-railway-linked";
import { assertPlatformBackupLink } from "./check-platform-backup-link";
import { platformBackupInventory } from "./platform-backup-inventory";
import { francofilRailway as link } from "./platform-backup-targets";

const environmentId = "94c05ada-3169-43a9-9e13-cae4856e9177";
const serviceIds = { web: "b6a172e1-4ba4-43e6-8e5e-5cd95f4bfd8a", surveillance: "a95e175e-f9b4-479f-94ae-83aeadc89638", backups: "6b2e1789-f9d2-4826-9623-8bdb2e19d771" };
const serviceNames = { web: "@francofil/web", surveillance: "francofil-surveillance", backups: "francofil-backups" };
const deploymentSchema = z.object({
  serviceId: z.uuid(), serviceName: z.string(), activeDeployments: z.array(z.object({
    id: z.uuid(), status: z.literal("SUCCESS"), meta: z.object({ imageDigest: z.string().regex(/^sha256:[a-f0-9]{64}$/) }),
  })).length(1),
});
type Deployment = { serviceId: string; deploymentId: string; imageDigest: string };

async function inventory(connectionId: string) {
  await assertPlatformBackupLink({ ...link, connectionId });
  const result = await railwayConnectionRequest(connectionId, `query FrancofilBackup($env:String!){
    environment(id:$env){id projectId name isEphemeral
      volumeInstances(first:1){edges{node{id}}pageInfo{hasNextPage}}
      serviceInstances(first:10){edges{node{serviceId serviceName activeDeployments{id status meta}}}pageInfo{hasNextPage}}
    }
  }`, { env: environmentId });
  const data = z.object({
    environment: z.object({
      id: z.literal(environmentId), projectId: z.literal(link.remoteId), name: z.literal("production"), isEphemeral: z.literal(false),
      volumeInstances: z.object({ edges: z.array(z.unknown()).length(0), pageInfo: z.object({ hasNextPage: z.literal(false) }) }),
      serviceInstances: z.object({ edges: z.array(z.object({ node: deploymentSchema })).length(3), pageInfo: z.object({ hasNextPage: z.literal(false) }) }),
    }),
  }).parse(result);
  function resolve(role: keyof typeof serviceIds): Deployment {
    const service = data.environment.serviceInstances.edges.map(e => e.node).find(s => s.serviceId === serviceIds[role] && s.serviceName === serviceNames[role]);
    if (!service) throw new Error("Service Railway attendu introuvable.");
    const deployment = service.activeDeployments[0];
    return { serviceId: service.serviceId, deploymentId: deployment.id, imageDigest: deployment.meta.imageDigest };
  }
  return { web: resolve("web"), surveillance: resolve("surveillance"), backups: resolve("backups") };
}

async function workerRunning(connectionId: string, deploymentId: string) {
  const raw = await railwayConnectionRequest(connectionId, "query($id:String!){deployment(id:$id){id status instances{status}}}", { id: deploymentId });
  const { deployment } = z.object({ deployment: z.object({ id: z.literal(deploymentId), status: z.literal("SUCCESS"), instances: z.array(z.object({ status: z.string() })) }) }).parse(raw);
  if (deployment.instances.length > 1) throw new Error("État du service de sauvegarde Railway à requalifier.");
  return deployment.instances[0]?.status === "RUNNING";
}

async function main(args: string[]) {
  if (args.length && (args.length !== 1 || !["--plan", "--verify"].includes(args[0]))) throw new Error("Mode inconnu.");
  const known = process.env.VIGIE_BACKUP_RAILWAY_KNOWN_HOST?.trim();
  if (!known || !/^ssh\.railway\.com ssh-ed25519 [A-Za-z0-9+/=]+$/.test(known)) throw new Error("Clé d’hôte manquante.");
  const matches = (await platformBackupInventory()).filter(({ row, blocked, outOfScope }) =>
    row.provider === link.provider && row.projectId === link.projectId && row.remoteId === link.remoteId && !blocked && !outOfScope);
  if (matches.length !== 1) throw new Error("Rattachement Vigie ambigu.");
  const connectionId = matches[0].row.connectionId;
  const services = await inventory(connectionId);
  if (args[0] === "--plan") { console.log("Services de production Railway vérifiés."); return; }
  const started = new Date();
  if (await hasVerifiedBackup(link.projectId, started)) { console.log("Copie hebdomadaire présente dans le stockage."); return; }
  if (args[0] === "--verify") throw new Error("Copie hebdomadaire absente.");
  async function captureApp(service: Deployment, file: string) {
    const command = 'test "$RAILWAY_PROJECT_ID" = ' + link.remoteId + ' && test "$RAILWAY_ENVIRONMENT_ID" = ' + environmentId +
      ' && test "$RAILWAY_SERVICE_ID" = ' + service.serviceId + ' && test "$RAILWAY_DEPLOYMENT_ID" = ' + service.deploymentId +
      " && exec tar --exclude=.git -czf - -C / app";
    await withRailwayInstances({ provider: "railway", connectionId }, service.deploymentId, 1, async (id, ssh, options) => {
      await transferRailwayArchive(["-T", "-a", "-x", ...ssh, id + "@ssh.railway.com", command], file, options);
      return {};
    }, undefined, known);
  }
  async function captureScheduledWorker(service: Deployment, file: string) {
    // Railway stops this service between its two hourly runs. Observe only,
    // leaving time for a second natural run if the first ends mid-transfer.
    const deadline = Date.now() + 68 * 60_000;
    let attempts = 0;
    while (Date.now() < deadline) {
      if (await workerRunning(connectionId, service.deploymentId)) {
        try {
          await captureApp(service, file);
          return;
        } catch (error) {
          await rm(file, { force: true });
          if (++attempts >= 5) throw error;
          await delay(4000);
        }
      } else {
        const minutesSinceSlot = (new Date().getUTCMinutes() + 13) % 30;
        await delay(minutesSinceSlot < 9 ? 3000 : 20_000);
      }
    }
    throw new Error("Exécution naturelle du service de sauvegarde Railway indisponible.");
  }
  const saved = await runBackup(link.projectId, async (folder, zip) => {
    console.log("Capture du worker pendant son exécution Railway planifiée.");
    await captureScheduledWorker(services.backups, join(folder, "backup-worker.tar.gz"));
    for (const role of ["web", "surveillance"] as const) {
      await captureApp(services[role], join(folder, role + ".tar.gz"));
      console.log("Fichiers Railway transférés pour " + role + ".");
    }
    const after = await inventory(connectionId);
    if (!isDeepStrictEqual(services, after)) throw new Error("Production modifiée pendant la collecte.");
    await writeFile(join(folder, "manifest.json"), JSON.stringify({
      format: "vigie.francofil-railway", version: 2, projectId: link.projectId, railwayProjectId: link.remoteId,
      environmentId, capturedAt: started.toISOString(), services,
    }), { mode: 0o600 });
    await runCommand("python3", ["scripts/pack-railway-backup.py", folder, zip], { timeout: 15 * 60_000 });
    await assertPlatformBackupLink({ ...link, connectionId });
  }, started);
  if (!saved && !await hasVerifiedBackup(link.projectId, started)) throw new Error("Créneau occupé ou en attente de reprise.");
  console.log("Sauvegarde Francofil App vérifiée dans R2.");
}

main(process.argv.slice(2)).catch(error => {
  // SDK diagnostics and provider responses may contain private configuration.
  const reason = error instanceof Error ? error.message : "";
  const safe = /^(Rattachement|Service Railway attendu|État du service|Exécution naturelle|Copie hebdomadaire|Production modifiée|Le transfert de l’archive|Créneau occupé|L’étape python3)/;
  console.error("Échec de la sauvegarde Francofil App.", safe.test(reason) ? reason : "Vérifier l’inventaire et les accès du worker.");
  process.exitCode = 1;
});
