import assert from "node:assert/strict";
import test from "node:test";
import { backupHistory, catalogProjects, matchesSearch, sourceLabel } from "../src/components/backup-catalog";
import type { BackupGroup } from "../src/lib/backups";
import { requestBackup } from "../src/lib/manual-backup";
import { createProjectSchema } from "../src/lib/validation";

test("Le catalogue réunit les fichiers et la base du projet pour chaque collecte", () => {
  const project = { ...createProjectSchema.parse({name: "Prévention", url: "https://sante.test", client: "Atelier"}), id: "p", createdAt: "", updatedAt: "", reviewedAt: null };
  const slot = "2026-12-07";
  const source = (id: string): BackupGroup => ({id, projectId: project.id, projectName: project.name,
    latestAttempt: { slot, state: "ready" }, backups: [{id, slot, createdAt: slot + "T18:00:00Z"}]});
  const files = source("vercel:prj_test");
  const db = source("vercel:prj_test:postgres");
  db.latestAttempt = {slot: "2026-12-08T12:15:00.000Z", state: "failed"};
  const entries = catalogProjects([files, db, {...files, id:"o2switch:unlinked", projectId:null, projectName:"orphelin.test"}],
    [project, {...project, id:"empty", name:"Sans archive"}]);
  const entry = entries.find(item => item.id === "p")!;
  assert.equal(entries.length, 3);
  assert.equal(entry.sources.length, 2);
  assert.ok(matchesSearch(entry, "prevention ATELIER"));
  assert.ok(matchesSearch(entry, "sante.test postgres"));
  assert.ok(!matchesSearch(entry, "autre"));
  const [failed, week] = backupHistory(entry.sources);
  assert.equal(failed[1][0].copy, undefined);
  assert.deepEqual(week[1].map(row => sourceLabel(row.source)), ["Site Vercel", "Base PostgreSQL"]);
});

test("Le déclencheur transmet uniquement le périmètre choisi et un créneau neuf", async t => {
  t.mock.method(globalThis, "fetch", async () => { throw Error("Unexpected network request"); });
  const oldRepo = process.env.VIGIE_UPDATES_RUNNER_REPOSITORY;
  const oldKey = process.env.VIGIE_UPDATES_GITHUB_TOKEN_FIXTURE;
  process.env.VIGIE_UPDATES_RUNNER_REPOSITORY = "fixture/backup";
  process.env.VIGIE_UPDATES_GITHUB_TOKEN_FIXTURE = "test";
  try {
    let calls = 0;
    const transport: typeof fetch = async (url, options) => {
      calls++;
      assert.match(String(url), /fixture\/backup\/actions\/workflows\/vigie-manual-backups.yml\/dispatches$/);
      assert.equal(options?.method, "POST");
      const {ref, inputs} = JSON.parse(String(options?.body));
      assert.equal(ref, "main");
      assert.deepEqual(inputs, {scope:"vercel", site:"prj_demo", slot: new Date(inputs.slot).toISOString()});
      return new Response(null, {status:204});
    };
    const receipt = await requestBackup({scope:"vercel", site:"prj_demo"}, transport);
    assert.ok(receipt.workflowUrl.startsWith("https://github.com/fixture/backup/"));
    await assert.rejects(requestBackup({scope:"all", site:"unexpected"}, transport));
    assert.equal(calls, 1);
  } finally {
    if (oldRepo === undefined) delete process.env.VIGIE_UPDATES_RUNNER_REPOSITORY;
    else process.env.VIGIE_UPDATES_RUNNER_REPOSITORY = oldRepo;
    if (oldKey === undefined) delete process.env.VIGIE_UPDATES_GITHUB_TOKEN_FIXTURE;
    else process.env.VIGIE_UPDATES_GITHUB_TOKEN_FIXTURE = oldKey;
  }
});
