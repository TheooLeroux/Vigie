import assert from "node:assert/strict";
import test from "node:test";
import { publicAdvisoriesForDashboard, refreshPublicAdvisories } from "../src/lib/public-advisory-store";
import { securityWatch } from "../src/lib/security-watch-data";
import "./auth-fixture";

test("Le dashboard lit les avis collectés par le worker et conserve le rapport lors d’une panne", async t => {
  const first = {
    ghsa_id: "GHSA-aaaa-bbbb-cccc", cve_id: "CVE-2026-1234", summary: "Avis initial",
    severity: "medium", published_at: "2026-12-08T08:00:00Z", withdrawn_at: null,
    vulnerabilities: [{ package: { ecosystem: "npm", name: "exemple" } }],
  };
  const newer = { ...first, ghsa_id: "GHSA-dddd-eeee-ffff", cve_id: null, summary: "Nouvel avis", published_at: "2026-12-08T09:10:00Z" };
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-12-08T09:00:00Z") });
  const transport = t.mock.method(globalThis, "fetch", async () => Response.json([first]));
  const initial = await refreshPublicAdvisories();
  assert.ok(initial);
  assert.equal(await refreshPublicAdvisories(), null);
  assert.deepEqual(await publicAdvisoriesForDashboard(), initial);
  assert.equal(transport.mock.callCount(), 1);
  t.mock.timers.tick(15 * 60_000);
  transport.mock.mockImplementation(async () => new Response(null, { status: 503 }));
  await assert.rejects(refreshPublicAdvisories(), /indisponible/);
  assert.deepEqual(await publicAdvisoriesForDashboard(), initial);
  transport.mock.mockImplementation(async () => Response.json([newer, first, {
    ...first, ghsa_id: "GHSA-gggg-hhhh-iiii", withdrawn_at: newer.published_at,
  }]));
  const updated = await refreshPublicAdvisories();
  assert.ok(updated);
  const watch = await securityWatch("live", new AbortController().signal);
  assert.deepEqual(watch.recent.map(item => item.id), ["GHSA-DDDD-EEEE-FFFF", "CVE-2026-1234"]);
  assert.equal(watch.feedCheckedAt, updated.checkedAt);
  assert.equal(transport.mock.callCount(), 3);
});
