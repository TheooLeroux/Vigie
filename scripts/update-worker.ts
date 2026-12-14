import { executeUpdate } from "../src/lib/updates/executor";
import { replacementInventory } from "../src/lib/updates/self-assessment";
import { startProjectUpdate } from "../src/lib/updates/service";
import { postgresPool } from "../src/lib/storage";
import { readUpdateRun } from "../src/lib/updates/storage";

const id = process.env.VIGIE_UPDATE_RUN_ID || process.argv[2];
if (!id || process.env.VIGIE_UPDATES_ENABLED !== "1" || !process.env.DATABASE_URL || !process.env.VIGIE_CONNECTOR_ENCRYPTION_KEY) {
  console.error("L’exécuteur exige un identifiant de mise à jour, DATABASE_URL, VIGIE_CONNECTOR_ENCRYPTION_KEY et VIGIE_UPDATES_ENABLED=1.");
  process.exitCode = 1;
} else {
  Promise.resolve().then(async () => {
    const run = await readUpdateRun(id);
    const expected = process.env.VIGIE_UPDATE_EXPECT_PURPOSE || "update";
    if (!run || (run.purpose || "update") !== expected || !["update", "assessment"].includes(expected)) throw new Error("Le type du traitement ne correspond pas au workflow.");
    const digest = process.env.VIGIE_EXPECTED_TAILSCALE_DIGEST;
    if (digest && (!/^sha256:[a-f0-9]{64}$/.test(digest) || expected !== "update" || run.targets.length !== 1 || run.targets[0].mode !== "image")) throw new Error("L’empreinte attendue est réservée à une mise à jour d’image seule.");
    return executeUpdate(id);
  }).then(async claimed => {
    let run = await readUpdateRun(id);
    if (claimed && run?.stage === "failed" && run.purpose === "assessment") {
      const identity = await replacementInventory(run);
      if (identity) {
        const retry = await startProjectUpdate({ projectId: run.projectId, targetIds: [run.targets[0].id] }, async () => {}, {
          assessment: true, requestId: "replacement-" + run.id, replacement: { runId: run.id, identity },
        });
        if (retry.purpose !== "assessment" || retry.stage !== "queued" || !await executeUpdate(retry.id))
          throw new Error("Reprise non confirmée.");
        run = await readUpdateRun(retry.id);
      }
    }
    if (claimed && run?.stage !== "completed") {
      if (run?.purpose === "assessment") {
        const confirmed = run.results.filter(result => result.stage === "completed").length;
        const blocked = run.results.length - confirmed;
        console.error(`Bilan préalable incomplet. ${confirmed} service(s) vérifié(s), ${blocked} à reprendre. Consultez les étapes dans la fiche Vigie.`);
      } else console.error("La mise à jour exige une vérification. Le résultat et les références de récupération sont disponibles dans Vigie.");
      process.exitCode = 1;
    } else console.log(claimed ? run?.purpose === "assessment" ? "Bilan préalable terminé, sans installation. Résultat disponible dans Vigie." : "Mise à jour terminée. Le résultat est disponible dans Vigie." : "Ce traitement est déjà pris en charge ou n’est plus en attente.");
  }).catch(() => {
    console.error("Le traitement n’a pas pu être confirmé. Consultez Vigie avant de relancer.");
    process.exitCode = 1;
  }).finally(() => postgresPool().end());
}
