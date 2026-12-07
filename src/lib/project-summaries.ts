import { savedPreviews } from "./updates/preview-service";
import { list } from "./db";
import { readProjectObservationBatch } from "./project-observation-batch";
import { summarizeProject, type ProjectSummary } from "./project-summary";
import type { Project } from "./types";

export async function projectSummaries(ids: string[], signal?: AbortSignal) {
  const summaries: Record<string, ProjectSummary> = {};
  if (signal?.aborted || !ids.length) return summaries;
  const requested = new Set(ids);
  const workspaceProjects = await list<Project>("projects", "live");
  const projects = workspaceProjects.filter(project => requested.has(project.id));
  if (signal?.aborted || !projects.length) return summaries;

  const batch = await readProjectObservationBatch(projects, workspaceProjects, signal);
  for (const project of projects) {
    const observation = batch.get(project.id);
    const detail = observation?.detail ?? null;
    try { summaries[project.id] = summarizeProject(project, detail, observation?.updates ?? null); }
    catch { summaries[project.id] = summarizeProject(project, detail, null); }
  }
  const idsWithPreviews = projects.filter(project => summaries[project.id]?.previews.length).map(project => project.id);
  for (const row of await savedPreviews(idsWithPreviews)) {
    const target = summaries[row.project_id]?.previews.find(p => p.connectionId === row.connection_id && p.remoteId === row.remote_id);
    if (target) target.run = JSON.parse(row.data);
  }
  return summaries;
}
