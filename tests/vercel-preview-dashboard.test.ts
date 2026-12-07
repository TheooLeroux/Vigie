import assert from "node:assert/strict";
import test from "node:test";
import { confirmedSource, inspectPreview, submitPreview, type PreviewApi } from "../src/lib/updates/preview-provider";
import type { PreviewRun } from "../src/lib/updates/preview-targets";

const scope = { teamId: "team_test", projectId: "prj_test", productionId: "dpl_base", commit: "a".repeat(40) };
const gitSource = { type: "github", repoId: 12, sha: scope.commit };
const project = { id: scope.projectId, name: "test", accountId: scope.teamId, targets: { production: { id: scope.productionId } }, framework: "nextjs", link: gitSource };
const base = { id: scope.productionId, projectId: scope.projectId, target: "production", readyState: "READY", gitSource, meta: { githubCommitSha: scope.commit } };
const run: PreviewRun = { requestId: "request", productionId: base.id, commit: scope.commit, startedAt: new Date().toISOString(), state: "starting", message: "" };
const preview = { ...base, id: "dpl_preview", target: null, url: "preview-unit.vercel.app", meta: { vigieBaseline: base.id, vigieDependencyMode: "npm", vigieRequest: run.requestId } };
const logs = ["VIGIE_NPM_LOCK " + "1".repeat(64), "VIGIE_NPM_OK", "Vigie npm · next · 1.0.0 → 1.0.1"].map(text => ({text}));
function api(detail: object = preview, settings: object = project, events = logs): PreviewApi {
  return async (path, method) => {
    assert.ok(!method || method === "GET");
    if (path.startsWith("/v6/deployments?")) return { deployments: [{ projectId: scope.projectId, uid: preview.id, meta: preview.meta }] };
    if (path.startsWith("/v9/projects/")) return settings;
    if (path.endsWith(base.id)) return base;
    if (path.endsWith(preview.id)) return detail;
    assert.equal(path, "/v3/deployments/dpl_preview/events?limit=1000&direction=backward");
    return events;
  };
}
test("Lancement limité au commit et à la construction de préproduction", async () => {
  const source = await confirmedSource(scope, api());
  await assert.rejects(confirmedSource(scope, api(preview, {...project, installCommand: "custom"})), /standard/);
  await assert.rejects(confirmedSource({...scope, commit: "b".repeat(40)}, api()), /commit/);
  await submitPreview(scope, source, "bundle", run.requestId, async (path, method, payload: any) => {
    assert.equal(method, "POST");
    assert.equal(path, "/v13/deployments?forceNew=1");
    assert.equal(payload.target, undefined);
    assert.deepEqual(payload.gitSource, {...gitSource, ref: scope.commit});
    for (const command of Object.values(payload.projectSettings)) assert.match(String(command), /^test "\$VERCEL_ENV" = preview &&/);
    assert.equal(payload.meta.vigieRequest, run.requestId);
    return preview;
  });
});
test("Reprise d’une création interrompue, verrou, changements et accès HTTP indépendant", async () => {
  const status = await inspectPreview(scope, run, api(), async () => new Response(null, {status: 302}));
  assert.equal(status.state, "ready"); assert.equal(status.previewId, preview.id);
  assert.match(status.message, /HTTP 302/); assert.equal(status.changes?.length, 1);
  assert.equal((await inspectPreview(scope, run, api({...preview, readyState: "BUILDING"}))).state, "building");
  assert.equal((await inspectPreview(scope, run, api({...preview, target: "production"}))).state, "failed");
  assert.equal((await inspectPreview(scope, run, api(preview, {...project, targets: {}}))).state, "failed");
  assert.equal((await inspectPreview(scope, run, api(preview, project, []))).state, "failed");
  assert.equal((await inspectPreview(scope, run, api({...preview, meta: {...preview.meta, vigieRequest: "other"}}))).state, "failed");
});
