import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ProjectRailwayPostgres } from "../src/components/project-railway-postgres";
import type { DatabaseAdvisory, DatabaseReading } from "../src/lib/database-monitor";
import { railwayPostgresMonitorKey, type RailwayPostgresReport } from "../src/lib/railway-postgres-monitor";
import { projectRealtimeSql } from "../src/lib/project-realtime-query";
import { readRailwayPostgresImage } from "../src/lib/updates/image-registry";

const digestOf = (text: string) => "sha256:" + createHash("sha256").update(text).digest("hex");

test("La version Railway provient du digest déployé et vérifie aussi le contenu du registre", async () => {
  const config = JSON.stringify({ os: "linux", architecture: "amd64", config: { Env: ["PG_VERSION=17.12-1.pgdg13+1"] } });
  const configDigest = digestOf(config);
  const manifest = JSON.stringify({ config: { digest: configDigest } });
  const digest = digestOf(manifest);
  const serve = (body: string): typeof fetch => async (input, init) => {
    const url = new URL(String(input));
    if (url.pathname === "/token") return Response.json({ token: "registry-token" });
    if (url.hostname === "pkg-containers.githubusercontent.com") {
      assert.equal(new Headers(init?.headers).get("Authorization"), null);
      return new Response(body);
    }
    assert.equal(url.hostname, "ghcr.io");
    assert.equal(new Headers(init?.headers).get("Authorization"), "Bearer registry-token");
    if (url.pathname.endsWith("/manifests/" + digest)) return new Response(manifest);
    assert.ok(url.pathname.endsWith("/blobs/" + configDigest));
    return new Response(null, { status: 307, headers: { Location: "https://pkg-containers.githubusercontent.com/test" } });
  };
  assert.deepEqual(await readRailwayPostgresImage(digest, serve(config)),
    { version: "17.12", build: "17.12-1.pgdg13+1" });
  await assert.rejects(readRailwayPostgresImage(digest, serve(config.replace("17.12", "17.11"))), /empreinte/);
});

test("Le bloc Railway publie un seul avis par référence et masque le résultat d’une autre image", () => {
  const now = new Date().toISOString();
  const reading = <T>(value: T): DatabaseReading<T> => ({ status: "ok", checkedAt: now, lastSuccess: { at: now, value } });
  const item: DatabaseAdvisory = { id: "CVE-2026-1234", aliases: [], component: "PostgreSQL", title: "Test",
    url: "https://www.postgresql.org/", fixedIn: ["17.12"], severity: "high" };
  const report: RailwayPostgresReport = {
    checkedAt: now, runId: null,
    image: reading({ deploymentId: "test", digest: "active", version: "17.11", build: "17.11-1.pgdg13+2" }),
    advisories: reading({ digest: "active", items: [item, item] }),
  };
  const render = (value: RailwayPostgresReport) => renderToStaticMarkup(createElement(ProjectRailwayPostgres, { report: value }));
  const html = render(report);
  assert.match(html, /PostgreSQL 17\.11/);
  assert.match(html, /Build 17\.11-1\.pgdg13\+2/);
  assert.equal((html.match(/>CVE-2026-1234</g) ?? []).length, 1);
  assert.match(render({ ...report, advisories: reading({ digest: "active", items: [] }) }), /Aucun avis PostgreSQL applicable trouvé/);
  assert.doesNotMatch(render({ ...report, advisories: reading({ digest: "other", items: [item] }) }), /CVE-2026-1234|Aucun avis PostgreSQL applicable trouvé/);
  assert.equal(projectRealtimeSql.split(railwayPostgresMonitorKey).length, 2);
});
