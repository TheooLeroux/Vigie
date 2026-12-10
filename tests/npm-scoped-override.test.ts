import test from "node:test";
import assert from "node:assert/strict";
import { CandidateRefused, ProposalJournal, propose, type Alert, type Files } from "../src/lib/updates/npm-proposal";
import {
  pinnedParents,
  scopedCandidates,
  scopedLockMatches,
  type ScopedOverride,
} from "../src/lib/updates/npm-scoped-override";

const parent = "@example/config@1.2.0";

test("La copie saine partagée par un autre parent conserve sa propre version", () => {
  const original = snapshot().lock,
    patched = snapshot("1.0.0", "3.2.0").lock;
  const rule = { from: "3.0.0", to: "3.2.0", parents: [parent] };
  assert.ok(scopedLockMatches(original, patched, "leaf", rule));
  const changed = JSON.parse(patched);
  changed.packages["node_modules/leaf"].version = "3.2.0";
  assert.equal(scopedLockMatches(original, JSON.stringify(changed), "leaf", rule), false);
});
function snapshot(utility = "1.0.0", leaf = "3.0.0", overrides = {}): Files {
  const dependencies = { "@example/config": "1.2.0", utility };
  return {
    manifest: JSON.stringify({ dependencies, overrides }),
    lock: JSON.stringify({
      lockfileVersion: 3,
      packages: {
        "": { dependencies },
        "node_modules/@example/config": { version: "1.2.0", dependencies: { leaf: "3.0.0" } },
        "node_modules/utility": { version: utility, dependencies: { leaf: "^4" } },
        "node_modules/leaf": { version: "4.0.0" },
        "node_modules/@example/config/node_modules/leaf": { version: leaf },
      },
    }),
  };
}

test("Le verrou distingue la copie vulnérable, les plages ouvertes et les règles existantes", () => {
  assert.deepEqual(pinnedParents(snapshot(), "leaf", "3.0.0"), [parent]);
  assert.deepEqual(pinnedParents(snapshot(), "leaf", "4.0.0"), []);
  assert.deepEqual(pinnedParents(snapshot(undefined, undefined, { [parent]: { sibling: "2.0.0" } }), "leaf", "3.0.0"), [
    parent,
  ]);
  for (const overrides of [{ leaf: "3.0.0" }, { [parent]: { leaf: "3.0.0" } }, { "@example/config": "1.2.0" }])
    assert.deepEqual(pinnedParents(snapshot(undefined, undefined, overrides), "leaf", "3.0.0"), []);
});

test("La sélection exclut les autres majeures, les versions exposées et les runtimes incompatibles", async (t) => {
  const releases = ["3.0.0", "3.1.0", "3.2.0", "3.3.0", "3.4.0", "4.0.0"];
  t.mock.method(globalThis, "fetch", async (input: string, init?: RequestInit) => {
    if (input === "https://registry.npmjs.org/leaf") {
      const versions = Object.fromEntries(
        releases.map((version) => [
          version,
          {
            version,
            engines: { node: version === "3.4.0" ? ">=26" : ">=18" },
          },
        ])
      );
      return Response.json({ versions, "dist-tags": { latest: "4.0.0" } });
    }
    assert.equal(input, "https://api.osv.dev/v1/querybatch");
    const { queries } = JSON.parse(String(init?.body));
    return Response.json({
      results: queries.map(({ version }: { version: string }) =>
        version === "3.3.0" ? { vulns: [{ id: "avis" }] } : {}
      ),
    });
  });
  const alert: Alert = { name: "leaf", id: "avis", severity: "high", usage: "production", affectedVersions: ["3.0.0"] };
  const candidates = await scopedCandidates(snapshot(), "leaf", [alert], "24.21.0");
  assert.deepEqual(
    candidates.map(([, rule]) => rule.to),
    ["3.2.0", "3.1.0"]
  );
  assert.ok(candidates.every(([, rule]) => rule.parents.length === 1 && rule.parents[0] === parent));
});

for (const scenario of ["repli", "refus", "alerte persistante"]) {
  test("Override et mise à jour indépendante · " + scenario, async () => {
    const journal = new ProposalJournal(":memory:", scenario);
    const alert: Alert = {
      name: "leaf",
      id: "avis",
      severity: "high",
      usage: "production",
      affectedVersions: ["3.0.0"],
    };
    const checks: string[] = [];
    try {
      const report = await propose(
        snapshot(),
        journal,
        {
          async audit(files) {
            return !Object.keys(JSON.parse(files.manifest).overrides).length || scenario === "alerte persistante"
              ? [alert]
              : [];
          },
          async resolve(base, changes) {
            if (changes === "update") return snapshot("1.1.0");
            if (!Array.isArray(changes) || changes.length !== 2) return base;
            const rule = changes[1];
            return snapshot("1.1.0", rule.to, { [parent]: { leaf: rule.to } });
          },
          async targets(files) {
            return JSON.parse(files.manifest).dependencies;
          },
          async alternatives() {
            return [];
          },
          async scopedCandidates() {
            return ["3.2.1", "3.2.0"].map((to): [string, ScopedOverride] => [
              "leaf",
              { from: "3.0.0", to, parents: [parent] },
            ]);
          },
          async validate(files) {
            const version = JSON.parse(files.manifest).overrides[parent]?.leaf;
            if (!version) return;
            checks.push(version);
            if (scenario === "refus" || version === "3.2.1") throw new CandidateRefused("Contrôle du parent refusé");
          },
        },
        { attempts: 12, until: Date.now() + 60_000 }
      );
      assert.equal(report.after.utility, "1.1.0");
      assert.deepEqual(report.overrides, scenario === "repli" ? { [parent]: { leaf: "3.2.0" } } : {});
      assert.equal(report.remaining.length, scenario === "repli" ? 0 : 1);
      assert.deepEqual(checks, scenario === "alerte persistante" ? [] : ["3.2.1", "3.2.0"]);
    } finally {
      journal.close();
    }
  });
}
