import { incidentReport, incidentEvidence, assessmentCounts } from "./incident-history";
import { readAutomaticControlSchedules } from "./automatic-control-storage";
import { incidentWatch } from "./incident-watch";
import { assessmentInterval } from "./updates/assessment";
import { recoverLegacyIncidents } from "./incident-receipts";
import { ApiError } from "./http";
import { z } from "zod";
import { activityDetail, database, readActivity, requireProject, visibleActivity } from "./db";
import { activityCategories, activityKinds, activityViews, assessmentChangeActivity, automaticControlActivity, inventoryActivity, repeatableActivityFailures } from "./activity-model";
import { isPostgres } from "./storage";
import { updateStorage } from "./updates/storage";
import type { Workspace } from "./types";

const filtersSchema = z.object({
  query: z.string().trim().max(300).default(""),
  projectId: z.string().uuid().optional(),
  kind: z.enum(activityKinds).optional(),
  since: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  page: z.coerce.number().int().min(0).max(40_000).default(0),
  view: z.enum(activityViews).optional(),
  incidentState: z.enum(["open", "unverified", "recovered", "delayed", "blocked", "partial", "checked", "unknown", "relapsed"]).optional(),
});
const pageSize = 25;
const actionCode = "json_extract(data,'$.action')";
const action = `LOWER(${actionCode})`;
const createdAt = "json_extract(data,'$.createdAt')";
const collectionKey = `COALESCE(
  CASE WHEN ${actionCode}='${inventoryActivity}' THEN 'collection:' || NULLIF(json_extract(data,'$.collectionId'),'') END,
  'event:' || id
)`;

function serviceRecovery() {
  const recovery = "json_extract(recovered.data,'$.detail')";
  const failure = "json_extract(activity.data,'$.detail')";
  const recoveredSubject = (start: string, end: string, before: string, after: string) => {
    const name = `SUBSTR(${recovery}, ${start.length + 1}, LENGTH(${recovery}) - ${start.length + end.length})`;
    const prefix = `('${before}' || ${name} || '${after}')`;
    return `(CASE WHEN LENGTH(${recovery}) > ${start.length + end.length}
      AND SUBSTR(${recovery}, 1, ${start.length}) = '${start}'
      AND SUBSTR(${recovery}, LENGTH(${recovery}) - ${end.length - 1}) = '${end}'
      THEN SUBSTR(${failure}, 1, LENGTH(${prefix})) = ${prefix} ELSE FALSE END)`;
  };
  const matchingService = [
    ["Contrôle rétabli sur ", "."],
    ["Sources de ", " à nouveau lisibles. Analyse de sécurité limitée."],
  ].map(([start, end]) => recoveredSubject(start, end, "Contrôle impossible sur ", " : ")).join(" OR ");
  const domain = `SUBSTR(${failure}, LENGTH('Collecte impossible sur ') + 1,
    ${isPostgres() ? "STRPOS" : "INSTR"}(${failure}, ' : ') - LENGTH('Collecte impossible sur ') - 1)`;
  // Match the exact subject, including legacy recovery messages. A later
  // success on another site of the same project cannot close this incident.
  return `(SELECT MIN(json_extract(recovered.data,'$.createdAt')) FROM activity recovered WHERE recovered.workspace=activity.workspace
    AND (recovered.project_id=activity.project_id OR (recovered.project_id IS NULL AND activity.project_id IS NULL))
    AND json_extract(recovered.data,'$.createdAt')>json_extract(activity.data,'$.createdAt')
    AND CASE json_extract(activity.data,'$.action')
      WHEN 'hosting.control_failed' THEN json_extract(recovered.data,'$.action')='hosting.control_recovered' AND (${matchingService})
      WHEN 'hosting.inventory_failed' THEN CASE WHEN ${failure} LIKE 'Collecte impossible sur % : %' THEN
        json_extract(recovered.data,'$.action')='hosting.inventory_recovered' AND (
          ${recovery}='Inventaire WordPress rétabli sur ' || ${domain} || '.' OR
          SUBSTR(${recovery},1,LENGTH('Inventaire WordPress relevé sur ' || ${domain} || ' : '))='Inventaire WordPress relevé sur ' || ${domain} || ' : '
        ) ELSE FALSE END
      WHEN 'hosting.failed' THEN
        json_extract(recovered.data,'$.action')='hosting.control_recovered' AND
        ${recoveredSubject("Découverte o2switch rétablie sur ", ".", "Connexion « ", " » refusée ou indisponible (")}
      ELSE FALSE END
  )`;
}

