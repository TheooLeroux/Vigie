import { authFixture } from "./auth-fixture";
import { test } from "node:test";
import { randomBytes } from "node:crypto";
import assert from "node:assert/strict";
import { DELETE, GET, POST } from "../src/app/api/[...path]/route";
import { createProject, list } from "../src/lib/db";
import { hostingStorage } from "../src/lib/hosting-storage";
import { activeDatabaseLinkTargets } from "../src/lib/project-databases";
import { databaseTargets } from "../src/lib/project-database-catalog";
import { createProjectSchema } from "../src/lib/validation";
import { applyVercelSnapshot, saveVercelConnection } from "../src/lib/vercel";
import type { Project } from "../src/lib/types";

process.env.VIGIE_DB_PATH = ":memory:";

async function call(method: "GET" | "POST" | "DELETE", path: string, input?: unknown) {
  const { cookie } = await authFixture();
  const request = new Request(`http://127.0.0.1:3001/api/${path}`, {
    method, headers: { cookie, origin: "http://127.0.0.1:3001", "content-type": "application/json" },
    body: input ? JSON.stringify(input) : undefined,
  });
  return { GET, POST, DELETE }[method](request, { params: Promise.resolve({ path: path.split("/") }) });
}

test("Une fiche affiche plusieurs bases, réutilise le relevé d’une base suivie et retire uniquement ses propres liens", async () => {
  const [project, other] = await Promise.all(["Site hébergé", "Autre site"].map(name => createProject("live", createProjectSchema.parse({ name }))));
  const path = `projects/${project.id}/databases`;
  const target = databaseTargets.find(candidate => candidate.provider === "supabase")!;
  const catalog = await hostingStorage();
  const report = { checkedAt: "2026-12-10T12:00:00.000Z" };
  await catalog.prepare("INSERT INTO wordpress_catalog VALUES (?,?,?)").run(target.cacheKey, JSON.stringify(report), "2099-01-01");

  const options = await (await call("GET", path)).json();
  assert.ok(options.some((option: { id: string }) => option.id === target.id));
  assert.equal((await call("POST", path, { kind: "monitored", targetId: "unknown" })).status, 404);
  const input = { kind: "monitored", targetId: target.id };
  assert.deepEqual(await (await call("POST", path, input)).json(), { added: true });
  assert.deepEqual(await (await call("POST", path, input)).json(), { added: false });
  assert.equal((await call("POST", path, { kind: "new", provider: "postgres", name: "Base métier", reference: "base-prod" })).status, 200);
  assert.equal((await call("POST", path, { kind: "new", provider: "postgres", name: "Base test", reference: "postgres://user:pass@example.org" })).status, 400);
  const { databaseBlocks } = await (await call("GET", `projects/${project.id}`)).json();
  assert.equal(databaseBlocks.length, 2);
  assert.deepEqual(databaseBlocks[0].report, report);
  assert.equal(databaseBlocks[1].monitored, false);
  assert.ok((await activeDatabaseLinkTargets()).has(target.id));
  assert.deepEqual(await (await call("DELETE", `projects/${other.id}/databases/${databaseBlocks[0].linkId}`)).json(), { removed: false });
  assert.deepEqual(await (await call("DELETE", `${path}/${databaseBlocks[0].linkId}`)).json(), { removed: true });
  assert.ok(!(await activeDatabaseLinkTargets()).has(target.id));
  assert.equal((await catalog.prepare("SELECT count(*) AS n FROM wordpress_catalog WHERE cache_key=?").get(target.cacheKey) as { n: number }).n, 1);
});

