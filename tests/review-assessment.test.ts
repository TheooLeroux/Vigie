import "./auth-fixture";
import test from "node:test";
import assert from "node:assert/strict";
import { healthAt, healthFixture, healthUpdates } from "./project-health-fixture";
import { controlSource, type AutomaticControl } from "../src/lib/automatic-control-state";
import { assessmentResultIsSafe, currentAssessmentEvidence, currentAssessmentResults } from "../src/lib/updates/assessment";
import { reviewBlockedService, reviewKind } from "../src/lib/updates/review-assessment";
import { deploymentNodePin } from "../src/lib/updates/preview-targets";
import { allowsAutomaticMaintenance } from "../src/lib/updates/capabilities";
import type { VercelProjectView } from "../src/lib/vercel-types";

function fixture() {
  const detail = healthFixture(), run = healthUpdates().runs[0], target = run.targets[0];
  target.unavailable = "Constructeur à qualifier";
  const result = { ...run.results[0], stage: "checking" as const, checks: [], warnings: [] };
  const identity = controlSource(target, detail)!.identity;
  const control: AutomaticControl = { targetId: target.id, identity, checkedAt: healthAt, attemptedAt: healthAt,
    checks: [], warnings: [], updates: ["lib 1 → 2"], securityCoverage: { scope: "dependencies", packages: 1,
      directVersions: { lib: "1.0.0" }, limitations: [] } };
  run.purpose = "assessment"; run.reviewOnlyIds = [target.id]; run.assessmentSources = { [target.id]: identity };
  return { detail, run, target, control, result };
}

test("Un examen sans installation ne qualifie jamais la publication et refuse le mauvais déploiement", async () => {
  const { detail, run, target, control, result } = fixture();
  assert.equal(reviewKind(target, detail, control), "catalog");
  await reviewBlockedService(run, target, result, detail, control);
  assert.equal(result.preflightOnly, true);
  assert.deepEqual(result.review?.offers, control.updates);
  assert.equal(assessmentResultIsSafe(result), false);
  assert.equal(allowsAutomaticMaintenance(target), false);
  const state = { ...healthUpdates(), runs: [], targets: [target], automaticControls: [control], assessment: { ...run, results: [result] } };
  assert.equal(currentAssessmentEvidence(detail, state).length, 1);
  assert.equal(currentAssessmentResults(detail, state).length, 0);
  assert.equal(currentAssessmentEvidence(detail, { ...state, targets: [{ ...target, unavailable: null }] }).length, 0);
  for (const invalid of [{ purpose: undefined }, { reviewOnlyIds: [] }, { assessmentSources: {} }])
    await assert.rejects(reviewBlockedService({ ...run, ...invalid }, target, result, detail, control), /périmètre/);
  for (const invalid of [{ error: "err" }, { identity: "old" }, { targetId: "other" }, { checkedAt: "2000-01-01" }])
    assert.equal(reviewKind(target, detail, { ...control, ...invalid }), undefined);
  detail.railway![0].services[0].activeDeployments[0].id = "changed";
  await assert.rejects(reviewBlockedService(run, target, result, detail, control), /périmètre/);
});

test("PostgreSQL : comparer la même majeure à l’image active confirmée sans modifier la base", async () => {
  const { detail, run, target, control, result } = fixture();
  const service = detail.railway![0].services[0];
  const image = "ghcr.io/railwayapp-templates/postgres-ssl:17";
  Object.assign(service, { image, repository: null });
  Object.assign(target, { image, repository: null, mode: "image" });
  control.identity = run.assessmentSources![target.id] = controlSource(target, detail)!.identity;
  control.securityCoverage = { scope: "image", packages: 1, limitations: [],
    inventory: [{ name: "postgresql-17", version: "17.10", origin: "image" }] };
  const active = async () => ({ version: "17.10", build: "17.10-1" });
  await reviewBlockedService(run, target, result, detail, control, { active,
    postgres: async major => { assert.equal(major, "17"); return { version: "17.11", build: "17.11-1" }; } });
  assert.deepEqual(result.review?.offers, ["PostgreSQL 17.10 → 17.11"]);
  assert.equal(result.assessment, undefined);
  await assert.rejects(reviewBlockedService(run, target, result, detail, control, { active,
    postgres: async () => ({ version: "18.1", build: "18.1-1" }) }), /différente/);
});

test("Un examen de sources sans paquet ne devient pas une validation des mises à jour", async () => {
  const { detail, run, target, control, result } = fixture();
  control.securityCoverage = { scope: "sources", packages: 0, filesRead: ["app.js"], limitations: [] };
  await reviewBlockedService(run, target, result, detail, control);
  assert.equal(result.review?.kind, "sources");
  assert.equal(result.assessment, undefined);
  assert.match(result.message, /Aucune dépendance/);
});

test("La conservation de branche exige l’identité complète du build, la preuve du verrou et un Node pris en charge", () => {
  const { target, control } = fixture();
  Object.assign(target, { provider: "vercel", root: "" });
  const commit = "a".repeat(40), digest = "b".repeat(64);
  const remote = { id: target.remoteId, projectId: target.projectId, connectionId: target.connectionId, configured: true,
    nodeBranch: "24.x", production: { id: "dpl_prod", commit, state: "READY", repository: target.repository, nodeBranch: "26.x",
      nodeRelease: { supported: true }, dependencyBuild: { requestId: "r", baselineId: "dpl_old" } } } as VercelProjectView;
  control.identity = JSON.stringify([target.id, target.projectId, target.connectionId, target.repository, "", [["dpl_prod", commit, "r", null]]]);
  control.securityCoverage = { scope: "dependencies", source: "vercel", deploymentId: "dpl_prod", packages: 1, limitations: [],
    inventory: [{ name: "lib", version: "1.0.0", origin: "build" }], vercelBuild: { manager: "npm", instances: 1, node: "26.1.0", lockDigest: digest } };
  assert.equal(deploymentNodePin(target, remote, control)?.active, "26.x");
  for (const invalid of [{ identity: "stale" }, { error: "err" }, { checkedAt: "2000-01-01" }])
    assert.equal(deploymentNodePin(target, remote, { ...control, ...invalid }), undefined);
  for (const invalid of [{ id: "other" }, { commit: "other" }, { nodeBranch: "22.x" }, { nodeRelease: null }])
    assert.equal(deploymentNodePin(target, { ...remote, production: { ...remote.production!, ...invalid } }, control), undefined);
  control.securityCoverage.vercelBuild!.lockDigest = undefined;
  assert.equal(deploymentNodePin(target, remote, control), undefined);
});
