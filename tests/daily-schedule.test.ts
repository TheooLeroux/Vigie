import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { dispatchDailySchedule, dueDay, emptySchedule, readDailySchedule, saveDailySchedule, scheduledSite, claimDaily } from "../src/lib/daily-schedule";
import { database } from "../src/lib/storage";
import { dailySignature } from "../src/lib/daily-signature";
import { GET, POST } from "../src/app/api/maintenance/daily/route";

process.env.VIGIE_DB_PATH = ":memory:";
const id = randomUUID();
const setting = { enabled: true, time: "02:30", sites: [{ projectId: id, update: true, backup: false }], revision: "" };

test("créneaux parisiens, heure d’été, heure répétée et activation après le créneau", () => {
  const schedule = { ...setting, changedAt: "2026-03-01T06:00:00Z" };
  assert.equal(dueDay(schedule, new Date("2026-03-29T00:55:00Z")), null);
  assert.equal(dueDay(schedule, new Date("2026-03-29T01:00:00Z")), "2026-03-29");
  assert.equal(dueDay(schedule, new Date("2026-10-25T00:30:00Z")), "2026-10-25");
  assert.equal(dueDay(schedule, new Date("2026-10-25T01:30:00Z")), "2026-10-25");
  assert.equal(dueDay({ ...schedule, changedAt: "2026-12-10T12:00:00Z" }, new Date("2026-12-10T14:00:00Z")), null);
  assert.equal(dueDay({ ...schedule, sites: [] }, new Date("2026-12-10T14:00:00Z")), null);
});

test("désactivée par défaut, sélection persistante, pause et un seul départ concurrent par jour", async () => {
  const seen: string[] = [];
  const now = new Date();
  const slot = now.toISOString();
  const yesterday = new Date(now.getTime() - 86_400_000);
  const dispatch = async (s: typeof emptySchedule) => { seen.push(...s.sites.map(p => p.projectId)); };
  assert.deepEqual(await readDailySchedule(), emptySchedule);
  await dispatchDailySchedule(now, dispatch);
  assert.equal(seen.length, 0);
  await database().prepare("INSERT INTO projects(id,workspace,data) VALUES(?,'live',?)").run(id, JSON.stringify({ id, lifecycle: "active" }));
  await assert.rejects(saveDailySchedule({ ...setting, time: "25:00" }));
  await assert.rejects(saveDailySchedule({ ...setting, sites: [{ ...setting.sites[0], projectId: randomUUID() }] }));
  const schedule = await saveDailySchedule({ ...setting, time: "00:00" }, yesterday);
  await assert.rejects(saveDailySchedule(setting), /paramètres ont changé/);
  assert.deepEqual(await readDailySchedule(), schedule);
  await assert.rejects(dispatchDailySchedule(now, async () => { throw new Error("offline"); }), /offline/);
  await Promise.all([dispatchDailySchedule(now, dispatch), dispatchDailySchedule(now, dispatch)]);
  assert.deepEqual(seen, [id]);
  assert.deepEqual(await scheduledSite(slot, schedule.revision, id), setting.sites[0]);
  assert.equal(await scheduledSite(slot, schedule.revision, randomUUID()), undefined);
  const day = dueDay(schedule, now)!;
  assert.deepEqual((await Promise.all([claimDaily("prepare:" + id, day), claimDaily("prepare:" + id, day)])).sort(), [false, true]);
  const paused = await saveDailySchedule({ ...setting, enabled: false, revision: schedule.revision });
  assert.deepEqual(paused.sites, schedule.sites);
  assert.equal(await scheduledSite(slot, schedule.revision, id), undefined);
  await dispatchDailySchedule(new Date(now.getTime() + 86_400_000), dispatch);
  assert.deepEqual(seen, [id]);
});

test("le cron et chaque phase de maintenance exigent leur autorisation", async () => {
  process.env.BETTER_AUTH_URL = "http://localhost:3001";
  process.env.CRON_SECRET = "test-daily";
  process.env.VIGIE_CONNECTOR_ENCRYPTION_KEY = "11".repeat(32);
  const url = "http://localhost:3001/api/maintenance/daily";
  assert.equal((await GET(new Request(url))).status, 401);
  assert.equal((await GET(new Request(url, { headers: { authorization: "Bearer test-daily" } }))).status, 204);
  const slot = new Date().toISOString(), revision = randomUUID();
  const token = dailySignature(process.env.VIGIE_CONNECTOR_ENCRYPTION_KEY, "prepare", slot, revision, id);
  const call = (phase: string) => POST(new Request(url, { method: "POST",
    headers: { authorization: "Bearer " + token, "content-type": "application/json" },
    body: JSON.stringify({ phase, slot, revision, project: id }) }));
  assert.equal((await call("update")).status, 401);
  assert.deepEqual(await (await call("prepare")).json(), { proceed: false, backups: [] });
});
