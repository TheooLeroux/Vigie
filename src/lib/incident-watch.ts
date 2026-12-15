import type { AutomaticControlSchedule } from "./automatic-control-state";
import type { Evidence } from "./incident-history";
import { controlInterval, observationIsFresh } from "./observation-freshness";
import { database } from "./storage";
import { assessmentInterval } from "./updates/assessment";
import { assessmentSilenceTimeout, updateProgressStatus } from "./updates/progress";
import { activeUpdateStages, type UpdateRun } from "./updates/types";

type Watch = { projectId: string; name: string; at?: string; issue: "queued" | "silent" | "stalled" | "stale" | "missing" | "control"; services?: number };
export type IncidentWatch = Watch[];

// Reuse the signals from the individual project even if no failure was logged.
// This read must never stop an installation or release locks.
export async function incidentWatch(runs: Evidence[], controls: Map<string, AutomaticControlSchedule>, now: number,
  projectId?: string): Promise<IncidentWatch> {
  const db = database();
  const projects = await db.prepare(`SELECT id, json_extract(data,'$.name') AS name,
    json_extract(data,'$.createdAt') AS created FROM projects WHERE workspace='live'
    AND json_extract(data,'$.lifecycle')='active' ${projectId ? "AND id=?" : ""}`)
    .all(...(projectId ? [projectId] : [])) as {id:string; name:string; created:string}[];
  const pending = await db.prepare(`SELECT project_id, stage, json_extract(data,'$.updatedAt') AS "updatedAt",
    json_extract(data,'$.lastProgressAt') AS "lastProgressAt",
    json_extract(data,'$.purpose') AS purpose FROM update_runs WHERE stage IN (${activeUpdateStages.map(()=>"?").join(",")})
    ${projectId ? "AND project_id=?" : ""}`).all(...activeUpdateStages,...(projectId ? [projectId] : [])) as (Pick<UpdateRun,"stage"|"updatedAt"|"lastProgressAt"|"purpose"> & {project_id:string})[];
  const watch: IncidentWatch = [];
  for (const project of projects) {
    const base = {projectId:project.id, name:project.name};
    const active = pending.filter(row => row.project_id === project.id);
    for (const run of active) {
      // A fleet job can wait for a runner while two others are processing.
      if (run.stage === "queued" && run.purpose === "assessment") {
        if (now - Date.parse(run.updatedAt) >= assessmentSilenceTimeout)
          watch.push({...base,issue:"queued",at:run.updatedAt});
        continue;
      }
      const progress = updateProgressStatus(run, now);
      if (progress.heartbeatMissing) watch.push({...base,issue:"silent",at:run.updatedAt});
      else if (progress.noConfirmedProgress) watch.push({...base,issue:"stalled",at:run.lastProgressAt});
    }
    const last = runs.findLast(r => r.projectId === project.id && r.purpose === "assessment");
    if (!active.some(row => row.purpose === "assessment")) {
      if (!last && now - Date.parse(project.created) >= assessmentInterval) watch.push({...base,issue:"missing"});
      if (last && !observationIsFresh(last.updatedAt,assessmentInterval,now)) watch.push({...base,issue:"stale",at:last.updatedAt});
    }
    if (!last || !observationIsFresh(last.updatedAt,assessmentInterval,now)) continue;
    const stale = [...new Set(last.targets)].filter(id => {
      const report = controls.get(id);
      return !report || report.error || !observationIsFresh(report.checkedAt,controlInterval,now);
    });
    if (stale.length) watch.push({...base,issue:"control",services:stale.length});
  }
  return watch.sort((a,b) => Number(b.issue === "silent") - Number(a.issue === "silent") || a.name.localeCompare(b.name,"fr"));
}
