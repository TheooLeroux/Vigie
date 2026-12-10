import { list } from "../src/lib/db";
import { projectHostingInstallationsByProject } from "../src/lib/hosting-discovery";
import { projectDatabaseAttachments } from "../src/lib/project-databases";
import { postgresPool } from "../src/lib/storage";
import type { Project } from "../src/lib/types";
import { projectDatabaseCheck } from "../src/lib/updates/database-check";

async function main() {
  const projects = (await list<Project>("projects", "live")).filter(p => p.lifecycle === "active");
  const sites = await projectHostingInstallationsByProject(new Set(projects.map(p => p.id)), projects, false);
  const targets: { project: Project; siteId?: string }[] = [];
  for (const project of projects) {
    const wordpress = (sites.get(project.id) ?? []).filter(site => site.kind === "wordpress" &&
      site.suggestedEnvironment === "production" && !site.ignored && !site.missingSince);
    if (wordpress.length) {
      for (const site of wordpress) targets.push({ project, siteId: site.id });
    } else {
      const { monitored, links } = await projectDatabaseAttachments(project.id, "live");
      if (monitored.length || links.length) targets.push({ project });
    }
  }
  if (!targets.length) throw new Error("Aucune cible de production trouvée.");
  let passed = 0;
  for (const phase of ["before", "after"] as const) {
    for (const { project, siteId } of targets) {
      const scope = "qualification-" + (process.env.GITHUB_RUN_ID ?? "locale");
      try {
        const check = await projectDatabaseCheck(project.id, phase, scope, fetch, siteId);
        console.log(JSON.stringify({ project: project.name, siteId, phase, status: check?.status ?? "absent", message: check?.message }));
        if (check?.status === "passed") passed++;
      } catch {
        console.error(JSON.stringify({ project: project.name, siteId, phase, status: "erreur" }));
      }
    }
  }
  console.log(`${passed}/${2 * targets.length} contrôles réussis sur ${targets.length} cibles.`);
  if (passed !== 2 * targets.length) process.exitCode = 1;
}

main().catch(() => { console.error("Qualification BDD interrompue."); process.exitCode = 1; })
  .finally(() => postgresPool().end());
