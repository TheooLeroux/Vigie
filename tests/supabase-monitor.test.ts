import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ProjectSupabase } from "../src/components/project-supabase";
import { postgresAdvisories, supabaseDiagnostics } from "../src/lib/supabase-advisories";
import { extensionInventoryKey, type SupabaseReading, type SupabaseReport } from "../src/lib/supabase-monitor";

test("Le catalogue PostgreSQL retient les correctifs de la branche active", () => {
  const html = `<table>
    <tr><td>CVE-2026-1111</td><td>18, 17</td><td>18.7, 17.12</td><td>core server 7.5AV:N</td><td>Server update</td></tr>
    <tr><td>CVE-2026-2222</td><td>18, 17</td><td>18.1, 17.6</td><td>core server 7.5AV:N</td><td>Already fixed</td></tr>
    <tr><td>CVE-2026-3333</td><td>18, 16</td><td>18.7, 16.16</td><td>core server 7.5AV:N</td><td>Other branch</td></tr>
  </table>`;
  assert.deepEqual(postgresAdvisories(html, "17.6", 17).map(({ id, fixedIn, severity }) => ({ id, fixedIn, severity })),
    [{ id: "CVE-2026-1111", fixedIn: ["17.12"], severity: "high" }]);
  assert.throws(() => postgresAdvisories("<html></html>", "17.6", 17));
});

test("Les diagnostics Supabase regroupent les rôles et rattachent l’avis moteur à une seule action", () => {
  const lint = (name: string, cache_key: string) => ({
    name, title: name, cache_key, level: "WARN",
    categories: ["SECURITY"], metadata: { schema: "public", name: "example" },
  });
  const result = supabaseDiagnostics({ lints: [
    lint("pg_graphql_anon_table_exposed", "anon"),
    lint("pg_graphql_authenticated_table_exposed", "authenticated"),
    lint("vulnerable_postgres_version", "engine"),
    lint("pitr_not_enabled", "backup"),
  ] });
  assert.equal(result.postgresUpgrade, true);
  assert.deepEqual(result.checks.map(({ id, objects }) => ({ id, objects })),
    [{ id: "pg_graphql_table_exposed", objects: 1 }]);
});

test("Le bloc Supabase rend chaque avis une fois et signale une vérification partielle", () => {
  const now = new Date().toISOString();
  const read = <T>(value: T): SupabaseReading<T> => ({ status: "ok", checkedAt: now, lastSuccess: { at: now, value } });
  const extensions = [{ name: "pg_graphql", version: "1.5.11", availableVersions: ["1.5.11"] }];
  const item = { id: "CVE-2026-1111", aliases: ["GHSA-1111-2222-3333"], title: "Test", component: "PostgreSQL",
    fixedIn: ["17.12"], severity: "high" as const, url: "https://example.com/advisory" };
  const report: SupabaseReport = {
    checkedAt: now, runId: null,
    sql: read({ version: "17.6", major: 17, elapsedMs: 125, extensions }),
    build: read({ version: "17.6.1.063", status: "ACTIVE_HEALTHY" }),
    advisors: read({ postgresUpgrade: true, partial: false, checks: [] }),
    postgres: read({ version: "17.6", items: [item] }),
    extensions: read({ inventory: extensionInventoryKey(extensions), uncovered: [], items: [
      { ...item, id: "GHSA-1111-2222-3333", aliases: ["CVE-2026-1111"] },
    ] }),
  };
  const render = (value: SupabaseReport) => renderToStaticMarkup(createElement(ProjectSupabase, { report: value }));
  const html = render(report);
  assert.equal((html.match(/>CVE-2026-1111</g) ?? []).length, 1);
  assert.equal((html.match(/Mise à jour PostgreSQL à vérifier/g) ?? []).length, 1);
  assert.match(html, /PostgreSQL 17\.6/);
  assert.match(html, /Build Supabase 17\.6\.1\.063/);
  assert.match(html, /pg_graphql 1\.5\.11/);
  assert.match(html, /SQL accessible · 125 ms/);
  assert.match(render({ ...report, advisors: { ...report.advisors, status: "access_denied" } }), /Vérification partielle/);
});
