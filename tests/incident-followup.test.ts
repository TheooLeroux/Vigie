import "./auth-fixture";
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { activityPage } from "../src/lib/activity";
import { createProject, save } from "../src/lib/db";
import { createProjectSchema } from "../src/lib/validation";
import { writeAutomaticControl } from "../src/lib/automatic-control-storage";
import { incidentReport, type Evidence, type IncidentRow } from "../src/lib/incident-history";
import { assessmentInputsChanged, catalogRevision, changedBlockedSource, deferRepeatedAssessment } from "../src/lib/updates/assessment-retry";
import { updateStorage } from "../src/lib/updates/storage";
import { healthUpdates } from "./project-health-fixture";

const now = Date.now();
const at = (offset: number) => new Date(now + offset * 60000).toISOString();
const day = 1440;
const result = (id: string, patch: Partial<Evidence["results"][number]> = {}) => ({
  id,stage:"completed",assessed:true,preliminary:false,limited:false,blocked:false,published:false,...patch,
});
const initial: Evidence = { projectId:"p",stage:"failed",message:"Échec",createdAt:at(-100),updatedAt:at(-98),
  targets:["web","api","other"],results:[result("web",{stage:"failed"}),result("api",{stage:"failed"}),result("other")] };
const incident: IncidentRow = { data: JSON.stringify({projectId:"p",action:"updates.failed",detail:"Échec",createdAt:at(-99)}),detail:"Échec",recovery:null };
function report(minute:number, ...results:Evidence["results"]):Evidence {
  return {projectId:"p",purpose:"assessment",stage:"completed",targets:results.map(r=>r.id),results,createdAt:at(minute),updatedAt:at(minute+1)};
}

test("Le dernier bilan de chaque service détermine le suivi, jamais la reprise d’une installation",()=>{
  const read = (...history:Evidence[]) => incidentReport([incident],[initial,...history],now).groups[0].incident!;
  const web = report(-40,result("web"));
  const api = report(-30,result("api",{limited:true}));
  const unrelated = report(-20,result("other",{blocked:true}));
  const otherProject = {...api,projectId:"q"};
  assert.equal(read(unrelated).followUp?.status,"unknown");
  assert.equal(read(web,otherProject).followUp?.status,"partial");
  const checked = read(web,api,unrelated);
  assert.equal(checked.followUp?.status,"checked");
  assert.match(checked.followUp!.note!,/réserves/);
  assert.equal(checked.state,"open");
  assert.equal(read(web,report(-20,result("api",{restricted:true}))).followUp?.status,"partial");
  assert.equal(read(web,report(-20,result("api",{preliminary:true}))).followUp?.status,"partial");
  const blocked = report(-15,result("api",{reason:"NIXPACKS private-output",blocked:true}));
  assert.equal(read(web,api,blocked).followUp?.status,"blocked");
  assert.equal(read(web,api,blocked,report(-5,result("api"))).followUp?.status,"checked");
  assert.equal(read(web,api,{...api,createdAt:at(-8),updatedAt:at(-6),results:[]}).followUp?.status,"partial");
  assert.equal(read(web,api,report(-8,result("api"),result("api"))).followUp?.status,"partial");
  assert.equal(read(web,api,{...report(-7,result("api")),purpose:undefined}).followUp?.status,"partial");
  assert.doesNotMatch(JSON.stringify(read(web,api,blocked)),/private-output/);
});

test("Une preuve expirée ou contredite par un autre déploiement ne qualifie pas le blocage actuel",()=>{
  const row = {...incident,data:JSON.stringify({projectId:"p",action:"updates.source.failed",detail:"Échec",targetId:"web",createdAt:at(-3*day)})};
  const run = {...report(-12,result("web",{blocked:true})),sources:{web:"before"}};
  const controls = new Map([["web",{identity:"after",attemptedAt:at(-4)}]]);
  assert.equal(incidentReport([row],[run],now,[],controls).groups[0].incident?.followUp?.status,"unknown");
  assert.equal(incidentReport([row],[report(-day-1,result("web"))],now).groups[0].incident?.followUp?.status,"unknown");
  assert.equal(incidentReport([row],[run],now).groups[0].incident?.followUp?.status,"blocked");
});

test("La récidive exige une reprise intermédiaire et la comparaison exige un historique suffisant",()=>{
  const row = (minute:number,recovered?:number) => ({data:JSON.stringify({projectId:"p",action:"hosting.failed",createdAt:at(minute),detail:"panne"}),
    detail:"panne",recovery:recovered === undefined ? null : at(recovered)});
  const rows = [row(-2),row(-4),row(-50,-45),row(-51,-45),row(-8*day),row(-16*day)];
  const retry = {...report(-4,result("web")),replacement:true};
  const blocked = {...report(-6,result("api",{blocked:true})),replacement:true};
  const page = incidentReport(rows,[blocked,retry],now,[]);
  assert.equal(page.groups[0].incident?.relapses,1);
  assert.deepEqual(page.periods?.map(p=>[p.failures,p.priorFailures,p.successfulRetries,p.retries]),[[4,1,1,2],[6,null,1,2]]);
  assert.equal(incidentReport([incident],[],now,[]).periods?.[0].priorFailures,null);
});

