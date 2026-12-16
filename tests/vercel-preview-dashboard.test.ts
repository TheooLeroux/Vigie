import assert from "node:assert/strict";
import test from "node:test";
import { confirmedSource, inspectDependencyBuild, submitProductionBuild, vercelPreviewApi, type PreviewApi } from "../src/lib/updates/preview-provider";
import type { PreviewRun } from "../src/lib/updates/preview-targets";

const scope = { teamId: "team_test", projectId: "prj_test", productionId: "dpl_base", commit: "a".repeat(40) };
const gitSource = { type: "github", repoId: 12, sha: scope.commit };
const project = { id: scope.projectId, name: "test", accountId: scope.teamId, targets: { production: { id: scope.productionId } }, framework: "nextjs", link: gitSource };
const base = { id: scope.productionId, projectId: scope.projectId, target: "production", readyState: "READY", gitSource, meta: { githubCommitSha: scope.commit } };
const run: PreviewRun = { requestId: "request", productionId: base.id, commit: scope.commit, startedAt: new Date().toISOString(), state: "starting", message: "" };
const preview = { ...base, id: "dpl_preview", target: null, url: "preview-unit.vercel.app", meta: { vigieBaseline: base.id, vigieDependencyMode: "npm", vigieRequest: run.requestId } };
const logs = ["VIGIE_NPM_LOCK " + "1".repeat(64), "VIGIE_NPM_OK", "Vigie npm · next · 1.0.0 → 1.0.1"].map(text => ({text}));
test("Une promotion Vercel 201 sans corps est acceptée, une erreur HTTP reste bloquante", async t => {
  let status = 201;
  t.mock.method(globalThis, "fetch", async () => new Response(null, { status }));
  const provider = vercelPreviewApi("fixture", scope.teamId);
  const path = "/v10/projects/prj_test/promote/dpl_preview";
  await provider(path, "POST", {});
  status = 403;
  await assert.rejects(provider(path, "POST", {}), /HTTP 403/);
});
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
test("Dérogation Node limitée au build actif, sans réglage de projet ni promotion en cas de dérive", async () => {
  const pin = { active: "26.x", configured: "22.x", deployment: base.id, request: "old", digest: "a".repeat(64), manager: "npm" as const };
  const active = { ...base, projectSettings: { nodeVersion: pin.active }, meta: { ...base.meta, vigieRequest: pin.request, vigieDependencyMode: "npm" } };
  const read: PreviewApi = async path => path.startsWith("/v9/") ? { ...project, nodeVersion: pin.configured } : active;
  const source = await confirmedSource(scope, read, undefined, undefined, undefined, pin);
  assert.equal(source.nodeVersion, pin.active);
  for (const bad of [{ request: "other" }, { deployment: "other" }, { configured: "24.x" }, { active: "24.x" }])
    await assert.rejects(confirmedSource(scope, read, undefined, undefined, undefined, { ...pin, ...bad }), /configuration Node/);
  await submitProductionBuild(scope, { ...source, configuredNode: pin.configured }, "bundle", run.requestId, async (path, method, raw) => {
    const body = raw as { autoAssignCustomDomains: boolean; projectSettings: { installCommand: string; nodeVersion: string } };
    assert.equal(method, "POST");
    assert.match(path, /^\/v13\/deployments/);
    assert.equal(body.autoAssignCustomDomains, false);
    assert.equal(body.projectSettings.nodeVersion, pin.active);
    assert.match(body.projectSettings.installCommand, /process\.versions\.node.*26/);
    return { id: "dpl_candidate" };
  }, undefined, undefined, undefined, true);
  const result = await inspectDependencyBuild(scope, { ...run, environment: "production", autoPromote: true,
    deploymentId: preview.id, nodeVersion: pin.active, configuredNode: pin.configured },
    api({ ...preview, target: "production", readySubstate: "STAGED", projectSettings: { nodeVersion: pin.active } },
      { ...project, nodeVersion: "24.x" }));
  assert.equal(result.state, "failed");
  assert.match(result.message, /Promotion suspendue/);
});

