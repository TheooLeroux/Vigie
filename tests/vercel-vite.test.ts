import assert from "node:assert/strict";
import test from "node:test";
import { scanVercelVite } from "../src/lib/updates/vercel-vite";
import { securityCheck } from "../src/lib/updates/security";
import type { SecurityFinding, UpdateTarget } from "../src/lib/updates/types";

const target = { provider: "vercel", root: "", remoteId: "prj_vite" } as UpdateTarget;
const deployment = "dpl_vite", host = "fixture.vercel.app";
const warning: SecurityFinding = { id: "GHSA-vite", aliases: ["CVE-1"], package: "vite", version: "8.3.0", severity: "high", scope: target.root };

function fixture() {
  const baseline = {
    checks: [securityCheck("OSV", "before", "Sources", [warning, { ...warning, id: "GHSA-other", aliases: [], package: "verrou-seul" }])],
    warnings: [], updates: [], securityCoverage: { scope: "sources" as const, limitations: [], packages: 30, source: "vercel" as const },
  };
  const events = ["vite v8.3.0 building client environment for production...", "dist/assets/index.js 6 kB", "dist/assets/index.css 1 kB", "dist/workbox-test.js"].map(text => ({ text }));
  const assets = new Map([
    ["/", '<script type="module" src="/assets/index.js"></script><link rel="stylesheet" href="/assets/index.css">'],
    ["/assets/index.js", "a.useState=t;a.createElement=t;a.version=" + JSON.stringify("18.3.1") + ";var r={version:" + String.fromCharCode(96) + "18.3.1" + String.fromCharCode(96) + ',rendererPackageName:"react-dom",reconcilerVersion:"18.3.1-next-f1338f8080-20240426"};self["workbox:core:7.4.0"];'],
    ["/assets/index.css", "/*! tailwindcss v4.3.3 | MIT License | https://tailwindcss.com */"],
    ["/workbox-test.js", 'self["workbox:core:7.4.0"];'],
  ]);
  const io = {
    api: async (_: UpdateTarget, path: string) => path.startsWith("/v4") ? { projectId: target.remoteId, deploymentId: deployment } :
      path.startsWith("/v3") ? events : { id: deployment, projectId: target.remoteId, readyState: "READY", target: "production" },
    file: async (url: URL) => Buffer.from(assets.get(url.pathname) ?? ""),
    query: async () => [{ ...warning, id: "CVE-1", aliases: ["GHSA-vite"], scope: "build", usage: "runtime" as const }],
  };
  return { baseline, io, assets };
}

test("les preuves Vite, navigateur et verrou gardent un seul avis par composant et version", async () => {
  const { baseline, io } = fixture();
  const result = await scanVercelVite(target, deployment, null, host, baseline, io);
  const site = result.securityCoverage!.viteSite!;
  assert.deepEqual(site.components.map(p => [p.name, p.version, p.advisories]), [
    ["vite", "8.3.0", 1], ["tailwindcss", "4.3.3", 0], ["react", "18.3.1", 0], ["react-dom", "18.3.1", 0], ["workbox-core", "7.4.0", 0],
  ]);
  assert.equal(result.securityCoverage?.packages, 30);
  assert.equal(result.checks.length, 1);
  assert.equal(result.checks[0].findings.length, 2);
  assert.equal(result.checks[0].findings.find(f => f.package === "vite")?.usage, "build");
});

test("un domaine promu pendant le relevé ou un fichier d’entrée absent invalide la preuve", async () => {
  const { baseline, io, assets } = fixture();
  let aliases = 0;
  await assert.rejects(scanVercelVite(target, deployment, null, host, baseline, { ...io, api: async (target, path) => {
    if (path.startsWith("/v4") && ++aliases === 2) return { projectId: target.remoteId, deploymentId: "dpl_new" };
    return io.api(target, path);
  } }), /changé de déploiement/);
  assets.set("/assets/index.js", "<!doctype html>");
  await assert.rejects(scanVercelVite(target, deployment, null, host, baseline, io), /pas lisible/);
});
