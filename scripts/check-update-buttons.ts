import { list } from "../src/lib/db";
import type { Project } from "../src/lib/types";
import { readProjectObservationBatch } from "../src/lib/project-observation-batch";
import { postgresPool } from "../src/lib/storage";
import { previewTargets } from "../src/lib/updates/preview-targets";
import { allowsAutomaticMaintenance } from "../src/lib/updates/capabilities";
import { updatesEnabled } from "../src/lib/updates/service";

async function main() {
  const projects = await list<Project>("projects","live");
  const active = projects.filter(p => p.lifecycle === "active");
  const batch = await readProjectObservationBatch(active, projects);
  let ready = 0;
  for (const project of active) {
    const row = batch.get(project.id);
    if (!row?.updates) throw new Error("État des boutons absent pour " + project.name);
    const previews = previewTargets(project, row.detail, row.updates);
    const available = (updatesEnabled() && row.updates.targets.some(allowsAutomaticMaintenance)) || previews.some(p => !p.reason);
    if (available) ready++;
    else console.log(JSON.stringify({ project: project.name, reasons: row.updates.targets.map(t => [t.name,t.unavailable ?? t.capability?.reason]) }));
  }
  console.log(JSON.stringify({ active: active.length, ready, unavailable: active.length - ready }));
}
main().catch(e => { console.error(e.message); process.exitCode = 1; }).finally(() => postgresPool().end());
