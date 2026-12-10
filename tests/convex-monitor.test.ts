import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ProjectConvex } from "../src/components/project-convex";
import { readConvexMetadata } from "../src/lib/connectors/convex-monitor";
import { convexMonitorInterval, convexMonitorKey, convexTarget, type ConvexReport } from "../src/lib/convex-monitor";
import { projectRealtimeSql } from "../src/lib/project-realtime-query";

const origin = "https://" + convexTarget.deployment + ".convex.cloud";
const key = "prod:" + convexTarget.deployment + "|test-key";

test("Le contrôle Convex lit la version et les métadonnées sur la cible attendue", async () => {
  const calls: string[] = [];
  const result = await readConvexMetadata(origin, key, async (input, init) => {
    const url = new URL(String(input));
    const headers = new Headers(init?.headers);
    assert.equal(url.origin, origin);
    assert.equal(init?.redirect, "error");
    if (url.pathname === "/instance_version") {
      calls.push(url.pathname);
      assert.equal(headers.has("authorization"), false);
      return new Response("20261209T005018Z-a3759a2d6ca8");
    }
    assert.equal(url.pathname, "/api/query");
    assert.equal(init?.method, "POST");
    assert.equal(headers.get("authorization"), "Convex " + key);
    const { path, args } = JSON.parse(String(init?.body));
    assert.deepEqual(args, {});
    calls.push(path);
    if (path === "_system/frontend/getVersion:default") return Response.json({ status: "success", value: "1.41.0" });
    assert.equal(path, "_system/cli/modules:apiSpec");
    return Response.json({ status: "success", value: [
      { identifier: "items:total", functionType: "Query" },
      { identifier: "items:total", functionType: "Query" },
      { functionType: "HttpAction", method: "GET", path: "/health" },
    ] });
  });
  assert.equal(calls.length, 3);
  assert.deepEqual({ ...result, elapsedMs: 0 }, { deployment: convexTarget.deployment,
    version: "1.41.0", build: "20261209T005018Z-a3759a2d6ca8", functionCount: 2, elapsedMs: 0 });
});

test("Le contrôle refuse tout autre déploiement avant d’utiliser la clé", async () => {
  const unexpected: typeof fetch = async () => assert.fail("Aucune requête ne doit être envoyée.");
  await assert.rejects(readConvexMetadata("https://another.convex.cloud", key, unexpected), { status: "unavailable" });
  await assert.rejects(readConvexMetadata(origin, "dev:" + convexTarget.deployment + "|test", unexpected), { status: "access_denied" });
});

test("Le dernier relevé reste visible sans présenter une API indisponible comme joignable", () => {
  const now = new Date().toISOString();
  const report: ConvexReport = { checkedAt: now, runId: null,
    api: { status: "ok", checkedAt: now, lastSuccess: { at: now, value: {
      deployment: convexTarget.deployment, elapsedMs: 173, functionCount: 2, version: "1.41.0", build: "20261209T005018Z-a3759a2d6ca8",
    } } } };
  const render = (data: ConvexReport) => renderToStaticMarkup(createElement(ProjectConvex, { report: data }));
  assert.match(render(report), /API accessible · 173 ms/);
  assert.match(render(report), /Version Convex 1\.41\.0 · Build 20261209T005018Z-a3759a2d6ca8/);
  assert.match(render(report), /couverture indisponible/);
  const old = render({ ...report, checkedAt: new Date(Date.now() - 3 * convexMonitorInterval).toISOString() });
  assert.match(old, /au dernier contrôle/);
  assert.match(old, /Relevé périmé/);
  const denied = render({ ...report, api: { ...report.api, status: "access_denied" } });
  assert.match(denied, /Accès refusé/);
  assert.doesNotMatch(denied, /API accessible/);
  assert.equal(projectRealtimeSql.split(convexMonitorKey).length, 2);
});
