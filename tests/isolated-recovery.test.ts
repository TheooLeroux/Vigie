import "./auth-fixture";
import test from "node:test";
import assert from "node:assert/strict";
import { secondaryInventory } from "../scripts/backup-secondary-postgres";
import { railwayPostgresTarget as pg, secondaryPostgresId } from "../src/lib/railway-postgres-monitor";
import { recoverySource } from "../src/lib/updates/recovery-review";
import { directOffers, railwayActivity, trialReport } from "../src/lib/updates/isolated-review";

test("Le second volume de Bilan possède une archive distincte et ne peut pas usurper celle du backend",()=>{
  const slot = {projectId:pg.projectId,remoteId:secondaryPostgresId,mode:"image",provider:"railway",environmentId:pg.environmentId} as const;
  assert.equal(recoverySource(slot),"railway:"+pg.railwayProjectId+":postgres");
  const input={environment:{id:pg.environmentId,projectId:pg.railwayProjectId,name:"production",isEphemeral:false,
    volumeInstances:{pageInfo:{hasNextPage:false},edges:[{node:{serviceId:secondaryPostgresId,volumeId:crypto.randomUUID(),
      mountPath:"/var/lib/postgresql/data",state:"READY"}}]}},serviceInstance:{serviceId:secondaryPostgresId,
    serviceName:"Postgres-4DcU",source:{repo:null,image:"ghcr.io/railwayapp-templates/postgres-ssl:18"},
    activeDeployments:[{id:crypto.randomUUID(),status:"SUCCESS",meta:{imageDigest:"sha256:"+"a".repeat(64)}}]}};
  assert.equal(secondaryInventory(input).serviceId,secondaryPostgresId);
  input.environment.volumeInstances.edges[0].node.serviceId=pg.serviceId;
  assert.throws(()=>secondaryInventory(input));
  input.environment.volumeInstances.edges[0].node.serviceId=secondaryPostgresId;
  input.environment.volumeInstances.pageInfo.hasNextPage=true;
  assert.throws(()=>secondaryInventory(input));
});
test("Une tâche périodique au repos est distinguée d’un processus permanent arrêté",()=>{
  const data={activeDeployments:[{id:"d",status:"SUCCESS",instances:[{status:"EXITED"}]}],
    cronSchedule:"17,47 * * * *",nextCronRunAt:new Date(10000).toISOString()};
  assert.equal(railwayActivity(data,"d",true,0).status,"passed");
  assert.equal(railwayActivity(data,"d",true,11000).status,"incomplete");
  assert.equal(railwayActivity(data,"old",true,0).status,"incomplete");
  assert.equal(railwayActivity({...data,cronSchedule:null},"d",false,0).status,"blocked");
});
test("Le repli hors ligne garde les types Node et écarte les versions étrangères au déploiement",()=>{
  const updates=["lib 1.0.0 → 1.0.2","@types/node 26.0.0 → 26.1.0","stale 2.0.0 → 2.1.0"].map(x=>"app · "+x+" : version stable disponible, compatibilité à valider.");
  assert.deepEqual(directOffers("app",updates,{lib:"1.0.0","@types/node":"26.0.0",stale:"1.0.0"}),["lib · 1.0.0 → 1.0.2"]);
  const raw=JSON.stringify({passed:["test","build"],node:"24.24.0"});
  assert.equal(trialReport("App",raw,"24","26.13.0").status,"blocked");
  assert.equal(trialReport("App",raw,"24","^24").status,"passed");
});
