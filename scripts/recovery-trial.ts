import { appendFile, chmod, open, rm } from "node:fs/promises";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { z } from "zod";
import { database, postgresPool } from "../src/lib/storage";
import { railwayPostgresTarget as pg, secondaryPostgresId } from "../src/lib/railway-postgres-monitor";
import { backupStores } from "../src/lib/backup-store";
import { latestRecoveryArchive, recoveryKey } from "../src/lib/updates/recovery-review";
import { runCommand } from "../src/lib/updates/process";
import { readRailwayPostgresImage } from "../src/lib/updates/image-registry";

const digest = z.string().regex(/^sha256:[0-9a-f]{64}$/);
const metadata = z.object({imageDigest:digest,volumeId:z.uuid(),deploymentId:z.uuid(),tables:z.array(z.number().int().nonnegative()).min(1).max(10)});
const restore = String.raw`set -eu
  export PGDATA=/tmp/cluster PGHOST=/tmp
  initdb -A trust --no-locale -E UTF8 >/dev/null
  pg_ctl -l /tmp/server.log -o "-c listen_addresses='' -k /tmp" start >/dev/null
  createdb trial
  pg_restore --no-owner --no-privileges --exit-on-error --single-transaction -d trial /backup.dump
  psql -X -v ON_ERROR_STOP=1 -At -d trial -c "select count(*) from pg_tables where schemaname not in ('pg_catalog','information_schema')"
`;

