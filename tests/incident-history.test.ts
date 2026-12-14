import "./auth-fixture";
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { activityPage, clearActivityFocus } from "../src/lib/activity";
import { createProject, save } from "../src/lib/db";
import { createProjectSchema } from "../src/lib/validation";
import { updateStorage } from "../src/lib/updates/storage";
import { deferRepeatedAssessment } from "../src/lib/updates/assessment-retry";
import { healthUpdates } from "./project-health-fixture";
import type { UpdateRun } from "../src/lib/updates/types";
import { resolveTailscaleCandidates } from "../src/lib/updates/image-registry";
import { verifyDuringDeployment } from "../src/lib/updates/installed-retry";
import { WordPressOperationError } from "../src/lib/updates/wordpress-agent";
import { recordWatchFailure } from "../src/lib/watch-incident";
import { ApiError } from "../src/lib/http";

const at = (minute: number) => new Date(Date.UTC(2026,1,1,0,minute)).toISOString();
async function fixture() {
  const project = await createProject("live",createProjectSchema.parse({name:"Incident " + randomUUID()}));
  const read = (filters = {}) => activityPage({projectId:project.id, view:"incidents", ...filters},"live");
  const add = (minute:number,action:string,detail:string,targetId?:string) => save("activity","live",{
    id:randomUUID(), projectId:project.id, projectName:project.name, action, detail, createdAt:at(minute), targetId,
  },project.id);
  return {project,read,add};
}

test("Un acquittement ne clôt rien, la reprise reste liée au domaine, au projet et à la dernière occurrence", async () => {
  const { project, read, add } = await fixture();
  const fail = "Collecte impossible sur a.test : HTTP 503";
  await add(1,"hosting.inventory_failed",fail);
  await add(2,"hosting.inventory_recovered","Inventaire WordPress rétabli sur a.test.");
  await add(3,"hosting.inventory_failed",fail);
  await add(4,"hosting.inventory_recovered","Inventaire WordPress rétabli sur b.test.");
  await (await fixture()).add(5,"hosting.inventory_recovered","Inventaire WordPress rétabli sur a.test.");
  await clearActivityFocus({projectId:project.id, seenAt:at(6)},"live");
  const opened = await read();
  assert.equal(opened.total,1);
  assert.equal(opened.items[0].incident?.firstAt, at(1));
  assert.equal(opened.items[0].incident?.count,2);
  assert.ok(opened.items[0].focusClearedAt);
  assert.equal(opened.counts?.delayed,1);
  await add(7,"hosting.inventory_recovered","Inventaire WordPress rétabli sur a.test.");
  const recovered = await read({query:"503"});
  assert.equal(recovered.items[0].incident?.recoveredAt,at(7));
  assert.equal(recovered.counts?.recovered,1);
  assert.equal(recovered.counts?.delayed,0);
  assert.equal((await read({incidentState:"delayed"})).total,0);
  assert.equal((await read({incidentState:"open"})).total,0);
  assert.equal((await read({incidentState:"recovered"})).total,1);
  await assert.rejects(read({incidentState:"bogus"}));
  assert.equal((await read({since:"2026-02-02"})).total,0);
});

test("Un succès Vercel d’un autre service ou une simple simulation ne clôturent pas un blocage de source", async () => {
  const { read, add } = await fixture();
  await add(1,"updates.source.failed","Corriger le build.","a");
  await add(2,"updates.vercel.ready","Publié.","b");
  await add(3,"updates.vercel.built","Testé.","a");
  assert.equal((await read()).counts?.open,1);
  await add(4,"updates.vercel.ready","Publié.","a");
  assert.equal((await read()).counts?.recovered,1);
});

