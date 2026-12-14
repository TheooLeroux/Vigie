import "./auth-fixture";
import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { parse } from "yaml";
import { backupDiagnostic } from "../scripts/platform-backup";

test("La qualification SQL utilise le même relais WordPress signé que la maintenance", () => {
  for (const [file, command] of [["database-checks", "check-production-databases"], ["updates", "update-worker"]]) {
    const workflow = parse(readFileSync(".github/workflows/vigie-" + file + ".yml", "utf8"));
    const step = Object.values<{ steps: { run?: string; env?: Record<string, string> }[] }>(workflow.jobs)
      .flatMap(job => job.steps).find(step => step.run?.includes("scripts/" + command + ".ts"));
    assert.equal(step?.env?.VIGIE_WORDPRESS_CONTROL_URL, "https://vigie-azure.vercel.app");
  }
});

test("Le diagnostic d’une sauvegarde ne reproduit jamais la sortie du fournisseur", () => {
  for (const prefix of ["", "L’étape pg_dump ", "L’étape pg_restore ", "L’étape python3 ", "Certificat PostgreSQL non vérifié."]) {
    assert.doesNotMatch(backupDiagnostic(new Error(prefix + "postgresql://secret")), /secret/);
  }
  assert.match(backupDiagnostic(new Error("L’étape pg_dump a échoué.")), /export PostgreSQL/);
  assert.match(backupDiagnostic(new Error("L’étape pg_restore a échoué.")), /non vérifié/);
});
