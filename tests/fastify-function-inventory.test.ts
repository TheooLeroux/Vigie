import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";
import { fastifyBuildInventory } from "../src/lib/updates/fastify-function-inventory";
import { auditCabinesFunction } from "../src/lib/updates/function-audit";
import { securityCheck } from "../src/lib/updates/security";

const commit = "a".repeat(40);
const pkg = { name: "test-package", version: "2.0.1" };
const internal = { name: "@client/api", version: "0.0.0" };
const embedded = { name: "embedded", version: "1.2.0" };
const js = { files: 2, identical: 1, mapped: 1, unidentified: 0, bundled: [embedded], opaque: ["dist/vendor.js"] };
const evidence = { commit, route: "index", runtime: "nodejs24.x", files: 4, digest: "b".repeat(64), packages: [pkg,internal], privatePackages: ["@client/api@0.0.0"], js };
const raw = Buffer.from(JSON.stringify(evidence)), digest = createHash("sha256").update(raw).digest("hex");
const line = "VIGIE_FASTIFY_1 " + digest + " 1/1 " + gzipSync(raw).toString("base64");

test("Associer le reçu au commit et à la réponse de la fonction active", () => {
  assert.deepEqual(fastifyBuildInventory([line], commit, digest), evidence);
  for (const [lines,sha,receipt] of [[[line,line],commit,digest],[[line],"c".repeat(40),digest],[[line],commit,null],[[line.replace("1/1","2/2")],commit,digest]] as const)
    assert.equal(fastifyBuildInventory([...lines], sha, receipt), undefined);
});

test("Analyser les versions livrées et fusionnées et conserver le verrou en cas d'échec OSV", async () => {
  const fn = { route:"index", runtime:"nodejs24.x", functionId:"fn1", packages:[pkg,internal], privatePackages:evidence.privatePackages, javascript:js };
  const shared = securityCheck("OSV","before","Verrou partagé du dépôt · apps/api",[{id:"GHSA-test",aliases:[],package:pkg.name,version:"2.0.0",severity:"moderate",kind:"unconfirmed"}]);
  const site = {checks:[shared],warnings:[],updates:[],securityCoverage:{scope:"dependencies" as const, limitations:[]}};
  const result = await auditCabinesFunction(site,[fn],"dpl_1","apps/api",async packages=>{
    assert.deepEqual(packages.map(p=>p.name),[pkg.name,embedded.name]);return [{id:"OSV-test",aliases:[],package:pkg.name,version:pkg.version,severity:"low",scope:packages[0].origin,usage:"runtime"}];
  });
  assert.deepEqual(result.securityCoverage?.functionAudit,{versions:2,sharedOnly:1});
  assert.equal(result.checks.length,1);assert.equal(result.checks[0].scope,"Paquets des fonctions Vercel publiées");
  assert.equal(result.checks[0].findings[0].scope,"apps/api");
  assert.match(result.checks[0].findings[0].explanation!,/Fonction \/index/);
  assert.match(result.securityCoverage!.limitations[0],/sans carte/);
  const failed = await auditCabinesFunction(site,[fn],"dpl_1","apps/api",async()=>{throw Error("OSV");});
  assert.deepEqual(failed.checks,[shared]);assert.equal(failed.securityCoverage?.functionAudit,undefined);
});
