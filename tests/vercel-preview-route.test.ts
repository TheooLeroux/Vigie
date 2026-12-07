import { authFixture } from "./auth-fixture";
import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { POST, GET } from "../src/app/api/[...path]/route";
import { applyVercelSnapshot, createVercelProject, saveVercelConnection } from "../src/lib/vercel";
import type { VercelProject } from "../src/lib/vercel-types";

test("Le tableau lance une seule préproduction et retrouve le résultat après rechargement", async () => {
  process.env.VIGIE_UPDATES_ENABLED = "1";
  process.env.VIGIE_CONNECTOR_ENCRYPTION_KEY = randomBytes(32).toString("hex");
  const { cookie } = await authFixture();
  const teamId = "team_Test", remoteId = "prj_Test", productionId = "dpl_Base", commit = "b".repeat(40);
  const c = await saveVercelConnection({name: "Test", teamId, secret: "unit-test"});
  const remote: VercelProject = { id: remoteId, name: "test-preview", teamId, teamSlug: "team", teamName: "Team", framework: "nextjs",
    nodeBranch: "24.x", rootDirectory: null, repository: "team/app", productionBranch: "main", domains: [], latest: null, excluded: false,
    clientSuggestion: null, production: { id: productionId, commit, url: "https://deploy-test.vercel.app", target: "production",
      state: "READY", framework: "nextjs", repository: "team/app", nodeBranch: "24.x", createdAt: new Date().toISOString(), branch: "main", regions: [] } };
  await applyVercelSnapshot(c.id, [remote]);
  const created = await createVercelProject(c.id, remoteId);
  const projectId = created.projectId;
  async function call(path: string[], payload?: unknown, authenticated = true) {
    const method = payload ? "POST" : "GET";
    const req = new Request("http://127.0.0.1:3001/api/" + path.join("/"), {method, headers: {cookie: authenticated ? cookie : "", "content-type": "application/json"}, body: payload ? JSON.stringify(payload) : undefined});
    return (method === "POST" ? POST : GET)(req, {params: Promise.resolve({path})});
  }
  const route = ["previews", projectId, c.id, remoteId], requestId = randomUUID();
  assert.equal((await call(route, {requestId}, false)).status, 401);
  const original = global.fetch;
  let submissions = 0;
  const gitSource = { type: "github", repoId: 12, sha: commit };
  global.fetch = async (input, init) => {
    const url = new URL(String(input));
    if (url.hostname === "test-preview.vercel.app") return new Response(null, {status: 302});
    assert.equal(url.hostname, "api.vercel.com");
    if (url.pathname === "/v9/projects/" + remoteId) return Response.json({id: remoteId, name: remote.name, accountId: teamId, targets: {production: {id: productionId}}, framework: "nextjs", link: gitSource});
    if (url.pathname.endsWith(productionId)) return Response.json({id: productionId, projectId: remoteId, target: "production", readyState: "READY", gitSource, meta: {githubCommitSha: commit}});
    if (init?.method === "POST") { submissions++; return Response.json({id: "dpl_Preview"}); }
    if (url.pathname.endsWith("/events")) return Response.json([{text:"VIGIE_NPM_OK"}, {text:"VIGIE_NPM_LOCK " + "c".repeat(64)}]);
    return Response.json({id: "dpl_Preview", projectId: remoteId, target: null, readyState: "READY", gitSource, url: "test-preview.vercel.app",
      meta: {vigieRequest: requestId, vigieBaseline: productionId, vigieDependencyMode: "npm"}});
  };
  try {
    const launched = await call(route, {requestId});
    assert.equal(launched.status, 202);
    assert.equal((await launched.json()).state, "building");
    assert.equal((await (await call(route, {requestId: randomUUID()})).json()).state, "ready");
    assert.equal((await (await call(route, {requestId})).json()).state, "ready");
    const summaries = await (await call(["project-summaries"], {ids:[projectId]})).json();
    assert.equal(summaries[projectId].previews[0].run.state, "ready");
    assert.equal(summaries[projectId].previews[0].run.previewId, "dpl_Preview");
    assert.equal(submissions, 1);
  } finally { global.fetch = original; }
});
