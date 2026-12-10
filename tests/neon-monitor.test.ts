import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ProjectNeon } from "../src/components/project-neon";
import { extensionInventoryKey, type DatabaseAdvisory, type DatabaseReading } from "../src/lib/database-monitor";
import { neonMonitorInterval, neonMonitorKey, neonTargets, neonVersion, type NeonReport } from "../src/lib/neon-monitor";
import { projectRealtimeSql } from "../src/lib/project-realtime-query";
import { readExtensionAdvisories } from "../src/lib/supabase-advisories";

test("Le build Neon reste distinct de la version PostgreSQL utilisée pour les avis", () => {
  assert.deepEqual(neonVersion("18.7 (1a43115)", 180007), { version: "18.7", major: 18, build: "1a43115" });
  assert.deepEqual(neonVersion("17.12", 170012), { version: "17.12", major: 17, build: null });
  assert.throws(() => neonVersion("18.6 (1a43115)", 180007), /non reconnue/);
});

test("Chaque base Neon correspond à un seul bloc projet et une seule révision temps réel", () => {
  assert.equal(neonTargets.length, 3);
  assert.equal(new Set(neonTargets.map(target => target.projectId)).size, 3);
  assert.equal(new Set(neonTargets.map(neonMonitorKey)).size, 3);
  for (const target of neonTargets) {
    assert.equal(projectRealtimeSql.split(neonMonitorKey(target)).length, 2);
  }
});

const now = new Date().toISOString();
const read = <T>(value: T): DatabaseReading<T> => ({ status: "ok", checkedAt: now, lastSuccess: { at: now, value } });
const extensions = [{ name: "plpgsql", version: "1.0" }, { name: "pg_session_jwt", version: "0.5.0" }];
const report: NeonReport = {
  checkedAt: now, runId: null,
  sql: read({ version: "18.7", major: 18, build: "1a43115", elapsedMs: 480, extensions }),
  postgres: read({ version: "18.7", items: [] }),
  extensions: read({ inventory: extensionInventoryKey(extensions), uncovered: [], items: [] }),
};
const render = (data: NeonReport) => renderToStaticMarkup(createElement(ProjectNeon, { report: data }));

test("Le bloc Neon rend la sonde, les extensions et un seul avis par ensemble CVE et GHSA", () => {
  const item: DatabaseAdvisory = { id: "CVE-2026-1234", aliases: [], title: "Test", component: "PostgreSQL",
    fixedIn: ["18.8"], severity: "high", url: "https://www.postgresql.org/" };
  const duplicate = { ...item, id: "GHSA-1111-2222-3333", aliases: [item.id], component: "pg_session_jwt" };
  const html = render({ ...report, postgres: read({ version: "18.7", items: [item] }),
    extensions: read({ inventory: extensionInventoryKey(extensions), uncovered: [], items: [duplicate] }) });
  assert.equal((html.match(/>CVE-2026-1234</g) ?? []).length, 1);
  assert.match(html, /PostgreSQL 18\.7/);
  assert.match(html, /Build Neon 1a43115/);
  assert.match(html, /pg_session_jwt 0\.5\.0/);
  assert.match(html, /SQL accessible · 480 ms/);
});

test("Un contrôle incomplet ne confirme pas l’absence d’avis", () => {
  assert.match(render(report), /Aucun avis applicable trouvé/);
  const variants = [
    { ...report, checkedAt: new Date(Date.now() - 3 * neonMonitorInterval).toISOString() },
    { ...report, sql: { ...report.sql, status: "unavailable" as const } },
    { ...report, postgres: read({ version: "18.6", items: [] }) },
    { ...report, extensions: { ...report.extensions, status: "error" as const } },
    { ...report, extensions: read({ inventory: extensionInventoryKey(extensions), uncovered: ["unknown"], items: [] }) },
  ];
  for (const variant of variants) {
    const html = render(variant);
    assert.doesNotMatch(html, /Aucun avis applicable trouvé/);
    assert.match(html, /Vérification partielle/);
  }
});

test("Le catalogue de l’extension Neon vérifie la version installée", async () => {
  const { uncovered, items } = await readExtensionAdvisories(extensions, "test-token", async input => {
    assert.equal(new URL(String(input)).pathname, "/repos/neondatabase/pg_session_jwt/security-advisories");
    return Response.json([{
      ghsa_id: "GHSA-1111-2222-3333", cve_id: "CVE-2026-1234", summary: "Avis de test", withdrawn_at: null,
      severity: "medium", vulnerabilities: [
        { vulnerable_version_range: ">= 0.4.0, < 0.5.1", patched_versions: "0.5.1" },
        { vulnerable_version_range: "< 0.4.0", patched_versions: "0.4.0" },
      ],
    }]);
  });
  assert.deepEqual(uncovered, []);
  assert.deepEqual(items.map(({ id, component, fixedIn }) => ({ id, component, fixedIn })),
    [{ id: "CVE-2026-1234", component: "pg_session_jwt", fixedIn: ["0.5.1"] }]);
});