test("Le candidat Vercel exige la branche Node effectivement déployée", async () => {
  const withNode = (nodeVersion: string): PreviewApi => async path => path.startsWith("/v9/") ? { ...project, nodeVersion } :
    { ...base, projectSettings: { nodeVersion: "24.x" } };
  const source = await confirmedSource(scope, withNode("24.x"));
  await assert.rejects(confirmedSource(scope, withNode("26.x")), /version Node configurée/);
  await submitProductionBuild(scope, source, "bundle", run.requestId, async (_path, _method, payload: any) => {
    assert.equal(payload.projectSettings.nodeVersion, "24.x");
    return { id: "dpl_candidate" };
  });
  const drift = await inspectDependencyBuild(scope, { ...run, nodeVersion: "24.x" }, api({ ...preview, projectSettings: { nodeVersion: "26.x" } }));
  assert.equal(drift.state, "failed");
  assert.match(drift.message, /version Node/);
});
test("Le constructeur reçoit un accès jetable uniquement pour le verrou figé et sans attribution de domaine",async()=>{
  const source=await confirmedSource(scope,api());
  const token="a".repeat(64);
  const plan={commit:scope.commit,productionId:scope.productionId,versions:{next:"1.2.3"},overrides:{},allowances:[],
    catalog:{assessment:"review",deployment:"dpl_checked",manifest:"a".repeat(64)}};
  let submitted=0;
  const post:PreviewApi=async(_,method,payload:any)=>{
    submitted++;
    assert.equal(method,"POST");
    assert.equal(payload.autoAssignCustomDomains,false);
    assert.equal(payload.build.env.VIGIE_DELIVERY,token);
    assert.ok(!JSON.stringify(payload.meta).includes(token));
    return {id:"dpl_candidate"};
  };
  await assert.rejects(submitProductionBuild(scope,source,"bundle","id",post,undefined,plan,undefined,true));
  await assert.rejects(submitProductionBuild(scope,source,"bundle","id",post,undefined,undefined,undefined,true,undefined,false,token));
  await assert.rejects(submitProductionBuild(scope,source,"bundle","id",post,undefined,plan,undefined,false,undefined,false,token));
  await submitProductionBuild(scope,source,"bundle","id",post,undefined,plan,undefined,true,undefined,false,token);
  assert.equal(submitted,1);
});
test("Lancement limité au commit et à la construction de production", async () => {
  const source = await confirmedSource(scope, api());
  await assert.rejects(confirmedSource(scope, api(preview, { ...project, buildCommand: "npm run build:vercel" }), undefined,
    { framework: "nextjs", scripts: ["build:vercel"] }), /qualifié séparément/);
  await assert.rejects(confirmedSource(scope, api(preview, {...project, installCommand: "custom"})), /standard/);
  await assert.rejects(confirmedSource(scope, api(preview, {...project, latestDeployments: [{id:"dpl_new", target:"production", readyState:"BUILDING"}]})), /déjà/);
  await assert.rejects(confirmedSource({...scope, commit: "b".repeat(40)}, api()), /commit/);
  await submitProductionBuild(scope, source, "bundle", run.requestId, async (path, method, payload: any) => {
    assert.equal(method, "POST");
    assert.equal(path, "/v13/deployments?forceNew=1");
    assert.equal(payload.target, "production");
    assert.deepEqual(payload.gitSource, {...gitSource, ref: scope.commit});
    for (const command of Object.values(payload.projectSettings)) assert.match(String(command), /^test "\$VERCEL_ENV" = production &&/);
    assert.equal(payload.meta.vigieRequest, run.requestId);
    return preview;
  });
});
test("Reprise d’une création interrompue, verrou, changements et accès HTTP indépendant", async () => {
  const status = await inspectDependencyBuild(scope, run, api(), async () => new Response(null, {status: 302}));
  assert.equal(status.state, "ready"); assert.equal(status.previewId, preview.id);
  assert.match(status.message, /HTTP 302/); assert.equal(status.changes?.length, 1);
  assert.equal((await inspectDependencyBuild(scope, run, api({...preview, readyState: "BUILDING"}))).state, "building");
  assert.equal((await inspectDependencyBuild(scope, run, api({...preview, target: "production"}))).state, "failed");
  assert.equal((await inspectDependencyBuild(scope, run, api(preview, {...project, targets: {}}))).state, "failed");
  assert.equal((await inspectDependencyBuild(scope, run, api(preview, project, []))).state, "failed");
  assert.equal((await inspectDependencyBuild(scope, run, api({...preview, meta: {...preview.meta, vigieRequest: "other"}}))).state, "failed");
});