function unresolvedServiceControl() {
  return `(${actionCode} NOT IN ('hosting.control_failed','hosting.inventory_failed','hosting.failed') OR ${serviceRecovery()} IS NULL)`;
}

function incidentEntryKey() {
  const postgres = isPostgres();
  const day = postgres ? `to_char(CAST(${createdAt} AS timestamptz) AT TIME ZONE 'Europe/Paris', 'YYYY-MM-DD')` : `activity_paris_day(${createdAt})`;
  const detail = `CASE WHEN ${actionCode} <> '${automaticControlActivity}' THEN ${activityDetail} END`;
  const key = postgres
    ? `CAST(jsonb_build_array(${day}, ${actionCode}, project_id, ${detail}) AS text)`
    : `json_array(${day}, ${actionCode}, project_id, ${detail})`;
  const repeatable = [automaticControlActivity, ...repeatableActivityFailures].map(action => `'${action}'`).join(", ");
  return `CASE WHEN ${actionCode} IN (${repeatable}) THEN ${key} ELSE 'event:' || id END`;
}

async function activitySelection(filters: z.infer<typeof filtersSchema>, workspace: Workspace) {
  const where = ["workspace=?", visibleActivity], args: string[] = [workspace];
  if (filters.projectId) { await requireProject(filters.projectId, workspace); where.push("project_id=?"); args.push(filters.projectId); }
  if (filters.view === "focus" || filters.view === "incidents") {
    if (filters.view === "focus") where.push("json_extract(data,'$.focusClearedAt') IS NULL");
    where.push(`(
      ${action} = '${assessmentChangeActivity}'
      OR ${action} LIKE '%.failed'
      OR ${action} LIKE '%!_failed' ESCAPE '!'
      OR REPLACE(${action}, 'É', 'é') LIKE '%échec%'
      OR (${action} = '${automaticControlActivity}'
        AND ${activityDetail} LIKE '%, % échec(s), %'
        AND ${activityDetail} NOT LIKE '%, 0 échec(s), %')
    )`);
    if (filters.view === "focus") where.push(unresolvedServiceControl());
    if (filters.view === "focus" && workspace === "live") {
      await updateStorage();
      // Link legacy failures to their own run using the original message and
      // timestamps. A partial retry or a day with no eligible service cannot
      // resolve a failure for a different set of targets.
      where.push(`(${actionCode} <> 'updates.assessment_failed' OR NOT EXISTS (
        SELECT 1 FROM update_runs failed
        JOIN update_runs retry ON retry.project_id=failed.project_id
        WHERE failed.project_id=activity.project_id AND failed.stage='failed' AND retry.stage='completed'
          AND json_extract(failed.data,'$.purpose')='assessment'
          AND json_extract(retry.data,'$.purpose')='assessment'
          AND json_extract(failed.data,'$.message')=json_extract(activity.data,'$.detail')
          AND json_extract(activity.data,'$.createdAt') BETWEEN json_extract(failed.data,'$.createdAt') AND json_extract(failed.data,'$.updatedAt')
          AND json_extract(retry.data,'$.createdAt')>json_extract(failed.data,'$.updatedAt')
          AND json_extract(retry.data,'$.targets')=json_extract(failed.data,'$.targets')
          AND json_extract(retry.data,'$.targets')<>'[]'
          AND json_extract(retry.data,'$.results')<>'[]'
      ))`);
    }
  }
  if (filters.query) {
    const text = ["json_extract(data,'$.projectName')", activityDetail, "json_extract(data,'$.actorName')", "json_extract(data,'$.action')"]
      .map(value => `COALESCE(${value},'')`).join(" || ' ' || ");
    where.push(`LOWER(${text}) LIKE ? ESCAPE '\\'`);
    args.push("%" + filters.query.toLowerCase().replace(/[\\%_]/g, "\\$&") + "%");
  }
  if (filters.kind) {
    const cases = Object.entries(activityCategories).filter(([, words]) => words.length).map(([category, words]) => `WHEN ${words.map(word => `${action} LIKE '%${word}%'`).join(" OR ")} THEN '${category}'`).join(" ");
    where.push(`(CASE ${cases} ELSE 'Modifications' END)=?`); args.push(filters.kind);
  }
  if (filters.since) {
    const date = new Date(filters.since + "T00:00:00.000Z");
    if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== filters.since) throw new ApiError("Date de filtre invalide.");
    const hour = Number(new Intl.DateTimeFormat("en", { timeZone: "Europe/Paris", hour: "2-digit", hourCycle: "h23" }).format(date));
    where.push(`${createdAt}>=?`); args.push(new Date(date.getTime() - hour * 3_600_000).toISOString());
  }
  return { clause: where.join(" AND "), args };
}

