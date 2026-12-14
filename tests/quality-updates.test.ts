import test from "node:test";
import assert from "node:assert/strict";
import { healthFixture,healthUpdates } from "./project-health-fixture";
import { servicePublication } from "../src/lib/updates/publication-status";
import { buildStopDiagnostic } from "../src/lib/updates/dependency-build-error";
import { verifyRailwayBuilder } from "../src/lib/updates/providers";
import { confirmedBrowserInputs } from "../src/lib/updates/browser-test-proof";
import { workspaceBuildNode } from "../src/lib/updates/shared-lock-preflight";
import type { PreviewRun } from "../src/lib/updates/preview-targets";

test("Le dernier rejet du verrou explique le blocage sans recopier une sortie arbitraire", () => {
  const advisory = "Avis OSV supplémentaire sur @demo/once : GHSA-vpq2-c234-7xj6";
  assert.match(buildStopDiagnostic([advisory],"ERROR",true), /Publication suspendue.*@demo\/once/);
  assert.doesNotMatch(buildStopDiagnostic([advisory+" private"],"ERROR",true), /private|@demo/);
  assert.doesNotMatch(buildStopDiagnostic(["VIGIE_STEP tests", advisory],"ERROR",true), /@demo/);
  assert.match(buildStopDiagnostic(["Verrou pnpm autonome requis."],"ERROR",true), /pnpm-workspace/);
  assert.match(buildStopDiagnostic(["Le verrou de la production pnpm ne peut plus être reproduit."],"ERROR",true), /verrou pnpm du déploiement actif/);
});

test("Chaque ligne utilise l’observation du bon service, de la bonne connexion et du bon environnement", () => {
  const detail=healthFixture(), run=healthUpdates().runs[0], target=run.targets[0];
  const r=run.results[0], rail=detail.railway![0], active=rail.services[0].activeDeployments[0];
  rail.observedAt=new Date(Date.parse(run.updatedAt)+1000).toISOString();
  r.stage="attention"; r.deploymentId="candidate";r.previousDeploymentId="previous";
  r.stopPhase="after"; active.id=r.deploymentId;
  assert.equal(servicePublication(target,detail,[run])?.status,"Publié avec un contrôle en échec");
  r.imageUpdate={channel:"stable",previous:"1",candidate:"2",digest:"digest",remainingFindings:0,state:"ephemeral-socks",rollbackDeploymentId:"restore"};
  active.id="unrelated";
  assert.equal(servicePublication(target,detail,[run])?.status,"Publié avec un contrôle en échec");
  active.id="restore";
  assert.equal(servicePublication(target,detail,[run])?.status,"Version précédente restaurée");
  assert.equal(servicePublication({...target,environmentId:"unrelated"},detail,[run])?.activeId,undefined);
  rail.observedAt="2020-01-01T00:00:00Z";
  assert.equal(servicePublication(target,detail,[run])?.activeId,undefined);
});

test("Un ancien échec ambigu reste à vérifier et un relevé avant tentative ne prouve pas un retour", () => {
  const detail=healthFixture(),target=healthUpdates().runs[0].targets[0];
  const run:PreviewRun={environment:"production",requestId:"req",productionId:"dpl_base",deploymentId:"dpl_candidate",state:"failed",message:"Échec",commit:"abc",startedAt:"2026-01-01T00:00:00Z"};
  assert.equal(servicePublication(target,detail,[],run),undefined);
  const vercel = {...target, provider:"vercel" as const};
  assert.equal(servicePublication(vercel,detail,[],run)?.status,"Mise à jour arrêtée, publication à vérifier");
  run.stopPhase = "after";
  run.productionObservation = { id:"dpl_candidate", at:"2026-01-01T00:02:00Z" };
  const tracked = { id:target.remoteId, connectionId:target.connectionId, configured:true,
    production:{ id:"dpl_base", state:"READY", publication:"published" }, observedAt:"2026-01-01T00:01:00Z" };
  const observed = {...detail, vercel:[tracked as NonNullable<typeof detail.vercel>[number]]};
  assert.equal(servicePublication(vercel,observed,[],run)?.status,"Publié avec un contrôle en échec");
  tracked.observedAt = "2026-01-01T00:03:00Z";
  assert.equal(servicePublication(vercel,observed,[],run)?.status,"Version précédente restaurée");
});

test("Le diagnostic distingue étape, ressource hébergeur et preuve du verrou initial", () => {
  assert.match(buildStopDiagnostic(["Le verrou d’origine échoue au contrôle TypeScript. Reprise interrompue."],"ERROR",true),/Projet · Le contrôle TypeScript échoue aussi/);
  assert.match(buildStopDiagnostic(["npm error code ENOSPC","VIGIE_STEP installation"],"ERROR",true),/Hébergement · installation \(ENOSPC\)/);
  assert.match(buildStopDiagnostic(["npm error code ERESOLVE","VIGIE_BASELINE installation passed","VIGIE_STEP installation"],"ERROR",true),/verrou initial passe/);
  const safe=buildStopDiagnostic(["secret=private","VIGIE_STEP tests","npm error code ENOSPC"],"ERROR",true);
  assert.match(buildStopDiagnostic(["VIGIE_STEP tests","Ce candidat diffère de la version validée par les tests navigateur isolés."],"ERROR",true),/Étape tests/);
  assert.match(safe,/Étape tests/); assert.doesNotMatch(safe,/private|ENOSPC/);
});

test("Les constructeurs Railway divergents sont refusés avant le contrôle des dépendances", () => {
  assert.throws(()=>verifyRailwayBuilder("RAILPACK","NIXPACKS"),/RAILPACK.*NIXPACKS/);
  assert.throws(()=>verifyRailwayBuilder("RAILPACK","DOCKERFILE",false),/DOCKERFILE/);
  assert.doesNotThrow(()=>verifyRailwayBuilder("RAILPACK","DOCKERFILE",true));
});

test("La suite navigateur exige le même runtime et les mêmes fichiers avant son démarrage", async () => {
  const ref={node:"24.24.0",manifest:"a",lock:"b"};
  for (const mismatch of [{node:"24.22.3"},{manifest:"other"},{lock:"other"}])
    assert.equal(await confirmedBrowserInputs({...ref,...mismatch},ref),false);
  assert.equal(await confirmedBrowserInputs(ref,ref,async()=>assert.fail("relevé inutile")),true);
  assert.equal(await confirmedBrowserInputs(ref,{...ref,lock:"stale"},async()=>ref),true);
});

test("Un workspace Vercel refuse une ligne majeure sans preuve de la version exacte du build", () => {
  const identity = ["prj_abc", "dpl_def", "a".repeat(40)] as const;
  const command = `node -e 'if (process.versions.node !== "24.22.1") process.exit(1)' && npm ci`;
  assert.equal(workspaceBuildNode([], ...identity, "24.x", command), "24.22.1");
  assert.throws(() => workspaceBuildNode([], ...identity, "22.x", command), /Version exacte/);
  assert.throws(() => workspaceBuildNode([], ...identity, "24.x"), /Version exacte/);
});
