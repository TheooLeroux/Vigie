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
