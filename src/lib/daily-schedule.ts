import { randomUUID } from "node:crypto";
import { z } from "zod";
import { activityDay } from "./activity-model";
import { database, list } from "./db";
import { ApiError } from "./http";
import type { Project } from "./types";

export type DailySite = { projectId: string; backup: boolean; update: boolean };
export type DailySchedule = { enabled: boolean; time: string; sites: DailySite[]; revision: string; changedAt: string };
export const emptySchedule: DailySchedule = { enabled: false, time: "03:00", sites: [], revision: "", changedAt: "" };
const settingsKey = "daily-maintenance:settings";
const clock = new Intl.DateTimeFormat("fr-FR", { timeZone: "Europe/Paris", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
const selection = z.object({ projectId: z.uuid(), backup: z.boolean(), update: z.boolean() }).strict();
const schema = z.object({
  enabled: z.boolean(), time: z.string().regex(/^(?:[01]\d|2[0-3]):[0-5][05]$/, "Choisissez un créneau de cinq minutes."),
  sites: z.array(selection).max(256), revision: z.union([z.literal(""), z.uuid()]),
}).strict();

async function stored(key: string) {
  const row = await database().prepare("SELECT value FROM metadata WHERE key=?").get(key) as { value: string } | undefined;
  return row?.value;
}
export async function readDailySchedule(): Promise<DailySchedule> {
  const raw = await stored(settingsKey);
  return raw ? JSON.parse(raw) : emptySchedule;
}
export async function saveDailySchedule(input: unknown, now = new Date()) {
  const values = schema.parse(input);
  const sites = values.sites.filter(site => site.backup || site.update);
  const active = new Set((await list<Project>("projects", "live")).filter(p => p.lifecycle === "active").map(p => p.id));
  if (new Set(sites.map(p => p.projectId)).size !== sites.length || sites.some(p => !active.has(p.projectId)))
    throw new ApiError("La sélection doit contenir des sites actifs distincts.");
  const previous = await stored(settingsKey);
  if ((previous ? JSON.parse(previous).revision : "") !== values.revision)
    throw new ApiError("Les paramètres ont changé. Rechargez-les avant d’enregistrer.", 409);
  const schedule: DailySchedule = { ...values, sites, revision: randomUUID(), changedAt: now.toISOString() };
  const saved = await database().prepare(`INSERT INTO metadata(key,value) VALUES(?,?)
    ON CONFLICT(key) DO UPDATE SET value=excluded.value WHERE metadata.value=?`).run(settingsKey, JSON.stringify(schedule), previous ?? "");
  if (!saved.changes) throw new ApiError("Les paramètres ont changé. Rechargez-les avant d’enregistrer.", 409);
  return schedule;
}

export function dueDay(schedule: DailySchedule, now: Date) {
  const day = activityDay(now.toISOString());
  if (!schedule.enabled || !schedule.sites.length || clock.format(now) < schedule.time) return null;
  // Saving after today's slot arms the next day. A missing spring hour falls on the first later tick.
  if (activityDay(schedule.changedAt) === day && clock.format(new Date(schedule.changedAt)) >= schedule.time) return null;
  return day;
}

// One record per phase and project, including across duplicate dispatches or concurrent cron requests.
export async function claimDaily(key: string, day: string) {
  const result = await database().prepare(`INSERT INTO metadata(key,value) VALUES(?,?)
    ON CONFLICT(key) DO UPDATE SET value=excluded.value WHERE metadata.value<excluded.value`)
    .run("daily-maintenance:" + key, day);
  return !!result.changes;
}

export async function dispatchDailySchedule(now: Date, dispatch: (schedule: DailySchedule, slot: string) => Promise<void>) {
  const settings = await readDailySchedule();
  const day = dueDay(settings, now);
  if (!day || !await claimDaily("dispatch", day)) return;
  try { await dispatch(settings, now.toISOString()); }
  catch (error) {
    await database().prepare("DELETE FROM metadata WHERE key=? AND value=?").run("daily-maintenance:dispatch", day);
    throw error;
  }
}

export async function scheduledSite(slot: string, revision: string, projectId: string) {
  const settings = await readDailySchedule();
  if (!settings.enabled || settings.revision !== revision || Date.now() - Date.parse(slot) >= 24 * 60 * 60_000 || Date.parse(slot) > Date.now()) return;
  const day = dueDay(settings, new Date(slot));
  if (!day || await stored("daily-maintenance:dispatch") !== day) return;
  const site = settings.sites.find(p => p.projectId === projectId);
  if (!site) return;
  const row = await database().prepare("SELECT data FROM projects WHERE workspace='live' AND id=?").get(projectId) as { data: string } | undefined;
  if (row && (JSON.parse(row.data) as Project).lifecycle === "active") return site;
}
