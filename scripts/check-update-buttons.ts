import { list } from "../src/lib/db";
import type { Project } from "../src/lib/types";
import { readProjectObservationBatch } from "../src/lib/project-observation-batch";
import { postgresPool } from "../src/lib/storage";
import { applySourceBlocks, previewTargets } from "../src/lib/updates/preview-targets";
import { savedPreviews } from "../src/lib/updates/preview-service";
import { projectUpdateActions } from "../src/lib/updates/project-actions";

async function main() {
  const projects = await list<Project>("projects","live");
  const active = projects.filter(p => p.lifecycle === "active");
  const batch = await readProjectObservationBatch(active, projects);
  const saved = await savedPreviews(active.map(p => p.id));
  let ready = 0;
  for (const project of active) {
    const row = batch.get(project.id);
    if (!row?.updates) throw new Error("État des boutons absent pour " + project.name);
    applySourceBlocks(row.updates.targets, row.detail.vercel ?? [], saved.filter(r => r.project_id === project.id));
    const previews = previewTargets(project, row.detail, row.updates);
    const { hosted, regular, reasons } = projectUpdateActions({ ...row.updates, previews });
    if (hosted.length || regular.length) ready++;
    else console.log(JSON.stringify({ project: project.name, reasons: row.updates.targets.map(t => [t.name, reasons.get(t.id)]) }));
  }
  console.log(JSON.stringify({ active: active.length, ready, unavailable: active.length - ready }));
}
main().catch(e => { console.error(e.message); process.exitCode = 1; }).finally(() => postgresPool().end());
