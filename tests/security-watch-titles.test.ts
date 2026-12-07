import assert from "node:assert/strict";
import test from "node:test";
import "./auth-fixture";
import { rankSecurityWatch, type ProjectFinding } from "../src/lib/security-watch";
import { fillMissingAdvisoryTitles } from "../src/lib/security-watch-titles";
import { parseOsv, parseTrivy } from "../src/lib/updates/security";

function finding(id: string, aliases: string[] = [], title?: string, project = "Site"): ProjectFinding {
  return {
    project: { id: project, name: project },
    finding: { id, aliases, title, package: "demo", version: "1", key: id, service: "web", targetId: "web",
      severity: "high", kind: "vulnerability", usage: "runtime", checkedAt: "2026-12-01T10:00:00Z" },
  };
}
const signal = () => new AbortController().signal;

test("Les titres OSV et Trivy traversent la lecture du scan et le regroupement des références", () => {
  const id = "CVE-2026-1234", title = "Denial of service in demo";
  const osv = parseOsv(JSON.stringify({ results: [{ source: { path: "lock" }, packages: [
    { package: { name: "demo", version: "1" }, vulnerabilities: [{ id, summary: title }] },
  ] }] }));
  const trivy = parseTrivy(JSON.stringify({ SchemaVersion: 2, Metadata: { OS: { Family: "alpine" } },
    Results: [{ Target: "base", Vulnerabilities: [{ VulnerabilityID: id, PkgName: "demo", InstalledVersion: "1", Severity: "HIGH", Title: title }] }] }));
  for (const entry of [osv.findings[0], trivy[0]]) {
    assert.equal(entry.title, title);
    const { detected } = rankSecurityWatch([], [finding(id, [], id), finding(id, [], entry.title)]);
    assert.equal(detected[0].title, "demo — interruption de service possible");
    assert.equal(detected[0].titleFallback, undefined);
  }
  const qualified = "Denial of service in demo only on Windows";
  assert.equal(rankSecurityWatch([], [finding(id, [], qualified)]).detected[0].title, qualified);
});

test("Un ancien relevé est nommé depuis sa fiche exacte, une seule fois pour ses projets et les lectures suivantes", async t => {
  const id = "CVE-2026-75604", alias = "GHSA-p293-qw3h-jr36";
  const read = () => rankSecurityWatch([], [finding(id, [alias], id), finding(alias, [], undefined, "Autre site")]).detected;
  const transport = t.mock.method(globalThis, "fetch", async (url: string) => {
    assert.equal(url, "https://api.osv.dev/v1/vulns/" + alias);
    return Response.json({ id: alias, summary: "Next.js: Unauthenticated Remote Code Execution on windows-hosted servers" });
  });
  for (let i = 0; i < 2; i++) {
    const items = read();
    await fillMissingAdvisoryTitles(items, signal());
    assert.equal(items.length, 1);
    assert.equal(items[0].affected.length, 2);
    assert.match(items[0].title, /Next\.js sous Windows sans Cache Components/);
    assert.equal(items[0].titleFallback, undefined);
  }
  assert.equal(transport.mock.callCount(), 1);
});

test("Une fiche retirée utilise son alias CVE publié, un avis rejeté ou sans correspondance garde le composant", async t => {
  const cve = "CVE-2026-4001";
  t.mock.method(globalThis, "fetch", async (url: string) => {
    if (url.includes("osv.dev")) return Response.json({ id: "GHSA-aaaa-bbbb-cccc", withdrawn: "2026-11-15", summary: "Ancien intitulé" });
    const id = url.split("/").at(-1);
    if (id === "CVE-2026-4004") return new Response(null, { status: 503 });
    return Response.json({
      cveMetadata: { cveId: id === "CVE-2026-4003" ? cve : id, state: id === "CVE-2026-4002" ? "REJECTED" : "PUBLISHED" },
      containers: { cna: { title: "Publisher title", descriptions: [{ lang: "fr", value: "demo peut interrompre le traitement des archives" }] } },
    });
  });
  const items = rankSecurityWatch([], [
    finding(cve, ["GHSA-aaaa-bbbb-cccc"]), finding("CVE-2026-4002"), finding("CVE-2026-4003"), finding("CVE-2026-4004"),
  ]).detected;
  await fillMissingAdvisoryTitles(items, signal());
  assert.equal(items.find(item => item.id === cve)?.title, "demo peut interrompre le traitement des archives");
  assert.ok(items.filter(item => item.id !== cve).every(item => item.title === "demo — vulnérabilité signalée"));
});

test("Une indisponibilité temporaire est réessayée au relevé suivant", async t => {
  const id = "GHSA-2464-fhr4-w9xw";
  let requests = 0;
  t.mock.method(globalThis, "fetch", async () => ++requests === 1
    ? new Response(null, { status: 503 })
    : Response.json({ id, summary: "Denial of service in demo" }));
  const read = () => rankSecurityWatch([], [finding(id)]).detected;
  const first = read();
  await fillMissingAdvisoryTitles(first, signal());
  assert.ok(first[0].titleFallback);
  const next = read();
  await fillMissingAdvisoryTitles(next, signal());
  assert.equal(next[0].title, "demo — interruption de service possible");
  assert.equal(requests, 2);
});

test("Les actualisations successives complètent les grandes listes en commençant par les premiers avis", async t => {
  const entries = Array.from({ length: 60 }, (_, i) => finding(`CVE-2026-${8000 + i}`));
  const transport = t.mock.method(globalThis, "fetch", async (url: string) => Response.json({
    cveMetadata: { cveId: url.split("/").at(-1), state: "PUBLISHED" }, containers: { cna: { title: "Denial of service in demo" } },
  }));
  const first = rankSecurityWatch([], entries).detected;
  await fillMissingAdvisoryTitles(first, signal());
  assert.ok(first.some(item => item.titleFallback));
  assert.equal(first[0].title, "demo — interruption de service possible");
  const next = rankSecurityWatch([], entries).detected;
  await fillMissingAdvisoryTitles(next, signal());
  assert.ok(next.every(item => item.title === first[0].title));
  assert.equal(transport.mock.callCount(), entries.length);
});