test("Vercel gère la publication du build exact et conserve son état après un échec", async () => {
  const operation: PreviewRun = { ...run, environment: "production" };
  const deployment = { ...preview, target: "production", readyStateAt: Date.now(), readySubstate: "PROMOTED" };
  const published = { ...project, targets: { production: { id: deployment.id } } };
  const http = async () => { throw new Error("Une publication standard ne demande aucun contrôle HTTP."); };
  const inspect = (detail: object, settings: object = published, events = logs) =>
    inspectDependencyBuild(scope, operation, api(detail, settings, events), http);
  const success = await inspect(deployment);
  assert.equal(success.state, "ready");
  assert.equal(success.deploymentId, deployment.id);
  assert.equal(success.changes?.length, 1);
  assert.match(success.message, /publiée/);
  assert.equal((await inspect({ ...deployment, readyState: "ERROR" }, project)).state, "failed");
  assert.equal((await inspect({ ...deployment, target: null })).state, "failed");
  assert.equal((await inspect(deployment, project)).state, "building");
  assert.equal((await inspect({ ...deployment, readySubstate: "STAGED" }, published)).state, "built");
  assert.equal((await inspect({ ...deployment, readySubstate: null, aliasAssigned: false }, published)).state, "building");
  assert.equal((await inspect({ ...deployment, readySubstate: "STAGED" }, project)).state, "built");
  assert.equal((await inspect(deployment, { ...project, targets: { production: { id: "dpl_other" } } })).state, "built");
  assert.match((await inspect(deployment, published, [])).message, /non confirmée/);
});

test("La protection SSO et les erreurs HTTP empêchent la promotion du site statique", async () => {
  const operation: PreviewRun = { ...run, environment: "production", deploymentId: preview.id, autoPromote: true, staticFramework: "astro" };
  const staged = { ...preview, target: "production", readySubstate: "STAGED", lambdas: [{ readyState: "READY", output: [{ type: "file" }] }] };
  for (const [location, reason] of [["https://vercel.com/sso-api?x=private", /authentification/], ["https://example.org/", /HTTP 302/]] as const) {
    const result = await inspectDependencyBuild(scope, operation, api(staged), async () => new Response(null, { status: 302, headers: { location } }));
    assert.equal(result.state, "failed");
    assert.match(result.message, reason);
    assert.ok(!result.message.includes(location));
  }
});

test("Un build refusé expose uniquement le diagnostic qualifié du moteur", async () => {
  const detail = { ...preview, readyState: "ERROR" };
  const error = "Source npm à qualifier pour @scope/pkg (origine absente).";
  const inspect = (lines: string[]) => inspectDependencyBuild(scope, run, api(detail, project, lines.map(text => ({ text }))));
  assert.equal((await inspect(["https://example.org/private", error])).message, error);
  const unknown = await inspect([error + " private"]);
  assert.match(unknown.message,/Cause non confirmée/);
  assert.doesNotMatch(unknown.message,/private/);
});

test("L’accès dédié vérifie le même candidat protégé sans suivre sa redirection", async () => {
  const secret = "v".repeat(32);
  const operation: PreviewRun = { ...run, environment: "production", deploymentId: preview.id, autoPromote: true, staticFramework: "astro" };
  const staged = { ...preview, target: "production", readySubstate: "STAGED", lambdas: [{ readyState: "READY", output: [{ type: "file" }] }] };
  const settings = { ...project, protectionBypass: { [secret]: { scope: "automation-bypass", note: "Vigie - verification HTTP avant publication" } } };
  async function check(location: string, status: number) {
    let reads = 0, promotions = 0;
    const read = api(staged, settings);
    const result = await inspectDependencyBuild(scope, operation, async (path, method, body) => {
      if (method === "POST") { promotions++; return; }
      return read(path, method, body);
    }, async (url, opts) => {
      assert.equal(url, "https://" + preview.url);
      assert.equal(opts?.redirect, "manual");
      assert.equal(new Headers(opts?.headers).get("x-vercel-protection-bypass"), reads === 0 ? null : secret);
      return ++reads === 1 ? new Response(null, { status: 302, headers: { location } }) : new Response(null, { status });
    });
    return [result.state, reads, promotions];
  }
  assert.deepEqual(await check("https://vercel.com/sso-api?test", 200), ["building", 2, 1]);
  assert.deepEqual(await check("https://vercel.com/sso-api?test", 403), ["failed", 2, 0]);
  assert.deepEqual(await check("https://example.org", 200), ["failed", 1, 0]);
});

