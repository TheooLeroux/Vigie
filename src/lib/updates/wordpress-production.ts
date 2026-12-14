import { ApiError } from "../http";
import { randomUUID } from "node:crypto";
import { requireLocalBackup } from "./wordpress-agent";
import { z } from "zod";
import { withHostingCredentials } from "../hosting-connections";
import { hostingInstallation } from "../hosting-discovery";
import { productionTargetHeld } from "../production-observation";
import { readProjectRouting } from "../production-routing";
import { requireProject } from "../db";
import { readUpdateSource } from "./storage";
import { backupRevision, recordProjectRepair } from "./project-repair";
import { WordPressOperationError, timedOutBackup, accountWordPressBackup, assertAgentRunStopped, agentDirectory, confirmedAgentOperation, cpanelAgentFiles } from "./wordpress-agent";
import { checkWordPressRequirements, wordpressPlanSchema } from "./wordpress-security";
import { freeWordPressScanner } from "./wordpress-free-security";
import { wordpressMaintenanceCheck } from "./wordpress-maintenance";
import { requireSecurityPass } from "./security";
import { finishAssessment, wordpressAssessmentChanges } from "./assessment";
import { checkPublicSite } from "./providers";
import type { UpdateTarget, UpdateResult, UpdateStage } from "./types";

export async function inspectProductionWordPress(target: UpdateTarget, runId: string) {
  const site = await hostingInstallation(target.remoteId);
  const agent = (await readUpdateSource(target.id))?.settings.localAgent;
  if (!agent?.ready || agent.environment !== "production" || site.suggestedEnvironment !== "production" ||
      site.kind !== "wordpress" || site.project?.lifecycle !== "active" || site.project.id !== target.projectId ||
      site.connectionId !== target.connectionId || site.documentRoot !== target.root || site.missingSince || site.ignored ||
      productionTargetHeld({ routing: await readProjectRouting(site.project.id, (await requireProject(site.project.id, "live")).url) }, "o2switch", site.id))
    throw new Error("Installation ou agent de production WordPress non concordant.");
  return withHostingCredentials(site.connectionId, async connection => {
    if (agent.directory !== agentDirectory(site.documentRoot, connection.username)) throw new Error("Racine de l’agent WordPress différente.");
    const files = cpanelAgentFiles(connection, agent.directory);
    const inspect = await confirmedAgentOperation(files, agent, site.documentRoot, runId, "inspect").catch(error => {
      if (!(error instanceof WordPressOperationError) || error.code !== "command_failed") throw error;
      return confirmedAgentOperation(files, agent, site.documentRoot, randomUUID(), "inspect");
    });
    const eligibility = z.object({ home: z.string().url(), fileModsDisabled: z.literal(false), multisite: z.literal(false) }).parse(inspect.eligibility);
    const home = new URL(eligibility.home);
    const plan = wordpressPlanSchema.parse(inspect.plan);
    if (![...site.domains, ...site.aliases].includes(home.hostname) || home.protocol !== "https:" || home.username || home.password ||
        !site.inventory?.php?.version || plan.php !== site.inventory.php.version || inspect.php !== plan.php)
      throw new Error("Le domaine ou le PHP de l’agent diffère de la production observée.");
    return { plan, home: home.href, files, agent };
  });
}

export async function qualifyBackupFailure(target: UpdateTarget, runId: string) {
  const agent = (await readUpdateSource(target.id))?.settings.localAgent;
  const revision = backupRevision(agent);
  if (!revision || !agent?.ready || agent.environment !== "production" || target.mode !== "wordpress") return;
  return withHostingCredentials(target.connectionId, async connection => {
    if (agent.directory !== agentDirectory(target.root, connection.username)) return;
    if (await timedOutBackup(cpanelAgentFiles(connection, agent.directory), agent, target.root, runId))
      return recordProjectRepair(target, revision, "backup");
  });
}

export async function runProductionWordPress(target: UpdateTarget, result: UpdateResult, runId: string, assessment: boolean,
  progress: (stage: UpdateStage, message: string) => Promise<void>) {
  const { plan: observed, home, files, agent } = await inspectProductionWordPress(target, runId);
  observed.wordpress.target = observed.wordpress.current;
  observed.wordpress.requiresPhp = "";
  observed.removePlugins = [];
  const scan = freeWordPressScanner();
  const plan = await scan.prepare(observed);
  for (const item of [...plan.plugins, ...plan.themes]) if (!item.officialOffer || item.manualReason) item.target = item.current;
  checkWordPressRequirements(plan);
  const findings = await scan(plan, true);
  for (const kind of ["plugins", "themes"] as const) for (const item of plan[kind])
    if (item.current !== item.target && findings.some(f => f.package === kind + "/" + item.slug)) {
      result.warnings.push("Version candidate écartée pour " + item.slug);
      item.target = item.current;
    }
  const check = wordpressMaintenanceCheck(plan, "candidate", target.name, await scan(plan, true));
  requireSecurityPass(check);
  (result.checks ??= []).push(check);
  result.warnings.push(...scan.warnings);
  const changes = wordpressAssessmentChanges(plan);
  if (assessment) { finishAssessment(result, changes); return; }
  if (changes.length) {
    if (process.env.VIGIE_WORDPRESS_AGENT_PRODUCTION_ENABLED !== "1") throw new Error("Publication WordPress désactivée sur le runner.");
    await progress("checking", "Sauvegarde des fichiers et de la base WordPress sur le compte d’hébergement.");
    await accountWordPressBackup(target.connectionId, async () => {
      const backup=await confirmedAgentOperation(files, agent, target.root, runId, "backup", { webPhp: plan.php });
      requireLocalBackup(backup,agent.directory,target.root,runId);
    },
      () => assertAgentRunStopped(files, agent, target.root, runId)).catch(async error => {
        if (error instanceof WordPressOperationError && error.code === "process_limit") {
          const reason = await qualifyBackupFailure(target, runId);
          if (reason) throw new ApiError(reason, 409);
        }
        throw error;
      });
    result.stage = "publishing";
    await progress("publishing", "Application du plan WordPress sauvegardé.");
    await confirmedAgentOperation(files, agent, target.root, runId, "update", { webPhp: plan.php, plan });
    const after = await inspectProductionWordPress(target, randomUUID());
    for (const kind of ["plugins", "themes"] as const)
      if (!plan[kind].every(i => after.plan[kind].some(a => i.slug === a.slug && i.target === a.current)))
        throw new Error("Les versions actives sur WordPress diffèrent du plan.");
    await checkPublicSite(home);
  }
  result.stage = "completed";
  result.message = changes.length ? "Versions WordPress publiées et vérifiées." : "Aucune mise à jour compatible des extensions et thèmes.";
}
