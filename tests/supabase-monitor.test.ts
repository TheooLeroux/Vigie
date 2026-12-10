import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ProjectSupabase } from "../src/components/project-supabase";
import { postgresAdvisories, readExtensionAdvisories, supabaseDiagnostics } from "../src/lib/supabase-advisories";
import { extensionInventoryKey, type SupabaseReading, type SupabaseReport } from "../src/lib/supabase-monitor";
import { pgvectorAdvisory } from "../src/lib/pgvector-advisories";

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

test("Le catalogue d’extensions utilise le jeton et reprend une erreur serveur temporaire", async () => {
  const calls: string[] = [];
  const read = await readExtensionAdvisories([{ name: "pg_graphql", version: "1.5.11", availableVersions: [] }], "test-token", async (input, init) => {
    const url = new URL(String(input));
    assert.equal(url.host, "api.github.com");
    assert.equal(url.searchParams.get("state"), "published");
    assert.equal(new Headers(init?.headers).get("Authorization"), "Bearer test-token");
    assert.equal(init?.redirect, "error");
    calls.push(url.pathname);
    if (calls.length === 1) return new Response(null, { status: 503, headers: { "Retry-After": "0" } });
    return Response.json([{
      ghsa_id: "GHSA-1111-2222-3333", cve_id: null, summary: "Avis de test", withdrawn_at: null, severity: "low",
      vulnerabilities: [{ vulnerable_version_range: "<= 1.6.2", patched_versions: "1.6.3" }],
    }]);
  });
  assert.deepEqual(calls, Array(2).fill("/repos/supabase/pg_graphql/security-advisories"));
  assert.deepEqual(read.items.map(({ id, fixedIn }) => ({ id, fixedIn })), [{ id: "GHSA-1111-2222-3333", fixedIn: ["1.6.3"] }]);
});

test("Le catalogue distingue un quota épuisé et reporte la reprise au cycle suivant", async () => {
  let calls = 0;
  await assert.rejects(readExtensionAdvisories([{ name: "pg_graphql", version: "1.5.11", availableVersions: [] }], "test-token", async () => {
    calls++;
    return new Response("sensitive provider body", { status: 403, headers: { "X-RateLimit-Remaining": "0" } });
  }), { message: "Catalogue GitHub supabase/pg_graphql · HTTP 403 · quota épuisé" });
  assert.equal(calls, 1);
});

test("L’avis pgvector est filtré par version et par architecture", () => {
  const reading = {
    cveMetadata: { cveId: "CVE-2026-18022", state: "PUBLISHED" },
    containers: { cna: {
      title: "Test", affected: [{ product: "pgvector", defaultStatus: "unaffected",
        versions: [{ status: "affected", version: "0", versionType: "semver", lessThan: "0.8.6" }] }],
    } },
  };
  assert.deepEqual(pgvectorAdvisory(reading, "0.8.0", 32)?.fixedIn, ["0.8.6"]);
  assert.equal(pgvectorAdvisory(reading, "0.8.0", 64), null);
  assert.equal(pgvectorAdvisory(reading, "0.8.6", 32), null);
});
