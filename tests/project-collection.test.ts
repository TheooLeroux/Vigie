import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { projectCollection } from "../src/lib/project-collection";
import { controlSource } from "../src/lib/automatic-control-state";
import { collectMissingMetadata } from "../src/lib/connectors/wordpress-files";
import { observeReproducedLock, verifyReproducedLock } from "../src/lib/updates/reproduced-lock";
import type { ProjectObservationDetail, SiteInventory } from "../src/lib/types";
import type { UpdateState, UpdateTarget } from "../src/lib/updates/types";

const sha = (raw: Buffer | string) => createHash("sha256").update(raw).digest("hex");
test("un verrou reproduit exige des octets identiques et le même déploiement", async () => {
  const scope = { projectId: "prj_1", deploymentId: "dpl_1", commit: "a".repeat(40) };
  const raw = Buffer.from(JSON.stringify({lockfileVersion:3, packages: {
    "": {}, "node_modules/a": {version:"1.0.0"}, "node_modules/a/node_modules/a": {version:"1.0.0"},
  }}));
  const digest = sha(raw);
  assert.throws(() => verifyReproducedLock(scope, digest, Buffer.concat([raw,Buffer.from(" ")])));
  const proof = verifyReproducedLock(scope, digest, raw);
  const load = async () => proof;
  assert.equal(proof.entries, 2);
  assert.equal(proof.versions.length, 1);
  assert.equal(await observeReproducedLock({...scope, deploymentId: "dpl_2"},digest,"",load), undefined);
  assert.equal(await observeReproducedLock({...scope, commit: "b".repeat(40)},digest,"",load), undefined);
  assert.equal(await observeReproducedLock(scope,sha("other"),"",load), undefined);
  const report = await observeReproducedLock(scope,digest,"",load,async () => []);
  assert.equal(report?.coverage, "partial");
  assert.equal(report?.securityCoverage.packages, 1);
  assert.equal(report?.checks[0].tool, "OSV");
  assert.ok(!("vercelBuild" in report!.securityCoverage));
});

test("l’empreinte WordPress reste limitée aux métadonnées ordinaires sans version", async () => {
  const files = ["custom.php","link.php","../outside.php","wp-config.php","huge.php","known.php"];
  const snapshot = { plugins: files.map(file => ({file,version:file==="known.php"?"1.0":""})), themes: [] } as unknown as SiteInventory;
  const calls: string[] = [];
  await collectMissingMetadata({
    list: async () => files.map(file => ({file, type:file==="link.php"?"link":"file", size:file==="huge.php"?2e6:15})),
    read: async (_dir,file) => { calls.push(file); return "Plugin Name: My custom plugin"; },
  }, "/site", snapshot);
  assert.deepEqual(calls, ["custom.php"]);
  assert.equal(snapshot.plugins[0].metadataSha256, sha("Plugin Name: My custom plugin"));
  assert.equal(snapshot.plugins[0].version, "");
});

test("chaque service actif doit avoir une preuve récente, y compris sans cible de maintenance", () => {
  const now = Date.now(), at = new Date(now).toISOString();
  const project = (id: string) => ({ id, name:id,connectionId:"c",observedAt:at,domains:[],production:{id:"dpl_"+id,state:"READY"} });
  const detail = {vercel:[project("a"),project("b")]} as unknown as ProjectObservationDetail;
  const target = {id:"vercel:c:a",name:"a",provider:"vercel",remoteId:"a",connectionId:"c",root:""} as UpdateTarget;
  const report = {targetId:target.id,identity:controlSource(target,detail,now)!.identity,checkedAt:at,
    securityCoverage:{scope:"sources",source:"vercel",deploymentId:"dpl_a",files:1,filesRead:["index.html"],packages:0,inventory:[],
      staticSite:{resourceWarnings:[],verifiedFiles:[{path:"index.html",sha256:sha("a")}]}}};
  const u = {targets:[target],automaticControls:[report]} as unknown as UpdateState;
  const counts = () => projectCollection(detail,u,now);
  assert.equal(counts().collected,1);
  assert.equal(counts().total,2);
  assert.equal(counts().complete,false);
  detail.routing = {held:["vercel:b"]} as ProjectObservationDetail["routing"];
  assert.equal(counts().complete,true);
  detail.unavailableProviders = ["railway"];
  assert.equal(counts().complete,false);
  detail.unavailableProviders = [];
  report.checkedAt = new Date(now - 86400000).toISOString();
  assert.equal(counts().collected,0);
  report.checkedAt = at;
  report.identity = "old";
  assert.equal(counts().collected,0);
  report.identity = controlSource(target,detail,now)!.identity;
  report.securityCoverage.staticSite.verifiedFiles = [];
  assert.equal(counts().complete,false);
});
