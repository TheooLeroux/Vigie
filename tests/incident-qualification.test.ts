import "./auth-fixture";
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { activityPage } from "../src/lib/activity";
import { createProject, save } from "../src/lib/db";
import { createProjectSchema } from "../src/lib/validation";
import { hostingStorage } from "../src/lib/hosting-storage";
import { incidentReport, type IncidentRow } from "../src/lib/incident-history";
import { changedBlockedSource, deferRepeatedAssessment } from "../src/lib/updates/assessment-retry";
import { replacementInventory } from "../src/lib/updates/self-assessment";
import { vigieInstalledTarget } from "../src/lib/vercel-installed-packages";
import { healthUpdates } from "./project-health-fixture";
import type { UpdateRun } from "../src/lib/updates/types";

const at = (minute: number) => new Date(Date.UTC(2026,1,1,0,minute)).toISOString();
async function journal() {
  const {id:projectId} = await createProject("live",createProjectSchema.parse({name:"Test " + randomUUID()}));
  const db = await hostingStorage();
  const add = (minute:number, action:string, detail:string) => save("activity","live",{
    id:randomUUID(), projectId, projectName:"Test", action, detail, createdAt:at(minute),
  },projectId);
  const proof = async (minute:number, state:string, message:string, patch = {}, remote = "secret-remote") => {
    const requestId = randomUUID();
    await db.prepare("INSERT INTO wordpress_catalog(cache_key,data,expires_at) VALUES(?,?,?)").run(
      "vercel:receipt:dependency-build:connection:" + remote + ":" + projectId + ":" + requestId,
      JSON.stringify({requestId,environment:"production",state,message,startedAt:at(minute),
        deploymentId:"secret-deployment",productionId:"old",lockDigest:"a".repeat(64),...patch}),at(100));
  };
  return {add,proof,read: (query="") => activityPage({projectId,view:"incidents",query},"live")};
}

test("Un reçu de production identifie un service historique et seule une nouvelle publication en confirme la reprise",async () => {
  const {add,proof,read} = await journal();
  await add(5,"updates.source.failed","incompatible");
  await proof(1,"failed","incompatible",{sourceIncompatible:true});
  await proof(2,"ready","déjà en cours");
  await add(6,"updates.vercel.ready","déjà en cours");
  await proof(7,"ready","autre",{},"autre");
  await add(8,"updates.vercel.ready","autre");
  await proof(9,"ready","sans journal");
  assert.equal((await read()).counts?.open,1);
  for (const [i,patch] of [{lockDigest:undefined},{lockDigest:"invalid"},{environment:"preview"},
      {productionId:"secret-deployment"},{state:"built"},{requestId:"autre"}].entries()) {
    await proof(10+i,"ready","essai"+i,patch);
    await add(20+i,"updates.vercel.ready","essai"+i);
    assert.equal((await read()).counts?.open,1);
  }
  await proof(26,"ready","succès");
  await add(27,"updates.vercel.ready","succès");
  const page = await read("incompatible");
  assert.equal(page.items[0].incident?.recoveredAt,at(27));
  assert.equal(page.items[0].incident?.verifiedPublication,true);
  assert.doesNotMatch(JSON.stringify(page),/secret-|lockDigest|connection/);
  await proof(28,"failed","incompatible",{sourceIncompatible:true});
  await add(29,"updates.source.failed","incompatible");
  assert.equal((await read()).items[0].incident?.state,"open");
});

test("Cible ambiguë, mauvais projet, action ou chronologie incorrecte ne donnent aucune preuve",async () => {
  const {add,proof,read} = await journal();
  await add(5,"updates.vercel.failed","échec");
  await (await journal()).proof(1,"failed","échec");
  await proof(2,"failed","échec",{sourceIncompatible:true});
  await proof(6,"failed","échec");
  assert.equal((await read()).counts?.unverified,1);
  await proof(1,"failed","échec");
  await proof(7,"ready","ok");
  await proof(7,"ready","ok",{},"second");
  await add(8,"updates.vercel.ready","ok");
  assert.equal((await read()).counts?.open,1);
  await proof(3,"failed","échec",{},"second");
  assert.equal((await read()).counts?.unverified,1);
});

