import assert from "node:assert/strict";
import test from "node:test";
import { sqliteDatabase } from "../src/lib/db-sqlite";
import { publicAdvisoriesForDashboard, publicAdvisoryFeedKey } from "../src/lib/public-advisory-store";
import { refreshPublicAdvisories } from "../src/lib/public-advisory-feed";
import { securityWatch } from "../src/lib/security-watch-data";
import "./auth-fixture";

test("Le worker archive toutes les pages et reprend la collecte après un échec", async t => {
  const first = {
    ghsa_id: "GHSA-aaaa-bbbb-0000", cve_id: "CVE-2026-1234", summary: "Avis initial",
    severity: "medium", published_at: "2026-12-08T08:00:00Z", updated_at: "2026-12-08T08:00:00Z", withdrawn_at: null,
    vulnerabilities: [{ package: { ecosystem: "npm", name: "exemple" } }],
  };
  const firstPage = Array.from({ length: 100 }, (_, index) => {
    const time = new Date(Date.parse(first.published_at) + index * 1000).toISOString();
    return { ...first, ghsa_id: `GHSA-aaaa-bbbb-${String(index).padStart(4, "0")}`, cve_id: null, published_at: time, updated_at: time };
  });
  const secondPageItem = { ...first, ghsa_id: "GHSA-dddd-eeee-ffff", updated_at: "2026-12-08T08:50:00Z", published_at: "2026-12-08T08:50:00Z" };
  const next = { link: '<https://api.github.com/advisories?after=cursor>; rel="next"' };
  const archive = () => sqliteDatabase().prepare("SELECT data FROM wordpress_catalog WHERE cache_key LIKE ?")
    .all("security-watch:public-advisory-item:1:%").map(row => JSON.parse(row.data as string));

  t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-12-08T09:00:00Z") });
  const transport = t.mock.method(globalThis, "fetch", async (input: string) => {
    const url = new URL(input);
    assert.equal(url.origin + url.pathname, "https://api.github.com/advisories");
    assert.equal(url.searchParams.get("type"), "reviewed");
    assert.equal(url.searchParams.get("per_page"), "100");
    assert.equal(url.searchParams.get("modified"), "2026-11-08T09:00:00Z..2026-12-08T09:00:00Z");
    return url.searchParams.has("after")
      ? Response.json([{ ...firstPage[99], ghsa_id: firstPage[99].ghsa_id.toLowerCase() }, secondPageItem])
      : Response.json(firstPage, { headers: next });
  });
  assert.equal(await publicAdvisoriesForDashboard(), null);
  assert.equal(transport.mock.callCount(), 0);

  const legacy = {
    id: "GHSA-AAAA-CCCC-DDDD", aliases: [], title: "Avis précédent", severity: "low",
    url: "https://github.com/advisories/ghsa-aaaa-cccc-dddd", publishedAt: "2026-11-07T08:00:00.000Z", packages: [],
  };
  sqliteDatabase().prepare("INSERT INTO wordpress_catalog(cache_key,data,expires_at) VALUES(?,?,?)")
    .run(publicAdvisoryFeedKey, JSON.stringify({ items: [legacy], checkedAt: "2026-12-07T09:00:00.000Z" }), "2026-12-08T09:00:00.000Z");
  const initial = await refreshPublicAdvisories();
  assert.ok(initial);
  assert.equal(initial.through, "2026-12-08T09:00:00.000Z");
  assert.equal(initial.items.length, 30);
  assert.equal(initial.items[0].id, secondPageItem.ghsa_id.toUpperCase());
  assert.equal(archive().length, 102);
  assert.ok(archive().some(item => item.id === legacy.id));
  assert.equal(await refreshPublicAdvisories(), null);
  assert.deepEqual(await publicAdvisoriesForDashboard(), initial);
  assert.equal(transport.mock.callCount(), 2);

  t.mock.timers.tick(15 * 60_000);
  const newer = { ...first, ghsa_id: "GHSA-gggg-hhhh-iiii", cve_id: null, published_at: "2026-12-08T09:10:00Z", updated_at: "2026-12-08T09:10:00Z" };
  const withdrawn = { ...secondPageItem, updated_at: newer.updated_at, withdrawn_at: newer.updated_at };
  let pageFailed = true;
  transport.mock.mockImplementation(async (input: string) => {
    const url = new URL(input);
    assert.equal(url.searchParams.get("modified"), "2026-12-08T08:00:00Z..2026-12-08T09:15:00Z");
    if (!url.searchParams.has("after")) return Response.json([newer], { headers: next });
    return pageFailed ? new Response(null, { status: 503 }) : Response.json([withdrawn]);
  });
  await assert.rejects(refreshPublicAdvisories(), /indisponible/);
  assert.deepEqual(await publicAdvisoriesForDashboard(), initial);
  assert.equal(archive().length, 102);
  assert.equal(transport.mock.callCount(), 4);

  pageFailed = false;
  sqliteDatabase().exec(`CREATE TRIGGER reject_advisory_report BEFORE UPDATE ON wordpress_catalog
    WHEN NEW.cache_key='${publicAdvisoryFeedKey}' BEGIN SELECT RAISE(ABORT, 'rapport refusé'); END;`);
  try {
    await assert.rejects(refreshPublicAdvisories(), /rapport refusé/);
    assert.deepEqual(await publicAdvisoriesForDashboard(), initial);
    assert.equal(archive().length, 102);
    assert.equal(archive().find(item => item.id === withdrawn.ghsa_id.toUpperCase()).withdrawnAt, null);
  } finally {
    sqliteDatabase().exec("DROP TRIGGER reject_advisory_report");
  }

  const updated = await refreshPublicAdvisories();
  assert.ok(updated);
  assert.equal(updated.through, "2026-12-08T09:15:00.000Z");
  assert.equal(archive().length, 103);
  assert.equal(archive().find(item => item.id === withdrawn.ghsa_id.toUpperCase()).withdrawnAt, "2026-12-08T09:10:00.000Z");
  const watch = await securityWatch("live", new AbortController().signal);
  assert.equal(watch.recent.length, 30);
  assert.equal(watch.recent[0].id, newer.ghsa_id.toUpperCase());
  assert.ok(watch.recent.every(item => item.id !== secondPageItem.cve_id));
  assert.equal(watch.feedCheckedAt, updated.checkedAt);

  t.mock.timers.tick(15 * 60_000);
  transport.mock.mockImplementation(async (input: string) => {
    assert.equal(new URL(input).searchParams.get("modified"), "2026-12-08T08:15:00Z..2026-12-08T09:30:00Z");
    return Response.json([]);
  });
  const empty = await refreshPublicAdvisories();
  assert.equal(empty?.through, "2026-12-08T09:30:00.000Z");
  assert.deepEqual(empty?.items, updated.items);
  assert.equal(transport.mock.callCount(), 9);
});