test("L’ajout rattache la base avant de demander la première collecte et expose son relevé sur la fiche", async t => {
  const settings = { VIGIE_CONNECTOR_ENCRYPTION_KEY: randomBytes(32).toString("hex"),
    VIGIE_UPDATES_RUNNER_REPOSITORY: "Example/Vigie", VIGIE_UPDATES_GITHUB_TOKEN_EXAMPLE: "test-only" };
  for (const [key, value] of Object.entries(settings)) {
    const previous = process.env[key];
    process.env[key] = value;
    t.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; });
  }
  const teamId = "team_VerificationAjout";
  const connection = await saveVercelConnection({ name: "Vérification ajout", teamId, secret: "fixture-vercel" });
  const id = "prj_DetectedSite";
  await applyVercelSnapshot(connection.id, [{
    id, name: "site-detecte", teamId, teamSlug: teamId, teamName: "Fixture", framework: "nextjs", nodeBranch: "24.x",
    rootDirectory: null, repository: null, productionBranch: "main", production: null, latest: null, excluded: false,
    clientSuggestion: null, domains: [{ name: "pending.example.test", verified: true, redirect: null, environment: "production" }],
  }]);
  // Use a target without the cached report from the previous test.
  const target = databaseTargets.filter(candidate => candidate.provider === "supabase")[1];
  const options = await (await call("GET", "projects/database-options")).json();
  assert.ok(options.some((option: { id: string }) => option.id === target.id));
  const path = `vercel/${connection.id}/projects/${id}/create`;
  const invalid = await call("POST", path, { database: { kind: "monitored", targetId: "unknown" } });
  assert.equal(invalid.status, 404);
  const detected = await (await call("GET", "vercel")).json();
  assert.equal(detected.projects.find((project: { id: string }) => project.id === id).projectId, null);
  assert.ok(!(await list<Project>("projects", "live")).some(project => project.name === "site-detecte"));

  const dispatch = t.mock.method(globalThis, "fetch", async (url: string, options: RequestInit) => {
    assert.equal(url, "https://api.github.com/repos/Example/Vigie/actions/workflows/vigie-wordpress-agents.yml/dispatches");
    assert.deepEqual(JSON.parse(String(options.body)), { ref: "main", inputs: { security_only: true } });
    assert.ok((await activeDatabaseLinkTargets()).has(target.id));
    return new Response(null, { status: 204 });
  });
  const input = { database: { kind: "monitored", targetId: target.id } };
  const first = await (await call("POST", path, input)).json();
  assert.ok(first.projectId);
  assert.equal(first.collectionQueued, true);
  const projectPath = `projects/${first.projectId}`;
  const before = (await (await call("GET", projectPath)).json()).databaseBlocks;
  assert.equal(before.length, 1);
  assert.equal(before[0].id, target.id);
  assert.equal(before[0].report, null);

  const checkedAt = new Date().toISOString();
  const report = { checkedAt, runId: "42" };
  await (await hostingStorage()).prepare("INSERT INTO wordpress_catalog VALUES (?,?,?)")
    .run(target.cacheKey, JSON.stringify(report), "2099-01-01");
  const after = (await (await call("GET", projectPath)).json()).databaseBlocks;
  assert.equal(after.length, 1);
  assert.equal(after[0].linkId, before[0].linkId);
  assert.deepEqual(after[0].report, report);

  const again = await (await call("POST", path, input)).json();
  assert.equal(again.projectId, first.projectId);
  assert.equal(again.databaseAdded, false);
  assert.equal(again.collectionQueued, false);
  assert.equal(dispatch.mock.callCount(), 1);
});

test("Les anciens rattachements Convex sont exclus des fiches et des contrôles", async () => {
  const project = await createProject("live", createProjectSchema.parse({ name: "Ancien rattachement" }));
  const path = `projects/${project.id}/databases`;
  await call("GET", "projects/database-options");
  const retired = "convex:ancien-deploiement";
  await (await hostingStorage()).prepare(
    "INSERT INTO project_database_links(id,project_id,workspace,provider,label,identity,target_id) VALUES(?,?,?,?,?,?,?)",
  ).run("ancien-lien", project.id, "live", "convex", "Ancienne base", retired, retired);
  const detail = await (await call("GET", `projects/${project.id}`)).json();
  assert.deepEqual(detail.databaseBlocks, []);
  assert.equal((await activeDatabaseLinkTargets()).has(retired), false);
  assert.equal((await call("POST", path, { kind: "new", provider: "convex", name: "Base" })).ok, false);
});
