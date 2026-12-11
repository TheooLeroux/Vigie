import { parseArgs } from "node:util";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { z } from "zod";
import { withHostingCredentials } from "../src/lib/hosting-connections";
import { hostingInstallation } from "../src/lib/hosting-discovery";
import { readUpdateSource } from "../src/lib/updates/storage";
import { accountWordPressBackup, assertAgentRunStopped, agentDirectory, cpanelAgentFiles, confirmedAgentOperation } from "../src/lib/updates/wordpress-agent";
import {
  checkWordPressRequirements,
  wordpressPlanSchema,
  wordpressPluginSlug,
} from "../src/lib/updates/wordpress-security";
import { checkPublicSite } from "../src/lib/updates/providers";

async function main() {
  const { values } = parseArgs({
    options: { site: { type: "string" }, qualified: { type: "string" }, run: { type: "string" } },
  });
  const id = z.string().uuid().parse(values.site),
    run = z.string().uuid().parse(values.run);
  const version = z.string().regex(/^\d+(?:\.\d+)*$/);
  const result = z
    .object({
      site: z.string(),
      php: version,
      retenues: z
        .array(
          z.object({
            kind: z.enum(["plugins", "themes"]),
            slug: wordpressPluginSlug,
            current: version,
            target: version,
          })
        )
        .min(1),
    })
    .parse(JSON.parse(readFileSync(values.qualified!, "utf8")));
  const site = await hostingInstallation(id);
  const targetId = "wordpress:" + id;
  const settings = (await readUpdateSource(targetId))?.settings.localAgent;
  if (
    !settings?.ready ||
    settings.environment !== "production" ||
    site.suggestedEnvironment !== settings.environment ||
    site.kind !== "wordpress" ||
    site.project?.lifecycle !== "active" ||
    site.ignored ||
    site.missingSince ||
    process.env.VIGIE_UPDATES_ENABLED !== "1" ||
    process.env.VIGIE_WORDPRESS_AGENT_PRODUCTION_ENABLED !== "1"
  )
    throw new Error("Installation WordPress ou agent de production indisponible.");
  if (!site.domains.includes(result.site)) throw new Error("Le rapport qualifié concerne un autre site.");
  await withHostingCredentials(site.connectionId, async (connection) => {
    if (settings.directory !== agentDirectory(site.documentRoot, connection.username))
      throw new Error("Racine de l’agent WordPress différente.");
    const files = cpanelAgentFiles(connection, settings.directory);
    const inspect = await confirmedAgentOperation(files, settings, site.documentRoot, run, "inspect");
    const eligibility = z
      .object({ home: z.string().url(), fileModsDisabled: z.literal(false), multisite: z.literal(false) })
      .parse(inspect.eligibility);
    const home = new URL(eligibility.home);
    if (!site.domains.includes(home.hostname) || home.protocol !== "https:" || inspect.php !== result.php)
      throw new Error("Le runtime ou le domaine du WordPress a changé.");
    const plan = wordpressPlanSchema.parse(inspect.plan);
    plan.wordpress.target = plan.wordpress.current;
    plan.removePlugins = [];
    for (const kind of ["plugins", "themes"] as const) {
      for (const entry of result.retenues.filter((item) => item.kind === kind))
        if (!plan[kind].some((item) => item.slug === entry.slug)) throw new Error("Composant WordPress introuvable.");
      for (const item of plan[kind]) {
        const selected = result.retenues.find((entry) => entry.kind === kind && entry.slug === item.slug);
        if (!selected || item.current === selected.target) item.target = item.current;
        else if (
          item.current !== selected.current ||
          item.target !== selected.target ||
          !item.officialOffer ||
          item.manualReason
        )
          throw new Error("L’offre de mise à jour validée ne correspond plus à " + item.slug + ".");
      }
    }
    if (![...plan.plugins, ...plan.themes].some((item) => item.target !== item.current)) {
      console.log("Versions déjà actives.");
      return;
    }
    checkWordPressRequirements(wordpressPlanSchema.parse(plan));
    await accountWordPressBackup(site.connectionId, () => confirmedAgentOperation(files, settings, site.documentRoot, run, "backup", { webPhp: result.php }),
      () => assertAgentRunStopped(files, settings, site.documentRoot, run));
    await confirmedAgentOperation(files, settings, site.documentRoot, run, "update", { webPhp: result.php, plan });
    const active = wordpressPlanSchema.parse(
      (await confirmedAgentOperation(files, settings, site.documentRoot, randomUUID(), "inspect")).plan
    );
    if (
      !result.retenues.every((item) =>
        active[item.kind].some((entry) => entry.slug === item.slug && entry.current === item.target)
      )
    )
      throw new Error("L’installation WordPress ne confirme pas les versions demandées.");
    await checkPublicSite(home.href);
    console.log(JSON.stringify({ run, site: result.site, status: "publiée", versions: result.retenues }));
  });
}
main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
