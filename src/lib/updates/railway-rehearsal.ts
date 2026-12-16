import { runCommand } from "./process";
import type { Trial } from "./isolated-review";

export type RailwayRecipe="static"|"adonis";

// An empty database per attempt, no external interface, volume, host port,
// client dump or credential. Only the application joins its loopback.
const bootstrap=`set -eu
export PGDATA=/tmp/cluster PGHOST=/tmp
initdb --auth-local=trust --auth-host=reject --no-locale -E UTF8 >/dev/null
echo 'host trial,trial_checks trial 127.0.0.1/32 trust' > /tmp/allow
cat "$PGDATA/pg_hba.conf" >> /tmp/allow
cp /tmp/allow "$PGDATA/pg_hba.conf"
pg_ctl -l /tmp/start.log -o "-c listen_addresses='' -k /tmp" start >/dev/null
createuser --no-superuser --no-createrole --no-createdb trial
createdb -O trial trial
createdb -O trial trial_checks
pg_ctl -m fast stop >/dev/null
exec postgres -k /tmp -c listen_addresses=127.0.0.1`;

export async function trialDatabase<T>(run:(id:string)=>Promise<T>, execute=runCommand) {
  const id=(await execute("docker",["run","--detach","--rm","--network=none","--user=postgres","--read-only",
    "--cap-drop=ALL","--security-opt=no-new-privileges","--memory=1g","--pids-limit=96",
    "--tmpfs","/tmp:rw,noexec,nosuid,size=768m","--entrypoint","sh","postgres:17-alpine","-ec",bootstrap],
    {timeout:120000})).trim();
  if (!/^[0-9a-f]{64}$/.test(id)) throw new Error("Base temporaire non confirmée.");
  try {
    await execute("docker",["exec",id,"sh","-ec",
      "for i in $(seq 1 60); do if psql -h 127.0.0.1 -U trial -d trial -w -c 'SELECT 1' >/dev/null 2>&1; then exit 0; fi; sleep 1; done; exit 1"],
      {timeout:70000});
    return await run(id);
  } finally {
    await execute("docker",["rm","--force",id],{timeout:30000});
  }
}

export async function withTrialPostgres(args:string[], execute=runCommand) {
  if (args.filter(a=>a.startsWith("--network")).join()!=="--network=none")
    throw new Error("Isolation réseau absente.");
  return trialDatabase(async id=>{
    const raw=await execute("docker",args.map(a=>a==="--network=none"?"--network=container:"+id:a),{timeout:660000});
    const report=JSON.parse(raw);
    if (!report.passed?.includes("migration")) return raw;
    // A successful CLI exit alone cannot demonstrate that a migration ran.
    const count=await execute("docker",["exec",id,"psql","-X","-qAt","-w","-h","127.0.0.1","-U","trial","-d","trial",
      "-c","SELECT count(*) FROM public.adonis_schema"],{timeout:15000}).catch(()=>"");
    return JSON.stringify({...report,migrations:/^[1-9]\d{0,5}$/.test(count.trim())?Number(count):0});
  },execute);
}

export function checkedRailway(trial:Trial,raw:string,recipe:RailwayRecipe):Trial {
  const {passed,http,migrations}=JSON.parse(raw);
  if (trial.status!=="passed" && !passed.includes("http")) return trial;
  if (recipe==="adonis" && !(Number.isInteger(migrations) && migrations>0))
    return {...trial,status:trial.status==="blocked"?"blocked":"incomplete",
      message:trial.message+" Aucune migration confirmée dans la base de démarrage."};
  const required=recipe==="static" ? ["build","http"] : ["build","production-deps","migration","http","restart"];
  if (!required.every(step=>passed.includes(step)) || (recipe==="static" ? http!==200 :
      !Number.isInteger(http) || http<200 || http>=500))
    return trial.status==="passed" ? {...trial,status:"incomplete",message:"Démarrage local de la recette Railway non confirmé."} : trial;
  return {...trial,message:trial.message+" "+(recipe==="static" ?
    "HTTP 200 et page identique à dist/index.html." :
    "PostgreSQL 17 vierge et configuration fictive. "+migrations+" migration(s) enregistrée(s). Réponse HTTP "+http+" sur /, sans validation métier.")+
    " Simulation Node seule. La bascule en production reste à valider."};
}