test("Promotion automatique du seul build validé tant que la même production est active", async () => {
  const operation: PreviewRun = { ...run, environment: "production", deploymentId: preview.id, autoPromote: true, expectedVersions: {next:"1.0.1"} };
  const staged = { ...preview, target: "production", readySubstate: "STAGED" };
  const calls: string[] = [];
  async function inspect(settings = project, events = logs, current = operation) {
    const read = api(staged, settings, events);
    return inspectDependencyBuild(scope, current, async (path, method, body) => {
      if (method === "POST") { calls.push(path); return {}; }
      return read(path, method, body);
    });
  }
  assert.equal((await inspect()).state, "building");
  assert.deepEqual(calls, ["/v10/projects/prj_test/promote/dpl_preview"]);
  assert.equal((await inspect(project, [])).state, "failed");
  assert.equal((await inspect(project, logs, {...operation, expectedVersions: {next:"1.0.2"}})).state, "failed");
  const expectedCatalog={manifest:"a".repeat(64),node:"24.24.0"};
  const fixed={...operation,expectedCatalog,expectedLockDigest:"1".repeat(64)};
  const proof=[...logs,{text:"VIGIE_NPM_MANIFEST "+expectedCatalog.manifest},{text:"VIGIE_NPM_NODE "+expectedCatalog.node}];
  for (const events of [logs,[...proof,logs[0]],proof.slice(0,-1),proof.slice(1)])
    assert.equal((await inspect(project,events,fixed)).state,"failed");
  for (const diff of [{expectedLockDigest:"2".repeat(64)},{expectedCatalog:{...expectedCatalog,node:"24.25.0"}},
    {expectedCatalog:{...expectedCatalog,manifest:"c".repeat(64)}}])
    assert.equal((await inspect(project,proof,{...fixed,...diff})).state,"failed");
  assert.equal(calls.length,1);
  assert.equal((await inspect(project,proof,fixed)).state,"building");
  assert.equal((await inspect({...project, targets: {production: {id:"dpl_other"}}})).state, "failed");
  assert.equal(calls.length, 2);
});

test("La promotion partielle exige le reçu de réduction unique et une dernière vérification du bilan",async()=>{
  const digest="e".repeat(64),manifest="f".repeat(64),node="24.24.0",lockDigest="1".repeat(64);
  const staged={...preview,target:"production",readySubstate:"STAGED"};
  const operation:PreviewRun={...run,environment:"production",deploymentId:preview.id,autoPromote:true,
    expectedLockDigest:lockDigest,expectedCatalog:{manifest,node},expectedVersions:{next:"1.0.1"},
    catalogReview:{digest,reduction:{initial:2,remaining:[],baselineLock:"a".repeat(64),before:"b".repeat(64)},
      approval:{projectId:"id",targetId:"t",requestId:run.requestId,assessment:"a",confirmed:true,deployment:"dpl_example",lockDigest}}};
  const events=[...logs,{text:"VIGIE_NPM_MANIFEST "+manifest},{text:"VIGIE_NPM_NODE "+node},{text:"VIGIE_NPM_REDUCTION "+digest}];
  let promotions=0;
  const inspect=(rows:typeof logs,review?:()=>Promise<boolean>)=>inspectDependencyBuild(scope,operation,async(path,method)=>{
    if(method==="POST"){promotions++;return {};}
    return api(staged,project,rows)(path);
  },fetch,review);
  for(const rows of [events.slice(0,-1),[...events,events.at(-1)!],[...events.slice(0,-1),{text:"VIGIE_NPM_REDUCTION "+manifest}]])
    assert.equal((await inspect(rows,async()=>true)).state,"failed");
  assert.equal((await inspect(events)).state,"failed");
  assert.equal((await inspect(events,async()=>false)).state,"failed");
  assert.equal(promotions,0);
  assert.equal((await inspect(events,async()=>true)).state,"building");
  assert.equal(promotions,1);
});