test("Les fenêtres distinguent répétition, récidive après reprise, délai et reports réels",() => {
  const row = (minute:number, restored:number|null):IncidentRow => ({
    data: JSON.stringify({action:"hosting.failed",createdAt:at(minute),detail:"panne",projectId:"p"}),
    detail:"panne",recovery:restored === null ? null : at(restored),
  });
  const day = 1440;
  const rows = [row(0,null),row(-10,null),row(-7*day,-7*day+12),row(-8*day,-7*day+12),row(-31*day,-31*day+3)];
  const { periods, groups } = incidentReport(rows,[],Date.parse(at(0)),[at(-3),at(-8*day)]);
  assert.equal(groups[0].incident?.count,5);
  assert.equal(groups[0].incident?.state,"open");
  assert.deepEqual(periods?.map(p=>[p.days,p.repeated,p.relapsed,p.recovered,p.recoveries,p.meanMinutes,p.deferred]),
    [[7,1,1,1,1,12,1],[30,1,1,1,1,12,2]]);
  assert.equal(incidentReport(rows.slice(0,2),[],Date.parse(at(0)),[]).periods?.[0].meanMinutes,null);
});

test("Un bilan de plusieurs services ne peut être reporté si un seul résultat manque, évolue ou est transitoire",() => {
  const base = healthUpdates().runs[0];
  const last:UpdateRun = {...base,purpose:"assessment",stage:"failed",assessmentEngine:"abc",
    targets:[base.targets[0],{...base.targets[0],id:"second"}], assessmentSources:{target:"a",second:"b"},
    results:["target","second"].map(targetId=>({...base.results[0],targetId,stage:"failed",message:"GIT_METADATA"})),
    updatedAt:at(0)};
  const before = {...last,id:"before"};
  const next = {...last,stage:"queued" as const,results:[],createdAt:at(30)};
  assert.ok(deferRepeatedAssessment(next,[last,before]));
  for (const patch of [{stage:"completed" as const},{message:"HTTP 503"},{targetId:"target"},{message:"ERR_PNPM_UNSUPPORTED_ENGINE"}]) {
    const results = [last.results[0],{...last.results[1],...patch}];
    assert.equal(deferRepeatedAssessment(next,[last,{...before,results}]),false);
  }
  assert.equal(deferRepeatedAssessment({...next,assessmentSources:{target:"a",second:"c"}},[last,before]),false);
  const review = {kind:"sources" as const,blocker:"configuration",offers:[]};
  const blocked:UpdateRun = {...last,stage:"completed",results:[{...base.results[0],review}]};
  assert.equal(changedBlockedSource(blocked,{...next,assessmentSources:{target:"a",second:"c"}}),false);
  assert.equal(changedBlockedSource(blocked,{...next,assessmentSources:{target:"changed",second:"b"}}),true);
});

test("Une seule reprise du bilan de Vigie sur un déploiement différent et vérifié", async () => {
  const base = healthUpdates().runs[0];
  const {projectId, remoteId} = vigieInstalledTarget;
  const identity = (id:string) => JSON.stringify(["target",projectId,"connection","repo","",[[id,"commit"]]]);
  const run:UpdateRun = {...base,projectId,stage:"failed",purpose:"assessment",
    targets:[{...base.targets[0],projectId,provider:"vercel",remoteId}], assessmentSources:{target:identity("old")},
    results:[{...base.results[0],stage:"failed",message:"La production Vercel a changé depuis le début du bilan."}]};
  let reads = 0;
  const refresh = async () => ++reads === 1 ? identity("old") : identity("new");
  assert.equal(await replacementInventory(run,refresh,async()=>{}),identity("new"));
  assert.equal(reads,2);
  for (const patch of [{purpose:undefined},{projectId:"other"},{requestId:"manual"},{requestId:"replacement-previous"},
      {results:base.results},{targets:[...run.targets,...run.targets]},{assessmentSources:{target:"broken"}}])
    assert.equal(await replacementInventory({...run,...patch},refresh),undefined);
  assert.equal(reads,2);
  assert.equal(await replacementInventory(run,async()=>identity("old"),async()=>{}),undefined);
});

test("Les motifs techniques des bilans sont expliqués sans renvoyer les sorties brutes",async () => {
  const {add,read} = await journal();
  await add(2,"updates.assessment_failed","process_limit private_log");
  await add(3,"updates.assessment_failed","ERR_PNPM_UNSUPPORTED_ENGINE private_log");
  await add(4,"updates.assessment_failed","GitHub Actions private_log");
  const page = await read();
  assert.deepEqual(page.items.map(i=>i.incident?.origin),["Exécuteur de bilan","Environnement Node","Agent WordPress"]);
  assert.doesNotMatch(JSON.stringify(page),/private_log/);
});
