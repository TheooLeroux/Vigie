import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { proposeObservedNpm, receiptVersions } from "../src/lib/updates/observed-npm-proposal";
import type { PreviewRun } from "../src/lib/updates/preview-targets";

test("Un reçu seul ne permet pas de conserver des types hors ligne Node, même après un calcul en cache", async () => {
  const folder = mkdtempSync(join(tmpdir(), "vigie-types-"));
  const name = "@types/node", pinned = "26.4.1", head = "26.5.0";
  let warning = false;
  const transport: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    if (url.hostname === "api.osv.dev") return Response.json({
      results: JSON.parse(String(init?.body)).queries.map(() => ({ vulns: warning ? [{ id: "GHSA-test" }] : [] })),
    });
    const headers = { etag: '"types"' };
    if (init?.method === "HEAD") return new Response(null, { headers });
    const latest = {name, version: head};
    return Response.json(url.pathname.endsWith("/latest") ? latest : {
      "dist-tags": {latest: head}, versions: {[pinned]: {name, version: pinned}, [head]: latest},
    }, {headers});
  };
  const run = (verified?: string) => proposeObservedNpm({[name]:pinned}, "24.24.0", "build", join(folder,"plan.sqlite"), transport, [], verified);
  try {
    assert.equal((await run(pinned)).proposed[name], pinned);
    await assert.rejects(run(), /Aucune version admissible/);
    await assert.rejects(run(head), /Aucune version admissible/);
    warning = true;
    await assert.rejects(run(pinned), /Aucune version admissible/);
  } finally { rmSync(folder, {recursive:true, force:true}); }
});

test("Le reçu fournit les versions déployées et doit correspondre aux quatre identifiants de la récolte", () => {
  const digest = "1".repeat(64),
    commit = "a".repeat(40);
  const receipt: PreviewRun = {
    environment: "production",
    state: "ready",
    requestId: "run",
    commit,
    startedAt: "today",
    message: "",
    productionId: "old",
    deploymentId: "active",
    lockDigest: digest,
    changes: [{ name: "sample", from: "1.0.0", to: "2.0.0" }],
  };
  const deployment = ["active", commit, "run", digest];
  assert.deepEqual(receiptVersions(receipt, [deployment], commit), { sample: "2.0.0" });
  for (let i = 0; i < 4; i++)
    assert.equal(receiptVersions(receipt, [deployment.map((v, j) => (j === i ? "different" : v))], commit), undefined);
  assert.throws(() =>
    receiptVersions({ ...receipt, changes: [...receipt.changes!, ...receipt.changes!] }, [deployment], commit)
  );
});

test("Une nouvelle alerte ou une publication npm invalide les décisions du passage précédent", async () => {
  const folder = mkdtempSync(join(tmpdir(), "vigie-observed-test-")),
    journal = join(folder, "run.sqlite");
  let head = "2.0.0",
    warned = false;
  const transport: typeof fetch = async (input, init) => {
    const u = new URL(String(input));
    if (u.hostname === "api.osv.dev") {
      const { queries } = JSON.parse(String(init?.body));
      return Response.json({
        results: queries.map((q: { version: string }) => ({
          vulns: warned && q.version === "2.0.0" ? [{ id: "GHSA-test" }] : [],
        })),
      });
    }
    assert.equal(u.hostname, "registry.npmjs.org");
    const headers = { etag: '"' + head + '"', "last-modified": "Mon, 01 Jan 2024 00:00:00 GMT" };
    if (init?.method === "HEAD") return new Response(null, { headers });
    const item = { name: "sample", version: head };
    return Response.json(
      u.pathname.endsWith("/latest")
        ? item
        : { "dist-tags": { latest: head }, versions: { "1.0.0": { version: "1.0.0" }, [head]: item } },
      { headers }
    );
  };
  const run = () => proposeObservedNpm({ sample: "1.0.0" }, "24.21.0", "same-input", journal, transport);
  try {
    assert.equal((await run()).proposed.sample, "2.0.0");
    const warm = await run();
    assert.equal(warm.metrics.reusedDecisions, 1);
    assert.equal(warm.metrics.solverCalls, 0);
    const withFailure = await proposeObservedNpm({ sample: "1.0.0" }, "24.21.0", "same-input", journal, transport, [
      {
        kind: "version",
        name: "sample",
        version: "2.0.0",
        reason: "Contrôle TypeScript refusé",
        source: "recette",
        at: Date.now(),
      },
    ]);
    assert.equal(withFailure.metrics.reusedDecisions, 0);
    assert.equal(withFailure.proposed.sample, "1.0.0");
    assert.equal((await run()).proposed.sample, "2.0.0");
    warned = true;
    const alerted = await run();
    assert.equal(alerted.proposed.sample, "1.0.0");
    assert.equal(alerted.metrics.reusedDecisions, 0);
    head = "3.0.0";
    const newer = await run();
    assert.equal(newer.proposed.sample, head);
    assert.equal(newer.metrics.solverCalls, 1);
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});
