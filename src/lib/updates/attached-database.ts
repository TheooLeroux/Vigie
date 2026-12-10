import { Client } from "pg";
import { z } from "zod";
import { convexTarget } from "../convex-monitor";
import { readProductionConvex } from "../connectors/production-convex";
import { neonTargets, neonMonitorRole } from "../neon-monitor";
import { railwayPostgresTarget } from "../railway-postgres-monitor";
import { supabaseTargets } from "../supabase-monitor";
import { database } from "../storage";
import { railwayConnectionRequest } from "./providers";
import { withRailwayInstances } from "./docker-node";
import { runCommand } from "./process";

async function railwayConnection(projectId: string, remoteId: string) {
  const rows = await database().prepare("SELECT connection_id FROM railway_projects WHERE project_id=? AND remote_id=? AND missing_since IS NULL")
    .all(projectId, remoteId) as { connection_id: string }[];
  if (rows.length !== 1) throw new Error("Rattachement Railway à vérifier.");
  return rows[0].connection_id;
}

async function railwaySql() {
  const target = railwayPostgresTarget;
  const connectionId = await railwayConnection(target.projectId, target.railwayProjectId);
  const binding = await railwayConnectionRequest(connectionId, `query DatabaseCheck($env:String!,$service:String!){
    environment(id:$env){id projectId name isEphemeral}
    serviceInstance(environmentId:$env,serviceId:$service){serviceId source{image} activeDeployments{id status}}
  }`, { env: target.environmentId, service: target.serviceId });
  const { serviceInstance } = z.object({
    environment: z.object({ id: z.literal(target.environmentId), projectId: z.literal(target.railwayProjectId), name: z.literal("production"), isEphemeral: z.literal(false) }),
    serviceInstance: z.object({ serviceId: z.literal(target.serviceId), source: z.object({ image: z.string().regex(/^ghcr\.io\/railwayapp-templates\/postgres-ssl(?:[:@]|$)/) }),
      activeDeployments: z.array(z.object({ id: z.uuid(), status: z.literal("SUCCESS") })).length(1) }),
  }).parse(binding);
  const deployment = serviceInstance.activeDeployments[0].id;
  const command = 'test "$RAILWAY_SERVICE_ID" = ' + target.serviceId + ' && test "$RAILWAY_ENVIRONMENT_ID" = ' + target.environmentId +
    ' && test "$RAILWAY_DEPLOYMENT_ID" = ' + deployment +
    ' && exec env -i PATH=/usr/local/bin:/usr/bin:/bin PGHOST=/var/run/postgresql PGPORT=5432 PGUSER="${POSTGRES_USER:-postgres}"' +
    ' PGPASSWORD="${POSTGRES_PASSWORD:?}" PGDATABASE="${POSTGRES_DB:-postgres}" PGOPTIONS="-c default_transaction_read_only=on -c statement_timeout=5000" PGCONNECT_TIMEOUT=5' +
    ' psql -X -w -A -t -v ON_ERROR_STOP=1 -c "SELECT 1"';
  // Same approved public host key as the Railway backup connection.
  const hostKey = "ssh.railway.com ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIJ8X3z81/tuP7CvmK3ZqWgwEvHUR6b04oi2lQJGld2C1";
  await withRailwayInstances({ provider: "railway", connectionId }, deployment, 1, async (id, args, options) => {
    const output = await runCommand("ssh", ["-T", "-a", "-x", ...args, id + "@ssh.railway.com", command], options);
    if (output.trim() !== "1") throw new Error("Résultat SQL inattendu.");
    return {};
  }, undefined, hostKey);
}

export async function readAttachedDatabase(id: string) {
  const supabase = supabaseTargets.find(t => id === "supabase:" + t.ref);
  const neon = neonTargets.find(t => id === "neon:" + t.ref);
  if (neon || supabase) {
    const target = (neon ?? supabase)!;
    const password = process.env[target.passwordKey];
    if (!password || (supabase && !process.env.VIGIE_NES_SUPABASE_CA)) throw new Error("Accès SQL du compte de supervision indisponible.");
    const name = neon?.database ?? "postgres";
    const client = new Client({ host: neon?.host ?? supabase!.poolerHost, port: 5432, database: name,
      user: neon ? neonMonitorRole : (supabase!.role ?? "vigie_supabase_monitor") + "." + target.ref, password,
      ssl: { rejectUnauthorized: true, ca: supabase ? process.env.VIGIE_NES_SUPABASE_CA : undefined },
      enableChannelBinding: !!neon, connectionTimeoutMillis: 10_000, query_timeout: 8000, application_name: "vigie-update-check" });
    try {
      await client.connect();
      await client.query("BEGIN READ ONLY");
      const { rows } = await client.query("SELECT 1 AS ok, current_database() AS name");
      if (rows[0]?.ok !== 1 || rows[0]?.name !== name) throw new Error("Base inattendue.");
      await client.query("ROLLBACK");
    } catch { throw new Error("La requête PostgreSQL du compte de supervision a échoué."); }
    finally { await client.end().catch(() => undefined); }
    return "PostgreSQL a confirmé SELECT 1 dans " + name + ".";
  }
  if (id === "railway-postgres:" + railwayPostgresTarget.serviceId) {
    try { await railwaySql(); } catch { throw new Error("La lecture SQL du service PostgreSQL Railway actif a échoué."); }
    return "SELECT 1 confirmé dans le conteneur PostgreSQL actif.";
  }
  if (id === "convex:" + convexTarget.deployment) {
    const connection = await railwayConnection(convexTarget.projectId, convexTarget.railwayProjectId);
    const result = await readProductionConvex(connection).catch(() => { throw new Error("Requête de métadonnées Convex non confirmée."); });
    return "Requête Convex confirmée sur " + result.deployment + " (" + result.functionCount + " fonctions).";
  }
  throw new Error("Aucune sonde correspondant à cette base.");
}