test("Les bilans sans cible, partiels et bloqués sont séparés et les sorties sensibles sont masquées", async () => {
  const { project, read, add } = await fixture();
  const db = await updateStorage();
  const message = "Tailscale · versions GitHub · HTTP 403. secret-interdit";
  const run = async (minute:number,stage:string,results:unknown[]) => {
    const id=randomUUID();
    await db.prepare("INSERT INTO update_runs(id,project_id,stage,data) VALUES(?,?,?,?)").run(id,project.id,stage,JSON.stringify({
      id,projectId:project.id,stage,purpose:"assessment",message,createdAt:at(minute),updatedAt:at(minute+2),
      targets:results.length ? [{id:"a"},{id:"b"}] : [],results,
    }));
  };
  const ok={targetId:"a",stage:"completed",warnings:[]}, second={...ok,targetId:"b"};
  await run(1,"failed",[ok,{...second,stage:"failed"}]);
  await add(2,"updates.assessment_failed",message);
  await run(4,"completed",[]);
  await run(7,"completed",[ok]);
  await run(10,"completed",[ok,{...second,review:{blocker:"installation suspendue"}}]);
  const first = await read();
  assert.deepEqual(first.assessments,{complete:0,limited:1,blocked:1,empty:1,failed:1});
  assert.equal(first.counts?.open,1);
  assert.doesNotMatch(JSON.stringify(first),/secret-interdit/);
  assert.match(first.items[0].detail,/GitHub/);
  await run(13,"completed",[ok,{...second,catalogSelection:{simulated:true}}]);
  assert.equal((await read()).counts?.open,1);
  await run(16,"completed",[ok,second]);
  const replay = await read();
  assert.equal(replay.items[0].incident?.recoveredAt,at(18));
  assert.equal(replay.assessments?.complete,1);
  assert.equal((await read({since:"2026-02-02"})).assessments?.complete,0);
});

test("Deux échecs identiques reportent uniquement le même bilan automatique, au plus 48 h", () => {
  const source = healthUpdates().runs[0];
  const prior: UpdateRun = { ...source, purpose:"assessment", stage:"failed", assessmentEngine:"v1",
    results:[{...source.results[0],stage:"failed",message:"ERR_PNPM_UNSUPPORTED_ENGINE"}], assessmentSources:{target:"deployment"},updatedAt:at(0)};
  const next = {...prior,stage:"queued" as const,results:[],createdAt:at(1440)};
  const history = [prior,prior];
  assert.ok(deferRepeatedAssessment(next,history));
  for (const change of [{assessmentEngine:"v2"},{assessmentSources:{target:"new"}},{createdAt:at(2880)},{requestId:"manual"},
    {reviewOnlyIds:["a"]},{targets:[...next.targets,...next.targets]},{purpose:undefined}])
    assert.equal(deferRepeatedAssessment({...next,...change},history),false);
  const network = {...prior,results:[{...prior.results[0],message:"HTTP 503"}]};
  assert.equal(deferRepeatedAssessment(next,[network,network]),false);
});

test("Un 503 répété reste borné à une heure sauf instruction explicite du serveur", () => {
  let prev;
  for(const minutes of [5,15,30,60,60]){
    prev=recordWatchFailure(prev,"HTTP 503",0);
    assert.equal(Date.parse(prev.incident.retryAt),minutes*60_000);
  }
  assert.equal(Date.parse(recordWatchFailure(prev,"HTTP 503",0,7200_000).incident.retryAt),7200_000);
  assert.match(new WordPressOperationError("command_failed","inspect",17).message,/command_failed · inspection après 17 s/);
});

test("Une seule reprise de la preuve Vercel, aucune après une erreur de signature", async () => {
  let calls=0;
  await verifyDuringDeployment(async()=>{if(!calls++) throw new ApiError("transition",409)},async()=>{});
  assert.equal(calls,2);
  for (const status of [401,403,409,503]) {
    calls=0;
    await assert.rejects(verifyDuringDeployment(async()=>{calls++;throw new ApiError("refus",status)},async()=>{}));
    assert.equal(calls,status<409?1:2);
  }
});

test("Les trois HTTP 403 Tailscale sont différenciés, sans fuite de jeton ni répétition",async()=>{
  const token=process.env.VIGIE_RELEASES_READ_TOKEN;
  process.env.VIGIE_RELEASES_READ_TOKEN="test-jeton";
  try {
    for(const [index,stage] of ["versions GitHub","authentification Docker","manifeste Docker"].entries()){
      let calls=0;
      const transport:typeof fetch=async (_url,init)=>{
        const headers=new Headers(init?.headers);
        assert.equal(headers.get("authorization"),["Bearer test-jeton",null,"Bearer privé"][calls]);
        if(calls++===index) return new Response("secret",{status:403});
        return calls===1 ? Response.json([{tag_name:"v1.106.5",draft:false,prerelease:false}]) : Response.json({token:"privé"});
      };
      await assert.rejects(Array.fromAsync(resolveTailscaleCandidates("1.106.4",transport)),(e:Error)=>{
        assert.match(e.message,new RegExp(stage+" · HTTP 403"));assert.doesNotMatch(e.message,/secret|test-jeton|privé/);return true;
      });
      assert.equal(calls,index+1);
    }
  } finally { if(token===undefined) delete process.env.VIGIE_RELEASES_READ_TOKEN; else process.env.VIGIE_RELEASES_READ_TOKEN=token; }
});
