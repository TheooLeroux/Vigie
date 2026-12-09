import test from "node:test";
import assert from "node:assert/strict";
import { scanAstroSite } from "../src/lib/updates/vercel-astro";
import { securityCheck } from "../src/lib/updates/security";
import type { UpdateTarget, SecurityFinding } from "../src/lib/updates/types";

const target = { provider: "vercel", mode: "git", remoteId: "prj_astro", repository: "org/site", root: "", branch: "main" } as UpdateTarget;
const host = "site.vercel.app", deploymentId = "dpl_astro", commit = "1".repeat(40);
const finding: SecurityFinding = { id: "GHSA-astro", aliases: ["CVE-1"], package: "astro", version: "6.4.6", severity: "high", scope: target.root };
const lock = { checks: [securityCheck("OSV", "before", "verrou", [finding, { ...finding, package: "another" }])],
  warnings: [], updates: [], securityCoverage: { scope: "dependencies" as const, limitations: [], packages: 42 } };
function fixture() {
  const events = ["└─ /index.html", "├─ /blog/index.html", "[build] 2 page(s) built in 1.0s"].map(text => ({ text }));
  return {
    api: async (_: UpdateTarget, path: string) => path.startsWith("/v4") ? { projectId: target.remoteId, deploymentId } : path.startsWith("/v3") ? events :
      { projectId: target.remoteId, id: deploymentId, url: host, readyState: "READY", target: "production", projectSettings: { framework: "astro" }, lambdas: [{ readyState: "READY", output: [] }],
        meta: { githubCommitOrg: "org", githubCommitRepo: "site", githubCommitSha: commit, githubCommitRef: "main" } },
    file: async (url: URL) => Buffer.from(url.pathname.endsWith(".css") ? "/*! tailwindcss v4.2.4 | MIT License | https://tailwindcss.com */" :
      '<!doctype html><meta name="generator" content="Astro v6.4.6"><link rel="stylesheet" href="/style.css"><script>if(false) load("https://cdn.example/analytics.js")</script>'),
    query: async () => [{ ...finding, id: "CVE-1", aliases: ["GHSA-astro"], usage: "runtime" as const }],
  };
}
test("les preuves HTML et CSS sont uniques entre routes et les alias OSV sont fusionnés par composant", async () => {
  const io = fixture();
  const files: string[] = [];
  const result = await scanAstroSite(target, deploymentId, commit, host, lock, { ...io, file: async url => {
    files.push(url.pathname); return io.file(url);
  } });
  assert.deepEqual(files.sort(), ["/", "/blog", "/style.css"]);
  const site = result.securityCoverage!.astroSite!;
  assert.deepEqual(site.components.map(p => [p.name, p.version, p.advisories]), [["astro", "6.4.6", 1], ["tailwindcss", "4.2.4", 0]]);
  assert.deepEqual(site.languages, ["CSS", "HTML moderne (doctype HTML5)", "JavaScript"]);
  assert.equal(site.scripts, 0);
  assert.equal(result.checks.length, 1);
  assert.equal(result.checks[0].findings.length, 2);
  assert.equal(result.checks[0].findings.find(f => f.package === "astro")?.usage, "build");
  assert.equal(result.securityCoverage!.packages, 42);
});
test("un journal incomplet ou une promotion concurrente invalide la preuve de production", async () => {
  const io = fixture();
  await assert.rejects(scanAstroSite(target, deploymentId, commit, host, lock, { ...io, api: async (t, p) =>
    p.startsWith("/v3") ? [{ text: "└─ /index.html" }, { text: "[build] 2 page(s) built in 1s" }] : io.api(t, p) }), /routes/);
  let aliases = 0;
  await assert.rejects(scanAstroSite(target, deploymentId, commit, host, lock, { ...io, api: async (t, p) =>
    p.startsWith("/v4") && ++aliases === 2 ? { deploymentId: "dpl_new" } : io.api(t, p) }), /changé/);
});