test("Les contrôles récents modifient le bilan bloqué seulement sur une révision pertinente",()=>{
  const base = healthUpdates().runs[0];
  const control = {targetId:"target",identity:"ref",checkedAt:at(-10),attemptedAt:at(-10),warnings:[],
    updates:["one","two"],checks:base.results[0].checks!};
  const revision = catalogRevision(control,"ref",now)!;
  assert.ok(revision);
  assert.equal(catalogRevision({...control,updates:["two","one","two"],checkedAt:at(-1)},"ref",now),revision);
  assert.equal(catalogRevision({...control,checkedAt:at(-80)},"ref",now),undefined);
  assert.equal(catalogRevision(control,"other",now),undefined);
  const updated = catalogRevision({...control,updates:["three"]},"ref",now)!;
  assert.notEqual(updated,revision);
  const last = {...base,purpose:"assessment" as const,assessmentEngine:"engine",assessmentSources:{target:"ref"},
    assessmentCatalogs:{target:revision},results:[{...base.results[0],review:{kind:"catalog" as const,blocker:"test",offers:[]}}]};
  assert.equal(changedBlockedSource(last,last),false);
  for (const patch of [{assessmentEngine:"new"},{assessmentCatalogs:{target:updated}},{targets:[{...last.targets[0],builder:"new"}]}]) {
    assert.ok(changedBlockedSource(last,{...last,...patch}));
    assert.ok(assessmentInputsChanged(last,{...last,...patch}));
  }
  const failure = {...last,stage:"failed" as const,updatedAt:at(-60),
    results:[{...base.results[0],stage:"failed" as const,message:"Le script build:vercel doit être qualifié séparément."}]};
  const next = {...failure,createdAt:at(0),stage:"queued" as const,results:[]};
  const history = [failure,{...failure,id:"prior"}];
  assert.ok(deferRepeatedAssessment(next,history));
  assert.equal(deferRepeatedAssessment({...next,assessmentCatalogs:{target:updated}},history),false);
  assert.equal(deferRepeatedAssessment({...next,assessmentCatalogs:undefined},history),false);
});

test("Filtres de suivi, périmètre, absence de signal et contrôles périmés en base",async()=>{
  const project = await createProject("live",createProjectSchema.parse({name:"Projet "+randomUUID()}));
  const projectId = project.id;
  const db = await updateStorage();
  const read = (incidentState?:string) => activityPage({projectId,view:"incidents",incidentState},"live");
  const insert = async (stage:string,values:Record<string,unknown>) => {
    const id=randomUUID();
    await db.prepare("INSERT INTO update_runs(id,project_id,stage,data) VALUES(?,?,?,?)").run(id,projectId,stage,JSON.stringify({
      id,projectId,stage,purpose:"assessment",createdAt:at(-40),updatedAt:at(-30),targets:[{id:"a"}],results:[],...values}));
    return id;
  };
  await save("activity","live",{id:randomUUID(),projectId,projectName:project.name,createdAt:at(-90),
    action:"updates.source.failed",detail:"Problème de source",targetId:"a"},projectId);
  await insert("completed",{assessmentSources:{a:"private-identity"},
    results:[{targetId:"a",stage:"completed",review:{blocker:"NIXPACKS private-note"}}]});
  await insert("checking",{updatedAt:at(-1),lastProgressAt:at(-20)});
  await insert("queued",{updatedAt:at(-15)});
  await insert("queued",{createdAt:at(-123),updatedAt:at(-121)});
  const silent = await insert("updating",{updatedAt:at(-12),lastProgressAt:at(-18)});
  const page = await read();
  assert.equal(page.followUps?.blocked,1);
  assert.equal(page.counts?.open,1);
  assert.equal((await read("blocked")).total,1);
  assert.equal((await read("checked")).total,0);
  assert.equal((await read("relapsed")).total,0);
  assert.equal((await read("blocked")).watch,undefined);
  assert.deepEqual(page.watch?.map(x=>x.issue).sort(),["control","queued","silent","stalled"]);
  assert.doesNotMatch(JSON.stringify(page),/private-/);
  assert.equal((await db.prepare("SELECT stage FROM update_runs WHERE id=?").get(silent) as {stage:string}).stage,"updating");
  await writeAutomaticControl({targetId:"a",checkedAt:at(-1),attemptedAt:at(-2),identity:"private-other",checks:[],updates:[],warnings:[]});
  assert.equal((await read("unknown")).total,1);
  assert.equal((await read()).watch?.length,3);
});
