import { appendFile } from "node:fs/promises";
import { readWorkerMaintenancePlan } from "./maintenance-plan";

async function main() {
  const { GITHUB_OUTPUT, VIGIE_CONTROL_PROJECT_ID } = process.env;
  if (!GITHUB_OUTPUT) throw new Error("Sortie GitHub manquante.");
  const plan = await readWorkerMaintenancePlan();
  const providers = ["vercel", "railway"] as const;
  const observations = VIGIE_CONTROL_PROJECT_ID ? [] :
    ([...providers, "o2switch"] as const).filter(provider => plan.observations[provider]);
  const scopesDue = (scope: typeof plan.wordpress) => scope === "all" || scope.length > 0;
  const security = providers.filter(provider => !!VIGIE_CONTROL_PROJECT_ID || scopesDue(plan.security[provider]));
  await appendFile(GITHUB_OUTPUT, [
    `observations=${JSON.stringify(observations)}`,
    `providers=${JSON.stringify(security)}`,
    `wordpress=${scopesDue(plan.wordpress)}`,
    `hosting_security=${scopesDue(plan.security.o2switch)}`,
    "",
  ].join("\n"));
}

main().catch(() => {
  console.error("La sélection des contrôles est indisponible.");
  process.exitCode = 1;
});
