import assert from "node:assert/strict";
import test from "node:test";
import { scanVercelNext } from "../src/lib/updates/vercel-next";
import { securityCheck } from "../src/lib/updates/security";
import type { SecurityFinding, UpdateTarget } from "../src/lib/updates/types";

const target = { provider: "vercel", root: "", remoteId: "prj_next" } as UpdateTarget;
const deployment = "dpl_next", host = "fixture.vercel.app", commit = "1".repeat(40);
const canary = "19.3.0-canary-3f0b9e61-20260317";
const next: SecurityFinding = { id: "GHSA-next", aliases: ["CVE-1"], package: "next", version: "16.2.4", severity: "high", scope: target.root };
function fixture() {
  const baseline = {
    checks: [securityCheck("OSV", "before", "racine", [{ ...next, kind: "unconfirmed" }, { ...next, package: "other" }])],
    warnings: [], updates: [], securityCoverage: { scope: "dependencies" as const, limitations: [],
      lockVersions: [{ name: "react", version: "19.2.5" }], packages: 30 },
  };
  const events = [
    { text: "Detected Next.js version: 16.2.4" },
    { text: "▲ Next.js 16.2.4 (Turbopack)" },
    { text: 'Warning: Due to "engines" in your package.json file, the Node.js Version defined in your Project Settings ("22.x") will not apply, Node.js Version "24.x" will be used instead.' },
  ];
  const io = {
    api: async (_: UpdateTarget, path: string) => path.startsWith("/v4") ? { projectId: target.remoteId, deploymentId: deployment } :
      path.startsWith("/v3") ? events : { id: deployment, projectId: target.remoteId, target: "production", readyState: "READY",
        projectSettings: { framework: "nextjs", nodeVersion: "22.x" }, meta: { githubCommitSha: commit } },
    file: async (url: URL) => Buffer.from(url.pathname === "/" ? '<script src="/_next/static/bundle.js"></script><script src="/_next/static/bundle.js"></script>' :
      'f.createElement=1;f.useState=1;f.version="' + canary + '";g.createPortal=1;g.flushSync=1;g.version="' + canary + '";'),
    release: async () => canary,
    query: async () => [{ ...next, id: "CVE-1", aliases: ["GHSA-next"], scope: "journal", usage: "runtime" as const }],
    runtime: async () => { throw new Error("No dedicated probe"); },
  };
  return { baseline, io };
}
test("Next.js distingue la détection initiale du compilateur installé uniquement sur le même build", async () => {
  const { baseline, io } = fixture();
  const reader = { ...io, api: async (target: UpdateTarget, path: string) => path.startsWith("/v3")
    ? [{ text: "Detected Next.js version: 16.3.2" }, { text: "▲ Next.js 16.5.1" }] : io.api(target, path) };
  const proof = { ...baseline, securityCoverage: { ...baseline.securityCoverage, deploymentId: deployment,
    vercelBuild: { manager: "npm" as const, node: "24.0.0", instances: 1 },
    inventory: [{ name: "next", version: "16.5.1", origin: "build" }] } };
  assert.equal((await scanVercelNext(target, deployment, commit, host, proof, reader)).securityCoverage?.nextSite?.components[0].version, "16.5.1");
  proof.securityCoverage.deploymentId = "dpl_other";
  await assert.rejects(scanVercelNext(target, deployment, commit, host, proof, reader), /ambiguë/);
});
test("les preuves du build, du navigateur et du verrou coexistent avec un seul avis par paquet et version", async () => {
  const { baseline, io } = fixture();
  const observation = await scanVercelNext(target, deployment, commit, host, baseline, io);
  const report = observation.securityCoverage!;
  assert.deepEqual(report.nextSite?.node, { configured: "22.x", build: "24.x" });
  assert.deepEqual(report.nextSite?.components.map(item => [item.name, item.version, item.advisories]), [
    ["next", "16.2.4", 1], ["react", canary, 0], ["react-dom", canary, 0],
  ]);
  assert.equal(report.lockVersions?.[0].version, "19.2.5");
  assert.equal(observation.checks.length, 1);
  assert.deepEqual(observation.checks[0].findings.map(f => [f.package, f.scope, f.kind]), [["next", "", undefined], ["other", "", undefined]]);
});
test("un rapport OSV indisponible conserve le verrou et un changement d’alias annule le relevé", async () => {
  const { baseline, io } = fixture();
  const partial = await scanVercelNext(target, deployment, commit, host, baseline, { ...io, query: async () => { throw new Error("OSV indisponible"); } });
  assert.equal(partial.coverage, "partial");
  assert.equal(partial.securityCoverage?.nextSite?.components[0].advisories, null);
  assert.equal(partial.checks[0].findings.length, 2);
  let aliases = 0;
  await assert.rejects(scanVercelNext(target, deployment, commit, host, baseline, { ...io, api: async (target, path) => {
    if (path.startsWith("/v4") && ++aliases === 2) return { projectId: target.remoteId, deploymentId: "dpl_new" };
    return io.api(target, path);
  } }), /changé de déploiement/);
});
