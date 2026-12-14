import { projectUpdates } from "../src/lib/updates/service";
import { reconcileDependencyBuilds } from "../src/lib/updates/preview-service";
import { claimWatchAlerts } from "../src/lib/watch-alerts";
import { authFixture } from "./auth-fixture";
import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { POST, GET } from "../src/app/api/[...path]/route";
import { applyVercelSnapshot, createVercelProject, saveVercelConnection } from "../src/lib/vercel";
import type { VercelProject } from "../src/lib/vercel-types";

test("Le tableau lance une seule mise à jour en production et retrouve le résultat après rechargement", async () => {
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
  const route = ["vercel-updates", projectId, c.id, remoteId], requestId = randomUUID();
  assert.equal((await call(route, {requestId}, false)).status, 401);
  const original = global.fetch;
  let submissions = 0, rejectCreation = false, currentId = productionId;
  const gitSource = { type: "github", repoId: 12, sha: commit };
  global.fetch = async (input, init) => {
    const url = new URL(String(input));
    if (url.hostname === "test-preview.vercel.app") return new Response(null, {status: 302});
    assert.equal(url.hostname, "api.vercel.com");
    if (url.pathname === "/v9/projects/" + remoteId) return Response.json({id: remoteId, name: remote.name, accountId: teamId, targets: {production: {id: currentId}}, framework: "nextjs", link: gitSource});
    if (url.pathname.endsWith(productionId)) return Response.json({id: productionId, projectId: remoteId, target: "production", readyState: "READY", gitSource, meta: {githubCommitSha: commit}});
    if (init?.method === "POST") { assert.equal(JSON.parse(String(init.body)).target, "production"); submissions++; return rejectCreation ? new Response(null, {status: 403}) : Response.json({id: "dpl_Preview"}); }
    if (url.pathname.endsWith("/events")) return Response.json([{text:"VIGIE_NPM_OK"}, {text:"VIGIE_NPM_LOCK " + "c".repeat(64)}]);
    return Response.json({id: "dpl_Preview", projectId: remoteId, target: "production", readyState: "READY", readySubstate: "PROMOTED", gitSource, url: "test-preview.vercel.app",
      meta: {vigieRequest: requestId, vigieBaseline: productionId, vigieDependencyMode: "npm"}});
  };
  try {
    assert.equal((await call(["previews", ...route.slice(1)], {requestId})).status, 410);
    const launched = await call(["updates", "project"], {projectId, requestId});
    assert.equal(launched.status, 202);
    assert.deepEqual(await launched.json(), {errors: []});
    assert.deepEqual(await (await call(["updates", "project"], {projectId, requestId})).json(), {errors: []});
    assert.deepEqual(await (await call(["updates", "project"], {projectId, requestId, targetIds:["vercel:" + c.id + ":" + remoteId]})).json(),
      {errors: [], accepted: [remote.name]});
    assert.equal((await (await call(route, {requestId: randomUUID()})).json()).state, "building");
    currentId = "dpl_Preview";
    await reconcileDependencyBuilds();
    await reconcileDependencyBuilds();
    assert.equal((await (await call(route, {requestId})).json()).state, "ready");
    const summaries = await (await call(["project-summaries"], {ids:[projectId]})).json();
    assert.equal(summaries[projectId].previews[0].run.state, "ready");
    assert.equal(summaries[projectId].previews[0].run.deploymentId, "dpl_Preview");
    const detailState = await projectUpdates(projectId);
    assert.deepEqual(detailState.previews, summaries[projectId].previews);
    assert.equal(submissions, 1);
    currentId = productionId;
    rejectCreation = true;
    assert.equal((await (await call(route, {requestId: randomUUID()})).json()).state, "failed");
    assert.equal(await claimWatchAlerts("vercel", projectId), 1);
    assert.equal((await (await call(route, {requestId: randomUUID()})).json()).state, "failed");
    assert.equal(await claimWatchAlerts("vercel", projectId), 0);
    assert.equal((await (await call(route, {requestId})).json()).state, "ready");
    assert.equal(submissions, 3);
  } finally { global.fetch = original; }
});
