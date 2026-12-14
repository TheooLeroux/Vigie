import "./auth-fixture";
import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { writeBuildLog } from "../scripts/collect-installed-build-log.mjs";
import { installedBuildPublicKey } from "../src/lib/updates/installed-build-log";
import { readInstalledBuildLog } from "../src/lib/updates/vercel-installed-build-log";
import { observeInstalledBuild } from "../src/lib/updates/vercel-build-observation";

process.env.VIGIE_CONNECTOR_ENCRYPTION_KEY = randomBytes(32).toString("hex");
const expected = { deploymentId: "dpl_active", projectId: "prj_test", commit: "a".repeat(40) };
const lock = "b".repeat(64);
const confirmed = [{ text: "VIGIE_NPM_LOCK " + lock }, { text: "VIGIE_NPM_OK" }];
function events(version: string, graph?: string) {
  const lines: {text: string}[] = [];
  writeBuildLog({ ...expected, schema: "vigie-build-installed-v2", environment: "production",
    builtAt: new Date().toISOString(), manager: "npm", managerVersion: "11.1.0", nodeVersion: "24.22.2",
    graph, installedCount: 2, packages: [{ name: "next", version, instances: 2 }] },
    installedBuildPublicKey(), (text: string) => lines.push({ text }));
  return lines;
}

test("Inventaire Vercel lié au dernier build validé, sans fragments issus des essais précédents", async () => {
  const early = events("16.3.2"), final = events("16.5.1");
  const log = [...early, ...confirmed, ...final];
  const report = await observeInstalledBuild(log, expected, lock, "", async packages => {
    assert.deepEqual(packages.map(p => p.version), ["16.5.1"]);
    return [];
  });
  assert.equal(report?.securityCoverage?.vercelBuild?.instances, 2);
  assert.equal(report?.securityCoverage?.vercelBuild?.lockDigest, lock);
  assert.equal(report?.checks[0].status, "passed");
  assert.equal(await observeInstalledBuild(log, expected, "c".repeat(64), ""), undefined);
  assert.throws(() => readInstalledBuildLog([...early, ...final], expected, "production"));
  assert.throws(() => readInstalledBuildLog([...log, ...early], expected, "production"));
  assert.throws(() => readInstalledBuildLog(log, { ...expected, deploymentId: "dpl_other" }, "production"));
});

test("Avertissements npm du build limités à l’inventaire final sans contenu du journal", async () => {
  const log = [{ text: "npm warn deprecated next@16.3.2: old\nnpm WARN deprecated next@16.5.1: private-text" },
    {text: "npm warn deprecated foreign@1.2.3: ignored"}, ...confirmed, ...events("16.5.1")];
  const report = await observeInstalledBuild(log, expected, lock, "", async () => []);
  assert.deepEqual(report?.securityCoverage?.deprecatedPackages, [{ name: "next", version: "16.5.1", kind: "build" }]);
  assert.doesNotMatch(JSON.stringify(report), /private-text/);
});

test("Vercel conserve les manifestes divergents sans les qualifier de preuve complète", async () => {
  const log = [...confirmed, ...events("16.5.1", "divergent")];
  assert.throws(() => readInstalledBuildLog(log, expected, "production"));
  const report = await observeInstalledBuild(log, expected, lock, "", async () => []);
  assert.equal(report?.coverage, "partial");
  assert.match(report!.warnings[0], /SBOM/);
  assert.equal(report?.securityCoverage?.inventory?.length, 1);
});
