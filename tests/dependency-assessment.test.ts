import "./auth-fixture";
import test from "node:test";
import assert from "node:assert/strict";
import { assessHosted, assessRailwayRelease } from "../src/lib/updates/dependency-assessment";
import { assessmentResultIsSafe } from "../src/lib/updates/assessment";
import type { UpdateResult } from "../src/lib/updates/types";
import { healthFixture, healthUpdates } from "./project-health-fixture";
import { unavailableControlReason } from "../src/lib/automatic-control-state";
import { deploymentEvidence } from "../src/lib/connectors/railway-evidence";
import { prepareUpdateTargets } from "../src/lib/updates/targets";
import { vercelDeployment } from "../src/lib/connectors/vercel";
import { buildConfigurationConflict } from "../src/lib/updates/preview-targets";

const target = { ...healthUpdates().runs[0].targets[0], npmDeploymentId: "deployed" };
const commit = "b".repeat(40);
const result = (): UpdateResult => ({ targetId: target.id, name: "QA", stage: "checking", warnings: [], message: "" });

test("Vercel signale les commandes à qualifier et les écarts Node dès la collecte", () => {
  const deployment = { id: "dpl_test", readyState: "READY", createdAt: Date.now() };
  const production = vercelDeployment({ ...deployment, projectSettings: { buildCommand: "npm run build:vercel" } });
  assert.match(buildConfigurationConflict({ nodeBranch: null, production })!, /build:vercel/);
  const standard = vercelDeployment({ ...deployment, projectSettings: { nodeVersion: "24.x" } });
  assert.match(buildConfigurationConflict({ nodeBranch: "22.x", production: standard })!, /24.x.*22.x/);
  assert.equal(buildConfigurationConflict({ nodeBranch: "24.x", production: standard }), undefined);
});

test("Railway distingue la recette Nixpacks de la configuration Railpack et un cron en erreur", async () => {
  const detail = healthFixture(), service = detail.railway![0].services[0];
  service.builder = "RAILPACK";
  service.activeDeployments[0].evidence = deploymentEvidence({ repo: target.repository, branch: "main", commitHash: commit,
    serviceManifest: { build: { builder: "NIXPACKS", command: "secret" } } });
  const prepared = await prepareUpdateTargets(detail, new Set());
  assert.match(prepared.qualify(new Map())[0].unavailable!, /NIXPACKS/);
  assert.ok(!JSON.stringify(service.activeDeployments).includes("secret"));
  service.activeDeployments[0].status = "CRASHED";
  service.cronSchedule = "0 * * * *";
  assert.match(unavailableControlReason(target, detail), /tâche planifiée.*CRASHED/);
});

test("Railway analyse le reçu du déploiement sans option de publication et refuse un autre déploiement", async () => {
  const report = result();
  const readers = {
    release: async () => ({ ...target, repository: target.repository!, deploymentId: "deployed", commit,
      lockName: "package-lock.json", files: { manifest: "{}", lock: "{}" }, node: "24.22.2" }),
    pnpm: async () => assert.fail(),
    execute: async (_cmd: string, args: string[], options?: { env?: NodeJS.ProcessEnv }) => {
      assert.equal(options?.env?.VIGIE_UPDATES_ENABLED, "0");
      assert.ok(!args.includes("--deploy"));
      return JSON.stringify({ target: target.id, source: "reçu du déploiement actif", deployments: [["deployed", commit]],
        lockHash: "a".repeat(64), limited: false, remaining: [], lockChanges: [{}], status: "amélioration validée" });
    },
  };
  await assessRailwayRelease(target, report, readers);
  assert.ok(assessmentResultIsSafe(report));
  await assert.rejects(assessRailwayRelease({ ...target, npmDeploymentId: "other" }, result(), readers), /reçu/);
  let first = true;
  await assert.rejects(assessRailwayRelease(target, result(), { ...readers, release: async () => {
    if (!first) return undefined;
    first = false;
    return readers.release();
  } }), /changé pendant le bilan/);
});

test("Vercel vérifie les sources sans attribuer une validation de candidat au précontrôle", async () => {
  const report = result();
  const readers = {
    preflight: async () => ({ scope: { teamId: "team_1", projectId: target.remoteId, productionId: "dpl_1", commit },
      source: { name: "site", workspaceHash: undefined }, framework: "nextjs", manager: "npm" as const,
      staticFramework: undefined, hostedRoutes: undefined }),
    receipt: async () => assert.fail(), propose: async () => assert.fail(),
  };
  const identity = JSON.stringify([target.id, target.projectId, target.connectionId, target.repository, target.root, [["dpl_1", commit]]]);
  const site = { ...target, provider: "vercel" as const };
  await assessHosted(site, report, identity, undefined, readers);
  assert.equal(report.preflightOnly, true);
  assert.equal(assessmentResultIsSafe(report), false);
  await assert.rejects(assessHosted(site, result(), identity.replace("dpl_1", "dpl_2"), undefined, readers), /changé/);
});

