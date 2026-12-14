import "./auth-fixture";
import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { parse } from "yaml";
import { backupDiagnostic } from "../scripts/platform-backup";
import { postgresComponent } from "../scripts/vercel-component-data";
import { supabaseTargets } from "../src/lib/supabase-monitor";

test("L’export Supabase utilise le certificat du pooler et maintient la vérification TLS", async t => {
  const original = process.env.VIGIE_SUPABASE_BACKUP_CA;
  t.after(() => {
    if (original === undefined) delete process.env.VIGIE_SUPABASE_BACKUP_CA;
    else process.env.VIGIE_SUPABASE_BACKUP_CA = original;
  });
  const workflow = parse(readFileSync(".github/workflows/vigie-vercel-fleet-backups.yml", "utf8"));
  const step = workflow.jobs.collect.steps.find((s: { run?: string }) => s.run?.includes("backup-vercel-components.ts"));
  assert.match(step.env.SUPABASE_CA, /vars\.VIGIE_NES_SUPABASE_CA/);
  assert.match(step.run, /export VIGIE_SUPABASE_BACKUP_CA="\$private\/supabase.crt"/);
  for (const ca of ["", "/tmp/test.crt"]) {
    process.env.VIGIE_SUPABASE_BACKUP_CA = ca;
    await postgresComponent(".", undefined, {target: supabaseTargets[0], password: "test"}, async (_, db, env) => {
      assert.equal(env?.PGSSLMODE, "verify-full");
      assert.equal(env?.PGSSLROOTCERT, ca || "system");
      return { file: db.file, tableDataEntries: 1 };
    });
  }
});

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
