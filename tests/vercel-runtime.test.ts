import "./auth-fixture";
import test from "node:test";
import assert from "node:assert/strict";
import { answerRuntimeChallenge, neonDatabaseFingerprint, runtimeSignature, verifyRuntimeSignature } from "../src/lib/updates/vercel-runtime-protocol";
import { hkdfSync } from "node:crypto";
import { POST } from "../src/app/api/maintenance/runtime/route";
import type { UpdateTarget } from "../src/lib/updates/types";

const target: UpdateTarget = { id:"vercel:fixture",projectId:"fixture",name:"Vigie fixture",provider:"vercel",connectionId:"connection",remoteId:"prj_fixture",environmentId:null,repository:"owner/vigie",branch:"main",root:"",url:"https://vigie.example.test/",mode:"git",configured:true,unavailable:null };
const reference = {deploymentId:"dpl_fixture",commit:"a".repeat(40)};
const keys = ["DATABASE_URL","VIGIE_CONNECTOR_ENCRYPTION_KEY","VIGIE_RUNTIME_PROBE_KEY","VERCEL","VERCEL_ENV","VERCEL_PROJECT_ID","VERCEL_DEPLOYMENT_ID","VERCEL_GIT_COMMIT_SHA","VERCEL_GIT_REPO_OWNER","VERCEL_GIT_REPO_SLUG","VERCEL_GIT_COMMIT_REF","VERCEL_REGION"];
const original = new Map(keys.map(key=>[key,process.env[key]]));
test.beforeEach(()=>{
 delete process.env.VIGIE_RUNTIME_PROBE_KEY;
 Object.assign(process.env,{VIGIE_CONNECTOR_ENCRYPTION_KEY:"12".repeat(32),VERCEL:"1",VERCEL_ENV:"production",VERCEL_PROJECT_ID:target.remoteId,VERCEL_DEPLOYMENT_ID:reference.deploymentId,VERCEL_GIT_COMMIT_SHA:reference.commit,VERCEL_GIT_REPO_OWNER:"owner",VERCEL_GIT_REPO_SLUG:"vigie",VERCEL_GIT_COMMIT_REF:"main",VERCEL_REGION:"fra1"});
});
test.afterEach(()=>{for(const [key,value]of original)value===undefined?delete process.env[key]:process.env[key]=value;});
function request() {
 const raw=JSON.stringify({projectId:target.remoteId,deploymentId:reference.deploymentId,nonce:"b".repeat(64)}), timestamp=String(Math.floor(Date.now()/1000));
 return {raw,timestamp,signature:runtimeSignature(target.remoteId,"request",raw,timestamp)};
}
test("Sonde Vercel : mesure le processus Node et signe uniquement son identité de déploiement",()=>{
 const input=request(),packet=answerRuntimeChallenge(input.raw,input.timestamp,input.signature);
 assert.equal(packet.payload.node,process.versions.node);
 assert.equal(packet.payload.deploymentId,reference.deploymentId);
 assert.equal(packet.payload.commit,reference.commit);
 verifyRuntimeSignature(target.remoteId,"response",JSON.stringify(packet.payload),packet.timestamp,packet.signature);
 assert.deepEqual(Object.keys(packet.payload).sort(),["projectId","deploymentId","nonce","protocol","node","commit","repository","branch","environment","region","time"].sort());
 assert.equal(JSON.stringify(packet).includes(process.env.VIGIE_CONNECTOR_ENCRYPTION_KEY!),false);
});
test("Sonde Vercel : refuse signature forgée, message expiré et signature de réponse utilisée comme requête",()=>{
 const input=request();
 assert.throws(()=>answerRuntimeChallenge(input.raw,input.timestamp,"0".repeat(64)),/Signature/);
 assert.throws(()=>answerRuntimeChallenge(input.raw,String(Number(input.timestamp)-120),input.signature),/expirée/);
 assert.throws(()=>answerRuntimeChallenge(input.raw,input.timestamp,runtimeSignature(target.remoteId,"response",input.raw,input.timestamp)),/Signature/);
 process.env.VERCEL_DEPLOYMENT_ID="dpl_other";
 assert.throws(()=>answerRuntimeChallenge(input.raw,input.timestamp,input.signature),/déploiement servi/);
 process.env.VERCEL_ENV="preview";
 assert.throws(()=>answerRuntimeChallenge(input.raw,input.timestamp,input.signature),/production/);
});

test("Sonde Vercel : compare les accès Neon directs et poolés sans exposer les identifiants", () => {
  const { raw, timestamp } = request();
  process.env.DATABASE_URL = "postgresql://app:secret-probe@ep-test-pooler.eu.neon.tech/vigie";
  const challenge = JSON.stringify({ ...JSON.parse(raw), database: true });
  const packet = answerRuntimeChallenge(challenge, timestamp, runtimeSignature(target.remoteId, "request", challenge, timestamp));
  assert.equal(packet.payload.databaseFingerprint,
    neonDatabaseFingerprint(target.remoteId, "postgresql://worker:other@ep-test.eu.neon.tech:5432/vigie?sslmode=verify-full"));
  assert.notEqual(packet.payload.databaseFingerprint,
    neonDatabaseFingerprint(target.remoteId, "postgresql://worker:other@ep-test.eu.neon.tech/other"));
  assert.doesNotMatch(JSON.stringify(packet), /secret-probe|ep-test/);
  verifyRuntimeSignature(target.remoteId, "response", JSON.stringify(packet.payload), packet.timestamp, packet.signature);
});
test("Route Vercel : authentification exigée, taille bornée et réponse non mise en cache",async()=>{
 assert.equal((await POST(new Request(target.url!,{method:"POST",body:"{}"}))).status,401);
 assert.equal((await POST(new Request(target.url!,{method:"POST",body:"x".repeat(2049)}))).status,413);
 const input=request();
 const response=await POST(new Request(target.url!,{method:"POST",body:input.raw,headers:{"X-Vigie-Time":input.timestamp,"X-Vigie-Signature":input.signature}}));
 assert.equal(response.status,200);assert.match(response.headers.get("cache-control")!,/no-store/);
});
test("Vercel : une application externe peut utiliser seulement sa clé dérivée, sans clé de chiffrement Vigie",()=>{
 const input=request();
 process.env.VIGIE_RUNTIME_PROBE_KEY=Buffer.from(hkdfSync("sha256",Buffer.from(process.env.VIGIE_CONNECTOR_ENCRYPTION_KEY!,"hex"),Buffer.alloc(0),`vigie:vercel-runtime:v1:${target.remoteId}`,32)).toString("hex");
 delete process.env.VIGIE_CONNECTOR_ENCRYPTION_KEY;
 const packet=answerRuntimeChallenge(input.raw,input.timestamp,input.signature);
 verifyRuntimeSignature(target.remoteId,"response",JSON.stringify(packet.payload),packet.timestamp,packet.signature);
});