test("Catalogue Vercel : reçu, inventaire et verrou concordants, aucun statut de candidat testé", async () => {
  const now = new Date().toISOString(), digest = "a".repeat(64), service = { ...target, provider: "vercel" as const };
  const identity = JSON.stringify([target.id, target.projectId, "", "", "", [["dpl_1", commit, "r", null]]]);
  const coverage = { scope: "dependencies" as const, source: "vercel" as const, deploymentId: "dpl_1", packages: 1,
    inventory: [{ name: "lib", version: "1.0.0", origin: "build" }], limitations: [],
    vercelBuild: { node: "24.1.0", instances: 1, manager: "npm" as const, lockDigest: digest } };
  const control = { targetId: service.id, identity, checkedAt: now, attemptedAt: now, checks: [], warnings: [], updates: [], securityCoverage: coverage };
  const readers = {
    preflight: async () => ({ scope: { teamId: "team_1", projectId: target.remoteId, productionId: "dpl_1", commit },
      source: { name: "site", workspaceHash: undefined }, framework: "nextjs", manager: "npm" as const,
      catalogNode: "24.2.0", staticFramework: undefined, hostedRoutes: undefined }),
    receipt: async () => ({ requestId: "r", environment: "production" as const, state: "ready" as const, productionId: "old",
      deploymentId: "dpl_1", manager: "npm" as const, lockDigest: digest, commit, message: "", startedAt: now,
      changes: [{ name: "lib", from: "1.0.0", to: "1.0.0" }] }),
    propose: async (before: Record<string, string>) => ({ before, proposed: { lib: "1.1.0" }, changed: 1,
      status: "proposition sur dépendances directes", currentAlerts: [], proposedAlerts: [], failureEvidence: [], warnings: [],
      metrics: { npmRequests: 1, osvRequests: 1, solverCalls: 1, reusedDecisions: 0, osvPairsChecked: 1, elapsedMs: 1 } }),
  };
  const report = result();
  await assessHosted(service, report, identity, control, readers);
  assert.equal(assessmentResultIsSafe(report), false);
  assert.deepEqual(report.catalogSelection, { examined: 1, residual: 0, simulated: false, node: "24.1.0", changes: ["lib · 1.0.0 → 1.1.0"] });
  for (const bad of [{ targetId: "other" }, { checkedAt: "2000-01-01" }, { securityCoverage: { ...coverage, inventory: [] } },
    { securityCoverage: { ...coverage, vercelBuild: { ...coverage.vercelBuild, lockDigest: "b".repeat(64) } } },
    { identity: identity.replace("null", '"' + "f".repeat(64) + '"') }]) {
    const invalid = { ...control, ...bad };
    await assessHosted(service, result(), invalid.identity, invalid, { ...readers, propose: async () => assert.fail() });
  }
  const git = { ...control, identity: identity.replace(',"r",null', ""), securityCoverage: { scope: "dependencies" as const,
    packages: 1, limitations: [], directVersions: { lib: "1.0.0" } }, sourceQualification: { schema: 1 as const, checkedAt: now,
    repository: "owner/name", commit, root: "", family: "node" as const, manifests: [], scripts: [], lock: "package-lock.json", sharedLock: false } };
  const simulated = result();
  await assessHosted(service, simulated, git.identity, git, readers);
  assert.equal(simulated.catalogSelection?.simulated, true);
  assert.equal(simulated.catalogSelection?.node, "24.2.0");
  git.sourceQualification.sharedLock = true;
  await assessHosted(service, result(), git.identity, git, { ...readers, propose: async () => assert.fail() });
});

test("Le verrou npm reproduit permet seulement une simulation quand le reçu et la production concordent", async () => {
  const now = new Date().toISOString(), digest = "d".repeat(64), service = { ...target, provider: "vercel" as const };
  const identity = JSON.stringify([target.id, target.projectId, "", "", "", [["dpl_1", commit, "r", digest]]]);
  const proof = { scope: "dependencies" as const, source: "vercel" as const, deploymentId: "dpl_1", packages: 1,
    inventory: [{ name: "lib", version: "1.0.0", origin: "verrou" }], limitations: [], reproducedLock: { digest, entries: 1 } };
  const control = { targetId: service.id, identity, checkedAt: now, attemptedAt: now, checks: [], warnings: [], updates: [],
    coverage:"partial" as const, securityCoverage:proof };
  const receipt = { requestId: "r", environment: "production" as const, state: "ready" as const, productionId: "old",
    deploymentId: "dpl_1", manager: "npm" as const, lockDigest: digest, commit, message: "", startedAt: now, nodeVersion:"24.x",
    changes: [{ name: "lib", from: "1.0.0", to: "1.0.0" }] };
  const readers = {
    preflight: async () => ({ scope: { teamId: "team_1", projectId: target.remoteId, productionId: "dpl_1", commit },
      source: { name: "site", workspaceHash: undefined }, framework: "nextjs", manager: "npm" as const,
      catalogNode:"24.2.0", staticFramework: undefined, hostedRoutes: undefined }),
    receipt: async () => receipt,
    propose: async (before: Record<string, string>) => ({ before, proposed: { lib: "1.1.0" }, changed: 1,
      status: "proposition sur dépendances directes", currentAlerts: [], proposedAlerts: [], failureEvidence: [], warnings: [],
      metrics: { npmRequests: 1, osvRequests: 1, solverCalls: 1, reusedDecisions: 0, osvPairsChecked: 1, elapsedMs: 1 } }),
  };
  const report = result();
  await assessHosted(service, report, identity, control, readers);
  assert.equal(assessmentResultIsSafe(report), false);
  assert.equal(report.catalogSelection?.simulated, true);
  assert.match(report.warnings.join(" "), /Installation initiale non attestée/);
  for (const bad of [{ identity:identity.replace(digest,"") }, { checkedAt:"2000-01-01" },
    { securityCoverage:{ ...proof, packages:2 } }, { securityCoverage:{ ...proof, deploymentId:"dpl_2" } },
    { securityCoverage:{ ...proof, inventory:[{ ...proof.inventory[0], version:"2.0.0" }] } }]) {
    const invalid = { ...control, ...bad };
    await assessHosted(service, result(), invalid.identity, invalid, { ...readers, propose: async () => assert.fail() });
  }
  for (const bad of [{nodeVersion:"22.x"}, {lockDigest:"b".repeat(64)}, {requestId:"old"}]) {
    await assessHosted(service, result(), identity, control, { ...readers, receipt:async()=>({...receipt,...bad}), propose:async()=>assert.fail() });
  }
});
