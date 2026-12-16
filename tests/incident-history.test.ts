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
import { parseTailscaleProbe, tailscaleProbePending } from "../src/lib/updates/tailscale-probe";
import { resolveTailscaleCandidates } from "../src/lib/updates/image-registry";
import { verifyDuringDeployment } from "../src/lib/updates/installed-retry";
import { WordPressOperationError } from "../src/lib/updates/wordpress-agent";
import { recordWatchFailure } from "../src/lib/watch-incident";
import { waitForSelfInventory } from "../src/lib/updates/self-assessment";
import { vigieInstalledTarget } from "../src/lib/vercel-installed-packages";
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
  await add(3,"updates.vercel.ready","Verrou identique à la production. Aucune publication nécessaire.","a");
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

test("Une lecture npm rétablie exige le même paquet, la même source et conserve le blocage de l’installation", async () => {
  const { project, read, add } = await fixture();
  const db = await updateStorage();
  const message = "Catalogue npm de @eslint/js temporairement indisponible (HTTP 502).";
  async function record(minute: number, source: string, name?: string, targetId = "web") {
    const id = randomUUID(), stage = name ? "completed" : "failed";
    const result = {targetId, stage, message: name ? "Simulation npm" : message,
      review: {blocker: "Installation du verrou impossible."},
      catalogSelection: name ? {changes: [name + " · 9.0.0 → 10.0.1"], simulated: true} : undefined};
    await db.prepare("INSERT INTO update_runs(id,project_id,stage,data) VALUES(?,?,?,?)").run(id,project.id,stage,JSON.stringify({
      id,projectId:project.id,stage,purpose:"assessment",message,createdAt:at(minute),updatedAt:at(minute+2),
      assessmentSources: {[targetId]: source},targets:[{id:targetId}],results:[result],
    }));
    if (!name) await add(minute+1,"updates.assessment_failed",message);
  }
  await record(1, "private-source");
  await record(4, "private-source", "@eslint/jsx");
  await record(7, "different", "@eslint/js");
  await record(10, "private-source", "@eslint/js", "other");
  assert.equal((await read()).counts?.open, 1);
  await record(13, "private-source", "@eslint/js");
  const page = await read();
  assert.equal(page.items[0].incident?.recoveredRead, "npm");
  assert.equal(page.items[0].incident?.recoveredAt, at(15));
  assert.ok(page.items[0].incident?.followUp);
  assert.doesNotMatch(JSON.stringify(page), /private-source|10\.0\.1/);
});

test("Une lecture rétablie ne vaut que pour la cible en échec et ne prouve aucune installation", async () => {
  const { project, read, add } = await fixture();
  const db = await updateStorage();
  async function record(minute:number, stage:string, results:Record<string,unknown>[], message:string, install=false) {
    const id = randomUUID();
    await db.prepare("INSERT INTO update_runs(id,project_id,stage,data) VALUES(?,?,?,?)").run(id,project.id,stage,JSON.stringify({
      id,projectId:project.id,stage,purpose:install ? undefined : "assessment",message,createdAt:at(minute),updatedAt:at(minute+2),
      targets:results.map(r => ({id:r.targetId})),results,
    }));
    if(stage==="failed") await add(minute+1,install?"updates.failed":"updates.assessment_failed",message);
  }
  const stale="La récolte ne décrit plus la production Vercel active.";
  const refused="Le registre officiel refuse la lecture de l’image (403).";
  const failed={targetId:"web",stage:"failed",message:stale};
  const web={targetId:"web",stage:"completed",message:"Vercel · Simulation Node 24",preflightOnly:true,catalogSelection:{simulated:true}};
  const image={targetId:"vpn",stage:"completed",previousDeploymentId:"private-id",preflightOnly:true,
    message:"Retour à l’image précédente confirmé. Aucune autre image admissible. Vérifier la cause du retour avant de réessayer cette version sur Railway."};
  await record(1,"failed",[failed],stale);
  await record(4,"failed",[web,{...failed,targetId:"vpn",message:refused}],refused);
  await record(7,"completed",[web,{...image,targetId:"other"}],"");
  await record(10,"failed",[{...failed,targetId:"wp",message:"command_failed"}],"command_failed",true);
  const wp={targetId:"wp",stage:"completed",backup:"private-backup",message:"Aucune mise à jour compatible des extensions et thèmes."};
  await record(13,"completed",[wp],"",true);
  assert.equal((await read()).counts?.open,3);
  await record(16,"completed",[{...web,previousDeploymentId:"private-id"}],"");
  await record(19,"completed",[image],"");
  const controls=await read();
  assert.equal(controls.counts?.open,1);
  assert.deepEqual(controls.items.filter(i=>i.incident?.recoveredRead).map(i=>[i.incident?.recoveredRead,i.incident?.recoveredAt]),
    [["tailscale",at(21)],["vercel",at(18)]]);
  assert.doesNotMatch(JSON.stringify(controls),/private-/);
  await record(22,"completed",[{...wp,message:"Versions WordPress publiées et vérifiées."}],"",true);
  assert.equal((await read()).counts?.recovered,3);

  // The provider can detect a second deployment after the inventory was frozen.
  const changed="La production Vercel a changé. Actualisez le relevé.";
  await record(25,"failed",[{...failed,message:changed}],changed);
  const observed={...web,previousDeploymentId:"private-deployment"};
  await record(28,"completed",[{...observed,targetId:"other"}],"");
  assert.equal((await read()).counts?.open,1);
  await record(31,"completed",[observed],"");
  const latest=(await read()).items.find(i=>i.createdAt===at(26));
  assert.equal(latest?.incident?.recoveredRead,"vercel");
  assert.equal(latest?.incident?.recoveredAt,at(33));
});