const maria = String.raw`set -eu
  export HOME=/tmp
  mariadb-install-db --no-defaults --datadir=/tmp/db --skip-test-db --auth-root-authentication-method=normal >/dev/null
  mkdir /tmp/empty
  mariadbd --no-defaults --skip-networking --secure-file-priv=/tmp/empty --local-infile=0 --datadir=/tmp/db --socket=/tmp/trial.sock --pid-file=/tmp/db.pid --log-error=/tmp/db.log &
  client() { mariadb --no-defaults --socket=/tmp/trial.sock --local-infile=0 --batch --skip-column-names "$@"; }
  for i in $(seq 1 60); do
    if client -uroot -e 'SELECT 1' >/dev/null 2>&1; then break; fi
    sleep 1
  done
  client -uroot -e "CREATE DATABASE trial CHARACTER SET utf8mb4; CREATE USER 'restore'@'localhost'; GRANT ALL PRIVILEGES ON trial.* TO 'restore'@'localhost'"
  client -urestore --binary-mode trial </backup.sql >/dev/null
  client -urestore trial -e "SELECT COUNT(DISTINCT SUBSTRING_INDEX(table_name,'_',-1)) FROM information_schema.tables WHERE table_schema='trial' AND SUBSTRING_INDEX(table_name,'_',-1) IN ('options','posts','users')"
`;
let stage = "sélection";
const kinds = ["postgres","secondary","wordpress"] as const;
async function main() {
  if (process.argv[2] === "plan") {
    const pending:string[]=[];
    for (const kind of kinds) if (await trial(kind)) pending.push(kind);
    await appendFile(process.env.GITHUB_OUTPUT!, "pending="+JSON.stringify(pending)+"\n");
    console.log("Copies à vérifier",pending.length);
    return;
  }
  await trial(z.enum(kinds).parse(process.env.TRIAL_KIND));
}
async function trial(kind:typeof kinds[number]) {
  // Only prequalified sources. No external path, URL, command or project input.
  const wp = kind === "wordpress";
  const projectId = wp ? "abdacd4b-5854-4329-aa96-d46db4a89e26" : pg.projectId;
  const remoteId = wp ? "71df70d3-d20f-4904-b3c2-d11a9d25ac61" : kind==="secondary"?secondaryPostgresId:pg.serviceId;
  const source = wp ? "o2switch:"+remoteId : kind==="secondary"?"railway:"+pg.railwayProjectId+":postgres":"project:"+projectId;
  stage="connexion à l’inventaire";
  if (!process.env.DATABASE_URL) throw Error();
  const row = await latestRecoveryArchive(projectId,source);
  stage="sélection de la copie qualifiée";
  if (process.argv[2] === "plan" && !row) return false;
  if (!row || (wp && row.source_name !== "francofil.fr") || Number(row.bytes)>2_400_000_000) throw Error();
  const identity = {projectId,remoteId,kind,archiveId:row.id,sha256:row.sha256};
  if (process.argv[2] === "plan") {
    if (process.env.RECHECK === "true") return true;
    const receipt = await database().prepare("SELECT data FROM wordpress_catalog WHERE cache_key=? AND expires_at>?")
      .get(recoveryKey(source,row),new Date().toISOString()) as {data:string}|undefined;
    if (!receipt) return true;
    try {
      const evidence = JSON.parse(receipt.data);
      return Object.entries(identity).some(([key,value])=>evidence[key]!==value) ||
        (wp ? evidence.maria!=="11.4" : !metadata.safeParse(evidence).success);
    } catch { return true; }
  }
  const fingerprint = createHash("sha256").update(JSON.stringify(identity)).digest("hex");
  if (process.argv[2] === "record") {
    stage = "rattachement à la copie";
    if (fingerprint !== process.env.PROOF) throw Error();
    const evidence = wp ? {...identity,maria:z.literal("11.4").parse(JSON.parse(process.env.EVIDENCE || "")?.maria)}
      : {...identity,...metadata.parse(JSON.parse(process.env.EVIDENCE || ""))};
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
  if (wp) {
    stage = "restauration temporaire MariaDB 11.4";
    const dump = join(folder,"database.sql");
    await chmod(dump,0o444);
    const output = await runCommand("docker",["run","--rm","--network=none","--read-only","--cap-drop=ALL","--user=mysql",
      "--security-opt=no-new-privileges","--pids-limit=120","--memory=4g","--tmpfs","/tmp:rw,noexec,nosuid,size=3g",
      "--mount","type=bind,readonly,source="+dump+",target=/backup.sql","--entrypoint","sh","mariadb:11.4","-ec",maria],
      {timeout:720000,env});
    if (output.trim().split("\n").at(-1)!=="3") throw Error();
  } else if (evidence) {
    stage = "identification de la version PostgreSQL";
    const image = await readRailwayPostgresImage(evidence.imageDigest);
    const major = /^(1[6-8])\./.exec(image.version)?.[1];
    if (!major) throw Error();
    stage = "restauration temporaire PostgreSQL "+major;
    for (const [index,tables] of evidence.tables.entries()) {
      const dump = join(folder,kind==="secondary"?"database-"+index+".dump":"database.dump");
      await chmod(dump,0o444);
      const output = await runCommand("docker",["run","--rm","--network=none","--read-only","--cap-drop=ALL","--user=postgres",
        "--security-opt=no-new-privileges","--pids-limit=120","--memory=4g","--tmpfs","/tmp:rw,noexec,nosuid,size=3g",
        "--mount","type=bind,readonly,source="+dump+",target=/backup.dump","--entrypoint","sh","postgres:"+major+"-bookworm","-ec",restore],
        {timeout:720000,env});
      const count = output.trim().split("\n").at(-1)!;
      if (!/^\d+$/.test(count) || tables>0 && Number(count)===0) throw Error();
    }
  }
  await appendFile(process.env.GITHUB_OUTPUT,"proof="+fingerprint+"\nevidence="+JSON.stringify(evidence||{maria:"11.4"})+"\n");
  console.log(wp?"Archive relue et tables WordPress restaurées en isolation.":"Restauration isolée et contrôle des tables terminés.");
}
main().catch(()=>{console.error("Contrôle interrompu pendant la phase de "+stage+".");process.exitCode=1;}).finally(()=>postgresPool().end());
