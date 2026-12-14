import { isDeepStrictEqual } from "node:util";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { runBackup, hasVerifiedBackup } from "../src/lib/backups";
import { railwayPostgresTarget as project, secondaryPostgresId } from "../src/lib/railway-postgres-monitor";
import { railwayConnectionRequest } from "../src/lib/updates/providers";
import { withRailwayInstances } from "../src/lib/updates/docker-node";
import { runCommand } from "../src/lib/updates/process";
import { railwayPostgresCommand, transferRailwayArchive } from "./backup-railway-linked";
import { captureDatabase } from "./platform-backup";
import { bilanRailway } from "./platform-backup-targets";
import { assertPlatformBackupLink } from "./check-platform-backup-link";

const secondary = { ...bilanRailway, component:"postgres" as const };
export function secondaryInventory(raw:unknown) {
  const {environment, serviceInstance:s}=z.object({
    environment:z.object({id:z.literal(project.environmentId),projectId:z.literal(project.railwayProjectId),
      name:z.literal("production"),isEphemeral:z.literal(false),
      volumeInstances:z.object({pageInfo:z.object({hasNextPage:z.literal(false)}),edges:z.array(z.object({node:z.object({
        serviceId:z.uuid().nullable(),volumeId:z.uuid(),mountPath:z.string(),state:z.string()
      })}))})}),
    serviceInstance:z.object({serviceId:z.literal(secondaryPostgresId), serviceName:z.literal("Postgres-4DcU"),
      source:z.object({repo:z.null(),image:z.literal("ghcr.io/railwayapp-templates/postgres-ssl:18")}),
      activeDeployments:z.array(z.object({id:z.uuid(),status:z.literal("SUCCESS"),
        meta:z.object({imageDigest:z.string().regex(/^sha256:[0-9a-f]{64}$/)})})).length(1)})
  }).parse(raw);
  const volumes = environment.volumeInstances.edges.map(e=>e.node).filter(v=>v.serviceId===secondaryPostgresId);
  if(volumes.length!==1 || volumes[0].state!=="READY" || volumes[0].mountPath!=="/var/lib/postgresql/data")
    throw Error("Montage PostgreSQL secondaire non confirmé.");
  return {serviceId:s.serviceId,environmentId:environment.id,volumeId:volumes[0].volumeId,
    deploymentId:s.activeDeployments[0].id,imageDigest:s.activeDeployments[0].meta.imageDigest};
}

export async function backupSecondary(connectionId:string, known:string, mode:string|undefined) {
  async function inventory() {
    await assertPlatformBackupLink({...bilanRailway,connectionId});
    return secondaryInventory(await railwayConnectionRequest(connectionId,
      'query VerifyVolume($env:String!,$service:String!){environment(id:$env){id projectId name isEphemeral volumeInstances(first:50){pageInfo{hasNextPage} edges{node{serviceId volumeId mountPath state}}}} serviceInstance(environmentId:$env,serviceId:$service){serviceId serviceName source{repo image} activeDeployments{id status meta}}}',
      {env:project.environmentId,service:secondaryPostgresId}));
  }
  const initial=await inventory();
  const started=new Date();
  if (mode==="--plan" || await hasVerifiedBackup(secondary,started)) return;
  if (mode==="--verify") throw Error("Copie hebdomadaire secondaire absente.");
  const saved=await runBackup(secondary, async (folder,zip)=>{
    const [snapshot]=await withRailwayInstances({provider:"railway",connectionId},initial.deploymentId,1,async(id,args,options)=>{
      const ssh=["-T","-a","-x",...args,id+"@ssh.railway.com"];
      const list=async()=>z.array(z.string().regex(/^[A-Za-z0-9_][A-Za-z0-9_-]{0,62}$/)).min(1).max(10)
        .parse((await runCommand("ssh",[...ssh,railwayPostgresCommand(initial)],options)).trim().split(/\r?\n/));
      const names=await list();
      if(new Set(names).size!==names.length)throw Error();
      const dumps=[];
      for(const [n,name] of names.entries()){
        const dump=await captureDatabase(folder,{file:"database-"+n+".dump",windowsClient:18,requiredTables:[],allowEmpty:true,
          capture:file=>transferRailwayArchive([...ssh,railwayPostgresCommand(initial,name)],file,options,1_000_000_000)});
        dumps.push({...dump,name});
      }
      if(!isDeepStrictEqual(names,await list()))throw Error();
      return {dumps};
    },undefined,known);
    if(!isDeepStrictEqual(initial,await inventory()))throw Error("Production modifiée pendant la collecte.");
    await writeFile(join(folder,"manifest.json"),JSON.stringify({format:"vigie.bilan-secondary",version:1,
      projectId:project.projectId,railwayProjectId:project.railwayProjectId,capturedAt:started.toISOString(),
      database:{...initial,dumps:snapshot.dumps}}),{mode:0o600});
    await runCommand("python3",["scripts/pack-railway-backup.py",folder,zip],{timeout:15*60_000});
    await assertPlatformBackupLink({...bilanRailway,connectionId});
  },started);
  if(!saved && !await hasVerifiedBackup(secondary,started))throw Error("Créneau occupé pour la base secondaire.");
  console.log("Copie secondaire PostgreSQL vérifiée dans le stockage.");
}
