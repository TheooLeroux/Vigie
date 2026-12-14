import { appendFile, chmod, open, rm } from "node:fs/promises";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { z } from "zod";
import { database, postgresPool } from "../src/lib/storage";
import { railwayPostgresTarget as pg } from "../src/lib/railway-postgres-monitor";
import { backupStores } from "../src/lib/backup-store";
import { latestRecoveryArchive, recoveryKey } from "../src/lib/updates/recovery-review";
import { runCommand } from "../src/lib/updates/process";
import { readRailwayPostgresImage } from "../src/lib/updates/image-registry";

const digest = z.string().regex(/^sha256:[0-9a-f]{64}$/);
const metadata = z.object({imageDigest:digest,volumeId:z.uuid(),deploymentId:z.uuid()});
const restore = String.raw`set -eu
  export PGDATA=/tmp/cluster PGHOST=/tmp
  initdb -A trust --no-locale -E UTF8 >/dev/null
  pg_ctl -l /tmp/server.log -o "-c listen_addresses='' -k /tmp" start >/dev/null
  createdb trial
  pg_restore --no-owner --no-privileges --exit-on-error --single-transaction -d trial /backup.dump
  psql -X -v ON_ERROR_STOP=1 -At -d trial -c "select count(*) from pg_tables where schemaname not in ('pg_catalog','information_schema')" | grep -Eq '^[1-9][0-9]*$'
`;

let stage = "sélection";
async function main() {
  const kind = z.enum(["postgres","wordpress"]).parse(process.env.TRIAL_KIND);
  // Only the two prequalified sources. No external path, URL, command or project input.
  const wp = kind === "wordpress";
  const projectId = wp ? "abdacd4b-5854-4329-aa96-d46db4a89e26" : pg.projectId;
  const remoteId = wp ? "71df70d3-d20f-4904-b3c2-d11a9d25ac61" : pg.serviceId;
  const source = wp ? "o2switch:"+remoteId : "project:"+projectId;
  const row = await latestRecoveryArchive(projectId,source);
  if (!row || (wp && row.source_name !== "francofil.fr") || Number(row.bytes)>2_400_000_000) throw Error();
  const identity = {projectId,remoteId,kind,archiveId:row.id,sha256:row.sha256};
  const fingerprint = createHash("sha256").update(JSON.stringify(identity)).digest("hex");
  if (process.argv[2] === "record") {
    stage = "rattachement à la copie";
    if (fingerprint !== process.env.PROOF) throw Error();
    const evidence = wp ? identity : {...identity,...metadata.parse(JSON.parse(process.env.EVIDENCE || ""))};
    const expires = new Date(Date.parse(row.created_at)+8*86400000).toISOString();
    await database().prepare("INSERT INTO wordpress_catalog(cache_key,data,expires_at) VALUES(?,?,?) ON CONFLICT(cache_key) DO UPDATE SET data=excluded.data,expires_at=excluded.expires_at")
      .run(recoveryKey(source,row), JSON.stringify({...evidence,checkedAt:new Date().toISOString()}), expires);
    console.log("Contrôle rattaché à la sauvegarde.");
    return;
  }
  const folder = process.env.TRIAL_DIR!;
  if (!folder || !process.env.GITHUB_OUTPUT || process.argv[2] !== "check") throw Error();
  stage = "lecture du stockage";
  const object = await database().prepare("SELECT storage_id,owner FROM project_backups WHERE id=? AND source_id=? AND sha256=? AND state='ready'")
    .get(row.id,source,row.sha256) as {storage_id:string;owner:string}|undefined;
  if (!object?.storage_id.startsWith("s3:")) throw Error();
  const response = await backupStores().byId.get(object.storage_id)?.download({...row,owner:object.owner},"backup.zip");
  if (response?.status !== 302) throw Error();
  const url = new URL(response.headers.get("location")!);
  if (url.protocol !== "https:" || url.origin !== new URL(process.env.VIGIE_BACKUP_S3_ENDPOINT!).origin) throw Error();
  const archive = await fetch(url,{redirect:"error", signal:AbortSignal.timeout(600000)});
  if (!archive.ok || !archive.body || Number(archive.headers.get("content-length")) !== Number(row.bytes)) throw Error();
  const file = await open(join(folder,"archive.zip"),"wx",0o600);
  try {
    let count = 0;
    const hash = createHash("sha256");
    for await (const chunk of archive.body) {
      count+=chunk.length;
      if (count>Number(row.bytes)) throw Error();
      await file.writeFile(chunk);
      hash.update(chunk);
    }
    if (count !== Number(row.bytes) || hash.digest("hex") !== row.sha256) throw Error();
  } finally { await file.close(); }
  stage = "vérification de l’archive";
  const env = {PATH:process.env.PATH,NODE_ENV:"production" as const};
  const report = await runCommand("python3",["scripts/verify-recovery.py",folder,projectId,remoteId,kind,wp?"francofil.fr":""],{timeout:360000,env});
  await rm(join(folder,"archive.zip"));
  const evidence = wp ? undefined : metadata.parse(JSON.parse(report));
  if (evidence) {
    stage = "identification de la version PostgreSQL";
    const image = await readRailwayPostgresImage(evidence.imageDigest);
    const major = /^(1[6-8])\./.exec(image.version)?.[1];
    if (!major) throw Error();
    stage = "restauration temporaire PostgreSQL "+major;
    const dump = join(folder,"database.dump");
    await chmod(dump,0o444);
    await runCommand("docker",["run","--rm","--network=none","--read-only","--cap-drop=ALL","--user=postgres",
      "--security-opt=no-new-privileges","--pids-limit=120","--memory=4g","--tmpfs","/tmp:rw,noexec,nosuid,size=3g",
      "--mount","type=bind,readonly,source="+dump+",target=/backup.dump","--entrypoint","sh","postgres:"+major+"-bookworm","-ec",restore],
      {timeout:720000,env});
  }
  await appendFile(process.env.GITHUB_OUTPUT,"proof="+fingerprint+"\nevidence="+JSON.stringify(evidence||{})+"\n");
  console.log(wp?"Fichiers WordPress et export SQL relus, empreintes vérifiées.":"Restauration isolée et présence de tables confirmées.");
}
main().catch(()=>{console.error("Contrôle interrompu pendant la phase de "+stage+".");process.exitCode=1;}).finally(()=>postgresPool().end());
