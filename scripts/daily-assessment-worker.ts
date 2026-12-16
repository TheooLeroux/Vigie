import { appendFile } from "node:fs/promises";
import { z } from "zod";
import { ApiError } from "../src/lib/http";
import { planDailyAssessments } from "../src/lib/updates/daily-assessments";
import { postgresPool } from "../src/lib/storage";

async function main() {
  if (!process.env.DATABASE_URL || !process.env.VIGIE_CONNECTOR_ENCRYPTION_KEY || !process.env.GITHUB_OUTPUT) throw new Error("Configuration du bilan quotidien manquante.");
  const project = process.env.VIGIE_ASSESSMENT_PROJECT?.trim();
  const batch = process.env.VIGIE_ASSESSMENT_BATCH;
  const projects = project ? [...new Set(z.array(z.uuid()).max(24).parse(project.split(/\s+/)))] : [undefined];
  const batchId = batch ? z.string().regex(/^[1-9]\d{0,19}$/).parse(batch) : undefined;
  const result = { runs: [] as string[], noEligibleTarget: 0, deferred: 0, failed: 0 };
  for (const id of projects) {
    try {
      const current = await planDailyAssessments(undefined, id, batchId, process.env.VIGIE_ASSESSMENT_EXCLUDED === "1",
        undefined, process.env.VIGIE_ASSESSMENT_SCHEDULED === "1");
      result.runs.push(...current.runs);
      result.noEligibleTarget += current.noEligibleTarget;
      result.deferred += current.deferred;
      result.failed += current.failed;
    } catch (error) {
      if (projects.length === 1) throw error;
      result.failed++;
    }
  }
  await appendFile(process.env.GITHUB_OUTPUT, `runs=${JSON.stringify(result.runs)}\n`);
  console.log(JSON.stringify({ queued: result.runs.length, noEligibleTarget: result.noEligibleTarget, deferred: result.deferred, failed: result.failed }));
  if (result.failed) console.error("Certains projets n’ont pas pu être préparés ; les autres bilans seront exécutés.");
}
main().catch((error) => {
  console.error(error instanceof z.ZodError ? "Identifiant du projet ou du bilan incorrect." :
    error instanceof ApiError ? error.message : "Préparation des bilans interrompue. Vérifiez la configuration de l’exécuteur.");
  process.exitCode = 1;
}).finally(() => { if (process.env.DATABASE_URL) return postgresPool().end(); });
