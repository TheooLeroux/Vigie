import test from "node:test";
import assert from "node:assert/strict";
import { qualifiedDependencies } from "../src/lib/updates/qualified-dependencies";
import { hostedCraRoutes } from "../src/lib/updates/hosted-cra-output";
import { pnpmVersion } from "../scripts/pnpm-dependency-build";
import { productionPnpmVersion } from "../src/lib/updates/preview-provider";
import { checkHostedLockSources } from "../scripts/vercel-dependency-lock";
import { railwayPnpmError } from "../src/lib/updates/dependency-build-error";
import { observedPnpmNode } from "../src/lib/updates/railway-pnpm";

test("Railpack reprend la version Node attestée par tous les processus et réplicas", () => {
  const a = { id: "a", node: "22.14.0", running: ["22.14.0"] };
  assert.equal(observedPnpmNode([a, { ...a, id: "b" }]), a.node);
  assert.throws(() => observedPnpmNode([]));
  assert.throws(() => observedPnpmNode([{ ...a, running: [] }]));
  assert.throws(() => observedPnpmNode([a, { ...a, running: ["18.20.5"] }]));
});
import type { AutomaticControl } from "../src/lib/automatic-control-state";
import type { UpdateTarget } from "../src/lib/updates/types";

test("Deux services d’un dépôt utilisent chacun le commit et le verrou de leur propre production", () => {
  for (const [root, commit] of [["frontend", "a".repeat(40)], ["backend", "b".repeat(40)]]) {
    const target = { id: root, projectId: "p", connectionId: "c", repository: "owner/repo", root, mode: "git" } as UpdateTarget;
    const q = { schema: 1 as const, family: "node" as const, repository: "owner/repo", root, commit, manifests: ["package.json"],
      lock: "pnpm-lock.yaml", scripts: ["build"], sharedLock: false, checkedAt: new Date().toISOString() };
    const control = { identity: JSON.stringify([root, "p", "c", "owner/repo", root, [[root + "-live", commit]]]), sourceQualification: q } as AutomaticControl;
    assert.equal(qualifiedDependencies(target, control)?.commit, commit);
    assert.equal(qualifiedDependencies(target, control)?.deploymentId, root + "-live");
    assert.equal(qualifiedDependencies(target, { ...control, sourceQualification: { ...q, sharedLock: true } }), undefined);
    assert.throws(() => qualifiedDependencies(target, { ...control, sourceQualification: { ...q, commit: "c".repeat(40) } }));
    assert.throws(() => qualifiedDependencies({ ...target, root: "other" }, control));
  }
});

test("Le worker respecte le gestionnaire déclaré et le format du verrou pnpm", () => {
  assert.equal(pnpmVersion({ packageManager: "pnpm@10.20.0+sha512.abc" }, "lockfileVersion: '9.0'"), "10.20.0");
  assert.equal(pnpmVersion({}, "lockfileVersion: '6.0'"), "8.15.9");
  const observed = productionPnpmVersion([{ text: "Done in 1s using pnpm v10.28.0" }]);
  assert.equal(pnpmVersion({}, "lockfileVersion: '9.0'", observed), "10.28.0");
  assert.equal(pnpmVersion({ packageManager: "pnpm@9.15.9" }, "lockfileVersion: '9.0'", observed), "9.15.9");
  assert.equal(productionPnpmVersion([{ text: "Done in 1s using pnpm v10.28.0" }, { text: "Done in 2s using pnpm v9.15.9" }]), undefined);
  assert.throws(() => pnpmVersion({ packageManager: "yarn@1.2.3" }, "lockfileVersion: '9.0'"));
  assert.throws(() => pnpmVersion({}, "lockfileVersion: '?'"));
});

test("Railway expose le code du contrôle pnpm en échec, sans les sorties des essais précédents", () => {
  const failure = ["Échec du contrôle pnpm run typecheck"];
  const earlier = "VIGIE_PNPM_STEP install\nERR_PNPM_PEER_DEP_ISSUES\n";
  assert.equal(railwayPnpmError(failure, earlier), failure[0]);
  assert.equal(railwayPnpmError(failure, earlier + "VIGIE_PNPM_STEP run typecheck\nprivate.ts(1,1): error TS2345: private"),
    "Échec du contrôle pnpm run typecheck (TS2345).");
});

test("Une entrée npm embarquée hérite uniquement de l’archive publique vérifiée de son parent", () => {
  const parent = "node_modules/parent", child = parent + "/node_modules/child";
  const source = { resolved: "https://registry.npmjs.org/parent/-/parent-1.0.0.tgz", integrity: "sha512-AAAA" };
  checkHostedLockSources({ [parent]: source, [child]: { inBundle: true } });
  assert.throws(() => checkHostedLockSources({ [parent]: source, [child]: {} }), /child.*origine absente/);
  assert.throws(() => checkHostedLockSources({ [parent]: source, [child]: { inBundle: true, link: true } }), /child.*lien local/);
  assert.throws(() => checkHostedLockSources({ [child]: { inBundle: true } }), /origine absente/);
  assert.throws(() => checkHostedLockSources({ [child]: { inBundle: true }, [parent]: { ...source, resolved: "https://example.org/parent" } }), /origine non admise/);
});

test("Le parcours CRA distingue la route générée par Vercel d’une fonction applicative", () => {
  const name = "team_ab12-deadbeef";
  const deployment = (output: unknown[]) => ({ projectSettings: { framework: "create-react-app" }, lambdas: [{ readyState: "READY", output }] });
  assert.equal(hostedCraRoutes(deployment([{ type: "file" }])), 0);
  assert.equal(hostedCraRoutes(deployment([{ path: "__fn_" + name + "__", functionName: name }])), 1);
  assert.equal(hostedCraRoutes(deployment([{ path: "api/report", functionName: name }])), undefined);
  assert.equal(hostedCraRoutes({ ...deployment([]), crons: [{}] }), undefined);
});
