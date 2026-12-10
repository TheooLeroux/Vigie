import { z } from "zod";
import { ApiError } from "./http";
import { githubRequest, updateRunner } from "./updates/github";
import { backupHostingInstallations } from "./hosting-discovery";
import { list } from "./db";
import type { Project } from "./types";
import { vercelState } from "./vercel";

export async function backupSiteOptions() {
  const [inventory, installations, projects] = await Promise.all([
    vercelState({ includeDisplayLabels: false }), backupHostingInstallations(), list<Project>("projects", "live"),
  ]);
  const active = new Map(projects.filter(project => project.lifecycle === "active").map(project => [project.id, project.name]));
  const options = new Map<string, { projectId: string; label: string }>();
  for (const site of inventory.projects) {
    const name = site.projectId && active.get(site.projectId);
    if (!name || site.excluded || site.missingSince || !site.configured || site.connectionError) continue;
    options.set("vercel:" + site.id, { projectId: site.projectId!, label: name + " · " + site.name });
  }
  for (const site of installations) {
    const name = site.projectId && active.get(site.projectId);
    const domain = site.domains.find(domain => z.hostname().safeParse(domain).success);
    if (!name || !domain || site.kind !== "wordpress" || site.suggestedEnvironment !== "production" || site.ignored || site.missingSince) continue;
    options.set("wordpress:" + domain, { projectId: site.projectId!, label: name + " · " + domain });
  }
  return [...options].map(([value, option]) => ({ value, ...option })).sort((a, b) => a.label.localeCompare(b.label, "fr"));
}

const target = z.discriminatedUnion("scope", [
  z.object({ scope: z.literal("vercel"), site: z.string().regex(/^prj_[\w-]+$/).optional() }).strict(),
  z.object({ scope: z.literal("wordpress"), site: z.hostname().optional() }).strict(),
  z.object({ scope: z.enum(["all", "nes", "bilan", "francofil"]) }).strict(),
]);

export async function requestBackup(input: unknown, transport: typeof fetch = fetch) {
  const selection = target.parse(input);
  const runner = updateRunner();
  if (!runner) throw new ApiError("Le lanceur GitHub Actions des sauvegardes est indisponible.", 503);
  const slot = new Date().toISOString();
  const workflow = "vigie-manual-backups.yml";
  await githubRequest(`/repos/${runner.repository}/actions/workflows/${workflow}/dispatches`, runner.token, "POST", {
    ref: runner.ref, inputs: { scope: selection.scope, site: "site" in selection ? selection.site ?? "" : "", slot },
  }, transport);
  return { slot, workflowUrl: `https://github.com/${runner.repository}/actions/workflows/${workflow}` };
}
