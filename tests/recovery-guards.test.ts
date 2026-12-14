import test from "node:test";
import assert from "node:assert/strict";
import { requireRecoveryDeployment } from "../src/lib/updates/providers";
import { requireLocalBackup } from "../src/lib/updates/wordpress-agent";
import type { UpdateTarget } from "../src/lib/updates/types";

test("Le manifeste local doit protéger les fichiers et la base de cette exécution",()=>{
  const manifest={root:"/wp",runId:"id",createdAt:10000,files:"a".repeat(64),database:"b".repeat(64)};
  const verify=(value:unknown)=>requireLocalBackup({backup:"/private/backups/id",manifest:value},"/private","/wp","id",10000000);
  verify(manifest);
  for (const invalid of [{runId:"old"},{root:"other"},{createdAt:100},{createdAt:12000},{database:""},{files:manifest.database}])
    assert.throws(()=>verify({...manifest,...invalid}));
});
test("Un déploiement inactif, supprimé ou remplacé interdit la publication",async()=>{
  const target={provider:"vercel",remoteId:"project"} as UpdateTarget;
  const base={id:"old",projectId:"project",readyState:"READY",target:"production",deletedAt:0};
  const active={id:"old",status:"SUCCESS",instances:[{status:"RUNNING"}]};
  const readers={vercel:async (_:unknown,path:string)=>path.startsWith("/v13")?base:{id:"project",targets:{production:{id:"old"}}},
    instance:async()=>({serviceInstance:{activeDeployments:[active],latestDeployment:active}})};
  await requireRecoveryDeployment(target,"old",readers as never);
  base.deletedAt=123;
  await assert.rejects(requireRecoveryDeployment(target,"old",readers as never));
  target.provider="railway";
  await requireRecoveryDeployment(target,"old",readers as never);
  await assert.rejects(requireRecoveryDeployment(target,"other",readers as never));
  active.instances[0].status="EXITED";
  await assert.rejects(requireRecoveryDeployment(target,"old",readers as never));
});
