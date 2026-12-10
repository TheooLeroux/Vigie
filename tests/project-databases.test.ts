import { authFixture } from "./auth-fixture";
import { test } from "node:test";
import assert from "node:assert/strict";
import { DELETE, GET, POST } from "../src/app/api/[...path]/route";
import { createProject } from "../src/lib/db";
import { hostingStorage } from "../src/lib/hosting-storage";
import { activeDatabaseLinkTargets } from "../src/lib/project-databases";
import { databaseTargets } from "../src/lib/project-database-catalog";
import { createProjectSchema } from "../src/lib/validation";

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
