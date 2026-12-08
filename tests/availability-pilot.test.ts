import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import test from "node:test";
import { observeAvailability } from "../src/lib/availability-pilot";

test("La même sonde distingue la page attendue, une panne 503 et son rétablissement", async t => {
  let status = 200;
  const server = createServer((req, res) => {
    if (req.url === "/") {
      res.writeHead(307, { location: "/connexion" }).end();
    } else {
      res.writeHead(status, { "content-type": "text/html" });
      res.end(status === 200 ? "<title>Connexion — Vigie</title>" : "Service indisponible");
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections(); }));
  const local = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
  const transport: typeof fetch = (input, options) => fetch(new URL(new URL(String(input)).pathname, local), options);
  for (const [code, state] of [[200, "available"], [503, "unavailable"], [200, "available"]] as const) {
    status = code;
    const report = await observeAvailability(transport);
    assert.equal(report.state, state);
    assert.equal(report.status, code);
    assert.equal(report.titleMatches, code === 200 ? true : null);
    assert.deepEqual(report.redirects, [{ code: 307, path: "/connexion" }]);
  }
});

test("Les blocages d’accès et les pages inattendues sont distingués", async () => {
  for (const [code, state] of [[403, "protected"], [429, "rate-limited"], [200, "unexpected-page"]] as const) {
    assert.equal((await observeAvailability(async () => new Response("<title>Erreur</title>", {
      status: code, headers: { "content-type": "text/html" },
    }))).state, state);
  }
  let calls = 0;
  const redirect = await observeAvailability(async () => {
    calls++;
    return new Response(null, { status: 302, headers: { location: "https://example.test/connexion" } });
  });
  assert.equal(redirect.state, "unexpected-redirect");
  assert.equal(calls, 1);
});
