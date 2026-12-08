import assert from "node:assert/strict";
import test from "node:test";
import { readPublicFeed } from "../src/lib/public-advisory-feed";

const active = {
  ghsa_id: "GHSA-aaaa-bbbb-cccc", cve_id: "CVE-2026-1234", summary: "Avis de test",
  severity: "medium", published_at: "2026-01-01T10:00:00Z", withdrawn_at: null,
  vulnerabilities: [{ package: { ecosystem: "npm", name: "exemple" } }],
};

test("La collecte conserve les avis actifs, leurs alias et leurs paquets", async t => {
  t.mock.method(globalThis, "fetch", async (url: string, options: RequestInit) => {
    assert.equal(url, "https://api.github.com/advisories?type=reviewed&sort=published&direction=desc&per_page=30");
    assert.equal(options.redirect, "error");
    assert.equal(new Headers(options.headers).get("authorization"), "Bearer jeton-de-test");
    return Response.json([active, { ...active, ghsa_id: "GHSA-dddd-eeee-ffff", withdrawn_at: active.published_at }]);
  });
  const feed = await readPublicFeed("jeton-de-test");
  assert.ok(Number.isFinite(Date.parse(feed.checkedAt)));
  assert.deepEqual(feed.items, [{ id: active.ghsa_id, aliases: [active.cve_id], title: active.summary,
    severity: "moderate", url: `https://github.com/advisories/${active.ghsa_id}`, publishedAt: "2026-01-01T10:00:00.000Z",
    packages: ["exemple (npm)"] }]);
});

test("Une panne ou un avis mal formé provoque un échec explicite", async t => {
  const transport = t.mock.method(globalThis, "fetch", async () => new Response(null, { status: 503 }));
  await assert.rejects(readPublicFeed(), /indisponible/);
  transport.mock.mockImplementation(async () => Response.json([{ ...active, ghsa_id: null }]));
  await assert.rejects(readPublicFeed(), { name: "ZodError" });
});