test("3dquote contrôle Auth et Quote avant la promotion et après la bascule", async () => {
  const projectScope = { ...scope, vigieProjectId: "084da146-2516-4842-a5a5-bb3a73330097" };
  const operation: PreviewRun = { ...run, environment: "production", deploymentId: preview.id, autoPromote: true };
  let promotions = 0;
  let badAuth = true;
  let badSql = false;
  const origin = "https://diwdziaptxrnsxxmlbqt.supabase.co";
  const http: typeof fetch = async (input, init) => {
    const url = String(input);
    if (url.endsWith("/login")) return new Response('<input type="password"><script src="/_next/static/login.js"></script>');
    if (url.endsWith("/login.js")) return new Response(JSON.stringify([origin, "sb_publishable_test"]));
    if (url === origin + "/auth/v1/token?grant_type=password") {
      assert.equal(init?.method, "POST");
      return Response.json({ error_code: badAuth ? "unexpected_failure" : "invalid_credentials" }, { status: 400 });
    }
    assert.equal(url, origin + "/rest/v1/Quote?select=id&limit=0");
    return Response.json([], { status: badSql ? 503 : 200 });
  };
  function inspect(current: PreviewRun, promoted = false) {
    const settings = { ...project, targets: { production: { id: promoted ? preview.id : base.id } } };
    const read = api({ ...preview, target: "production", readySubstate: promoted ? "PROMOTED" : "STAGED" }, settings);
    return inspectDependencyBuild(projectScope, current, async (path, method, body) => {
      if (method === "POST") { promotions++; return {}; }
      return read(path, method, body);
    }, http);
  }
  const blocked = await inspect(operation);
  assert.equal(blocked.state, "failed");
  assert.equal(blocked.stopPhase,"before");
  assert.equal(blocked.productionObservation?.id,base.id);
  assert.equal(promotions, 0);
  badAuth = false;
  const pending = await inspect(operation);
  assert.equal(pending.state, "building");
  assert.equal(promotions, 1);
  badSql = true;
  const failed = await inspect(pending, true);
  assert.equal(failed.state, "failed");
  assert.equal(failed.databaseChecks?.at(-1)?.scope, preview.id);
  assert.equal(failed.stopPhase,"after");
  assert.equal(failed.productionObservation?.id,preview.id);
  badSql = false;
  const confirmed = await inspect(pending, true);
  assert.equal(confirmed.state, "ready");
  assert.deepEqual(confirmed.databaseChecks?.map(c => [c.phase,c.status]), [["before","passed"],["after","passed"]]);
  assert.equal(promotions, 1);
});

test("Une collecte du verrou ne peut ni compiler le site ni lui assigner le domaine", async () => {
  await submitProductionBuild(scope,{name:"app",repoId:12},"bundle","probe",async (_path,_method,payload:any) => {
    assert.equal(payload.autoAssignCustomDomains,false);
    assert.equal(payload.target,undefined);
    assert.match(payload.projectSettings.installCommand,/preview/);
    assert.equal(payload.meta.vigieDependencyMode,"browser-input");
    assert.equal(payload.projectSettings.buildCommand,"exit 1");
    assert.equal(payload.build.env.VIGIE_BROWSER_INPUTS_ONLY,"1");
    return {id:"dpl_probe"};
  },undefined,undefined,undefined,false,undefined,true);
  const collection={...preview,target:"production",meta:{...preview.meta,vigieDependencyMode:"browser-input"}};
  const inspected=await inspectDependencyBuild(scope,{...run,environment:"production",autoPromote:true},api(collection));
  assert.equal(inspected.state,"failed");
  assert.match(inspected.message,/identité/);
});
