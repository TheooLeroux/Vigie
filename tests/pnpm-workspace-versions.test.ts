import "./auth-fixture";
import test from "node:test";
import assert from "node:assert/strict";
import { stringify } from "yaml";
import { pnpmWorkspaceVersions } from "../src/lib/updates/pnpm-workspace-versions";
import { scanCurrentNode } from "../src/lib/updates/node-monitor";
import { healthUpdates } from "./project-health-fixture";

const dep = (version: string, specifier = version) => ({ specifier, version });
const manifest = { dependencies: { lib: "^1", alternate: "npm:real@3.0.0" }, devDependencies: { test: "^5" } };
function fixture() {
  const identities = ["lib@1.2.0", "real@3.0.0", "peer@1.0.0", "peer@2.0.0", "test@5.0.0", "native@4.0.0", "other@2.0.0"];
  return {
    lockfileVersion: "9.0",
    importers: {
      ".": { dependencies: { lib: dep("1.2.0(peer@1.0.0)", "^1"), alternate: dep("real@3.0.0", "npm:real@3.0.0") }, devDependencies: { test: dep("5.0.0", "^5") } },
      "apps/other": { dependencies: { other: dep("2.0.0") } },
    },
    packages: Object.fromEntries(identities.map(id => [id, {}])),
    snapshots: {
      "lib@1.2.0(peer@1.0.0)": { dependencies: { peer: "1.0.0" } },
      "lib@1.2.0(peer@2.0.0)": { dependencies: { peer: "2.0.0" } },
      "peer@1.0.0": {}, "peer@2.0.0": {}, "native@4.0.0": {}, "test@5.0.0": {}, "other@2.0.0": {},
      "real@3.0.0": { dependencies: { lib: "1.2.0(peer@2.0.0)" }, optionalDependencies: { native: "4.0.0" } },
    },
  };
}
const noLinkedManifest = async () => { throw Error("Aucun lien attendu"); };
const keys = (items: { name: string; version: string }[]) => items.map(p => p.name + "@" + p.version);

test("La collecte Vercel résout le workspace racine pnpm et conserve les deux contextes de pairs", async () => {
  process.env.VIGIE_UPDATES_GITHUB_TOKENS = '{"example":"test-only"}';
  const commit = "b".repeat(40);
  const target = { ...healthUpdates().runs[0].targets[0], provider: "vercel" as const, root: "" };
  const names = ["package.json", "pnpm-lock.yaml", "pnpm-workspace.yaml"];
  const result = await scanCurrentNode(target, commit, {
    github: async path => {
      assert.ok(path.endsWith("?ref=" + commit));
      if (path.includes("/contents/?")) return names.map(name => ({ name, type: "file" }));
      const content = Buffer.from(path.includes("package.json?") ? JSON.stringify(manifest) : stringify(fixture()));
      return { type: "file", encoding: "base64", size: content.length, content: content.toString("base64") };
    },
    scan: async () => [], latest: async () => { throw Error("Aucun appel au catalogue attendu"); },
  });
  const workspace = result.securityCoverage.workspaceLock!;
  assert.equal(workspace.root, ".");
  assert.deepEqual(keys(workspace.direct), ["lib@1.2.0", "real@3.0.0"]);
  assert.deepEqual(keys(workspace.packages), ["lib@1.2.0", "native@4.0.0", "peer@1.0.0", "peer@2.0.0", "real@3.0.0"]);
});

test("Une référence absente ou un manifeste discordant laisse la collecte au périmètre du verrou", async () => {
  const f = fixture();
  const raw = stringify(f);
  assert.equal(await pnpmWorkspaceVersions(raw, ".", { dependencies: { lib: "^2" } }, noLinkedManifest), undefined);
  assert.equal(await pnpmWorkspaceVersions(raw, ".", {}, noLinkedManifest), undefined);
  delete f.packages["peer@2.0.0"];
  assert.equal(await pnpmWorkspaceVersions(stringify(f), ".", manifest, noLinkedManifest), undefined);
});

test("Les liens entre workspaces pnpm suivent les manifestes du commit, y compris les cycles", async () => {
  const app = { name: "app", version: "1.0.0", dependencies: { core: "workspace:*" } };
  const core = { name: "core", version: "2.0.0", dependencies: { app: "workspace:*", external: "3.0.0" } };
  const lock = {
    lockfileVersion: "9.0", importers: {
      "apps/web": { dependencies: { core: dep("link:../../packages/core", "workspace:*") } },
      "packages/core": { dependencies: { app: dep("link:../../apps/web", "workspace:*"), external: dep("3.0.0") } },
    }, packages: { "external@3.0.0": {} }, snapshots: { "external@3.0.0": {} },
  };
  const read = async (directory: string) => { assert.equal(directory, "packages/core"); return core; };
  const report = await pnpmWorkspaceVersions(stringify(lock), "apps/web", app, read);
  assert.deepEqual(keys(report!.packages), ["core@2.0.0", "external@3.0.0"]);
  assert.deepEqual(keys(report!.direct), ["core@2.0.0"]);
  lock.importers["apps/web"].dependencies.core.version = "link:../../../outside";
  assert.equal(await pnpmWorkspaceVersions(stringify(lock), "apps/web", app, noLinkedManifest), undefined);
});

test("Le verrou v6 porte le graphe résolu dans packages", async () => {
  const lock = { lockfileVersion: "6.0", importers: { ".": { dependencies: { lib: dep("1.0.0") } } },
    packages: { "/lib@1.0.0": { dependencies: { alias: "/real@2.0.0" } }, "/real@2.0.0": {} } };
  const report = await pnpmWorkspaceVersions(stringify(lock), ".", { dependencies: { lib: "1.0.0" } }, noLinkedManifest);
  assert.deepEqual(keys(report!.packages), ["lib@1.0.0", "real@2.0.0"]);
});
