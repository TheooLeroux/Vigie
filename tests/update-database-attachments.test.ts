import "./auth-fixture";
import test from "node:test";
import assert from "node:assert/strict";
import { Client } from "pg";
import { createProject } from "../src/lib/db";
import { addProjectDatabase } from "../src/lib/project-databases";
import { createProjectSchema } from "../src/lib/validation";
import { projectDatabaseCheck } from "../src/lib/updates/database-check";

test("Une mise à jour relit toutes les bases rattachées, même partagées, et conserve les échecs", async t => {
  const project = await createProject("live", createProjectSchema.parse({name: "Projet partagé"}));
  assert.equal(await projectDatabaseCheck(project.id, "before", "ancien"), undefined);
  await addProjectDatabase(project.id, "live", { kind: "monitored", targetId: "neon:hidden-queen-50171365" });
  await addProjectDatabase(project.id, "live", { kind: "monitored", targetId: "supabase:yaakyyvqcdsizchkiozq" });
  const statements: string[] = [];
  t.mock.method(Client.prototype, "connect", async () => {});
  t.mock.method(Client.prototype, "end", async () => {});
  t.mock.method(Client.prototype, "query", async (sql: string) => {
    statements.push(sql);
    return { rows: [{ ok: 1, name: "neondb" }] };
  });
  const key = "VIGIE_NEON_REPORTING_REBORN_PASSWORD";
  const old = process.env[key];
  process.env[key] = "test";
  t.after(() => { if (old === undefined) delete process.env[key]; else process.env[key] = old; });
  const healthy = () => Promise.resolve(Response.json({ success: true, db: "up", status: "healthy", timestamp: new Date().toISOString() }));
  const before = await projectDatabaseCheck(project.id, "before", "ancien", healthy);
  assert.equal(before?.status, "passed");
  assert.match(before!.message, /Reporting Reborn/);
  assert.match(before!.message, /NES App/);
  await addProjectDatabase(project.id, "live", { kind: "new", provider: "other", name: "Base déclarée" });
  assert.equal((await projectDatabaseCheck(project.id, "after", "nouveau", healthy))?.status, "warning");
  const failed = await projectDatabaseCheck(project.id, "after", "nouveau", async () => new Response(null, {status: 503}));
  assert.equal(failed?.status, "blocked");
  assert.match(failed!.message, /Reporting Reborn.*SELECT 1/);
  assert.match(failed!.message, /503/);
  assert.match(failed!.message, /Base déclarée/);
  assert.deepEqual(statements, Array(3).fill(["BEGIN READ ONLY", "SELECT 1 AS ok, current_database() AS name", "ROLLBACK"]).flat());
});