test("Deux échecs identiques reportent uniquement le même bilan automatique, au plus 48 h", () => {
  const source = healthUpdates().runs[0];
  const prior: UpdateRun = { ...source, purpose:"assessment", stage:"failed", assessmentEngine:"v1",
    results:[{...source.results[0],stage:"failed",message:"ERR_PNPM_UNSUPPORTED_ENGINE"}], assessmentSources:{target:"deployment"},updatedAt:at(0)};
  const next = {...prior,stage:"queued" as const,results:[],createdAt:at(1440)};
  const history = [prior,{...prior,id:randomUUID()}];
  assert.equal(deferRepeatedAssessment(next,[prior,prior]),false);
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

test("Vigie attend son propre inventaire avant le bilan, sans ralentir les autres projets", async () => {
  const sha="a".repeat(40);
  const self=vigieInstalledTarget.projectId;
  let polls=0, waited=0;
  const ready=async (commit:string)=>{ assert.equal(commit,sha); return ++polls===3; };
  const sleep=async (ms:number)=>{ waited+=ms; };
  await waitForSelfInventory(randomUUID(),sha,ready,sleep);
  await waitForSelfInventory(self,undefined,ready,sleep);
  assert.equal(polls,0);
  await waitForSelfInventory(self,sha,ready,sleep);
  assert.equal(polls,3);
  assert.equal(waited,30_000);
  waited=0;
  await waitForSelfInventory(self,sha,async()=>false,sleep);
  assert.equal(waited,90_000);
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

test("La sonde distingue le client hors ligne, sa version, son identité et ses pairs sans exposer la réponse", () => {
  const target=healthUpdates().runs[0].targets[0];
  const nonce=randomUUID(), header=[`VIGIE:${nonce}`,"deploy",target.remoteId,target.environmentId,"x86_64"].join("\n")+"\n";
  const self={Online:true,ID:"secret-test",TailscaleIPs:["100.64.1.1"]};
  const payload={BackendState:"Running",Version:"1.106.4",Self:self};
  const probe=(change:object)=>parseTailscaleProbe(header+JSON.stringify({...payload,...change}),nonce,target,"deploy");
  for (const [change,expect,pending] of [
    [{BackendState:"Starting"},/service non démarré/,true],
    [{Self:{...self,Online:false}},/hors ligne/,true],
    [{Version:"secret-test"},/version du client/,false],
    [{Self:{...self,ID:""}},/identité ou adresses/,false],
    [{Peer:{"secret-test":{Online:true}}},/état des pairs/,false],
  ] as const) {
    assert.throws(()=>probe(change),(error:Error)=>{
      assert.match(error.message,expect);
      assert.doesNotMatch(error.message,/secret-test/);
      assert.equal(tailscaleProbePending(error),pending);
      return true;
    });
  }
});

test("Le bilan mixte de NES App distingue la sonde et les dépendances sans divulguer les journaux",async()=>{
  const {read,add}=await fixture();
  await add(1,"updates.assessment_failed","Le client Tailscale n’est pas connecté ou sa version n’est pas attestée. Backend : secret-test. Aucun parent stable compatible avec toutes ces alertes trouvé.");
  const page=await read();
  assert.match(page.items[0].detail,/Tailscale.*Dépendances/);
  assert.equal(page.items[0].incident?.origin,"Sonde Railway");
  assert.doesNotMatch(JSON.stringify(page),/secret-test/);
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