const clearSchema = filtersSchema.omit({ page: true, view: true, incidentState: true }).extend({ seenAt: z.iso.datetime() }).strict();

export async function clearActivityFocus(raw: unknown, workspace: Workspace) {
  const { seenAt, ...filters } = clearSchema.parse(raw);
  const { clause, args } = await activitySelection({ ...filters, view: "focus", page: 0 }, workspace);
  const postgres = isPostgres();
  const updated = postgres
    ? "CAST(data::jsonb || jsonb_build_object('focusClearedAt', CAST(? AS text)) AS text)"
    : "json_set(data,'$.focusClearedAt',?)";
  const before = postgres ? `CAST(${createdAt} AS timestamptz) < CAST(? AS timestamptz)` : `julianday(${createdAt}) < julianday(?)`;
  const result = await database().prepare(`UPDATE activity SET data=${updated} WHERE ${clause} AND ${before}`)
    .run(seenAt, ...args, seenAt);
  return { cleared: result.changes };
}

export async function activityPage(raw: unknown, workspace: Workspace) {
  const seenAt = new Date().toISOString();
  const filters = filtersSchema.parse(raw);
  const { clause, args } = await activitySelection(filters, workspace);
  if (filters.view === "incidents") {
    const [rows, runs] = await Promise.all([
      database().prepare(`SELECT data, ${activityDetail} AS detail,
        CASE WHEN ${actionCode} IN ('hosting.control_failed','hosting.inventory_failed','hosting.failed') THEN ${serviceRecovery()}
          WHEN json_extract(data,'$.targetId') IS NOT NULL AND ${actionCode} IN ('updates.vercel.failed','updates.source.failed','vercel.preview.failed') THEN
            (SELECT MIN(json_extract(ok.data,'$.createdAt')) FROM activity ok
             WHERE ok.workspace=activity.workspace AND ok.project_id=activity.project_id
               AND json_extract(ok.data,'$.targetId')=json_extract(activity.data,'$.targetId')
               AND json_extract(ok.data,'$.createdAt')>json_extract(activity.data,'$.createdAt')
               AND json_extract(ok.data,'$.detail') <> 'Verrou identique à la production. Aucune publication nécessaire.'
               AND json_extract(ok.data,'$.action')=CASE WHEN json_extract(activity.data,'$.action')='vercel.preview.failed'
                 THEN 'vercel.preview.ready' ELSE 'updates.vercel.ready' END)
        END AS recovery FROM activity WHERE ${clause} ORDER BY ${createdAt} DESC,id DESC`)
        .all(...args) as Promise<Parameters<typeof incidentReport>[0]>,
      incidentEvidence(workspace, filters.projectId),
    ]);
    if (workspace === "live") await recoverLegacyIncidents(rows, filters.projectId);
    const showPeriods = workspace === "live" && !filters.since && !filters.query && !filters.kind && !filters.incidentState;
    const deferrals = showPeriods ? await database().prepare(`SELECT json_extract(data,'$.createdAt') AS created_at FROM activity
      WHERE workspace='live' AND json_extract(data,'$.action')='updates.assessment_deferred'
      AND json_extract(data,'$.createdAt')>=? ${filters.projectId ? "AND project_id=?" : ""}`).all(
        new Date(Date.parse(seenAt) - 30 * 86_400_000).toISOString(), ...(filters.projectId ? [filters.projectId] : []),
      ) as {created_at:string}[] : undefined;
    const now = Date.parse(seenAt);
    const targets = runs.filter(r => r.purpose === "assessment" && now - Date.parse(r.updatedAt) < assessmentInterval).flatMap(r => r.targets);
    const controls = await readAutomaticControlSchedules([...new Set(targets)]);
    const watch = showPeriods ? await incidentWatch(runs, controls, now, filters.projectId) : undefined;
    const { groups, periods } = incidentReport(rows, runs, now, deferrals?.map(row => row.created_at), controls);
    const selected = !filters.incidentState ? groups : groups.filter(({ incident }) =>
      filters.incidentState === "delayed" ? incident?.delayed :
      filters.incidentState === "relapsed" ? !!incident?.relapses :
      incident?.state === filters.incidentState || incident?.followUp?.status === filters.incidentState);
    const total = selected.length;
    const page = Math.min(filters.page, Math.max(0, Math.ceil(total / pageSize) - 1));
    const counts = { recovered: 0, open: 0, unverified: 0, delayed: 0 };
    const followUps = { blocked: 0, partial: 0, checked: 0, unknown: 0, relapsed: 0 };
    for (const { incident } of groups) {
      if (incident?.followUp) followUps[incident.followUp.status]++;
      if (incident?.relapses) followUps.relapsed++;
      counts[incident!.state]++;
      if (incident!.delayed) counts.delayed++;
    }
    const assessments = workspace === "live" && !filters.query && !filters.kind && !filters.incidentState
      ? assessmentCounts(runs, filters.since ? args.at(-1) : undefined) : undefined;
    return { items: selected.slice(page * pageSize, (page + 1) * pageSize), total, page, pageSize, seenAt, counts, assessments, periods, followUps, watch };
  }
  const entryKey = filters.view === "focus" ? incidentEntryKey() : filters.view === "complete" ? collectionKey : null;
  const db = database();
  const count = await db.prepare(`SELECT COUNT(${entryKey ? `DISTINCT ${entryKey}` : "*"}) AS total FROM activity WHERE ${clause}`)
    .get(...args) as { total: string | number };
  const total = Number(count.total);
  const page = Math.min(filters.page, Math.max(0, Math.ceil(total / pageSize) - 1));
  // Apply filters first, then paginate entries so each group stays on one page.
  const pageSql = entryKey ? `
    WITH filtered AS (
      SELECT id, data, ${activityDetail} AS detail, ${createdAt} AS created_at, ${entryKey} AS entry_key
      FROM activity WHERE ${clause}
    ), entries AS (
      SELECT entry_key, MAX(created_at) AS latest_at FROM filtered
      GROUP BY entry_key ORDER BY latest_at DESC, entry_key DESC LIMIT ? OFFSET ?
    )
    SELECT filtered.data, filtered.detail FROM entries JOIN filtered USING (entry_key)
    ORDER BY entries.latest_at DESC, entries.entry_key DESC, filtered.created_at DESC, filtered.id DESC
  ` : `
    SELECT data, ${activityDetail} AS detail FROM activity WHERE ${clause}
    ORDER BY ${createdAt} DESC, id DESC LIMIT ? OFFSET ?
  `;
  const rows = await db.prepare(pageSql).all(...args, pageSize, page * pageSize) as Parameters<typeof readActivity>[0][];
  return { items: rows.map(readActivity), total, page, pageSize, seenAt };
}
