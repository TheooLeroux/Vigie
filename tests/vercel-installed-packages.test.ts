import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { collectInstalledPackages } from "../scripts/collect-installed-packages.mjs";
import { answerInstalledRequest, installedRequest, verifyInstalledResponse } from "../src/lib/updates/vercel-installed-proof";
import { matchesInstalledDeployment, vigieInstalledTarget, type InstalledManifest } from "../src/lib/vercel-installed-packages";

const current = { projectId: vigieInstalledTarget.remoteId, deploymentId: "dpl_current", commit: "a".repeat(40) };
const previous = { ...current, deploymentId: "dpl_previous" };
const fixture: InstalledManifest = {
  ...current, schema: "vigie-npm-installed-v1", builtAt: "2026-12-10T09:00:00.000Z",
  nodeVersion: "24.22.3", npmVersion: "11.21.3", installedCount: 2,
  packages: [{ name: "@scope/demo", version: "2.0.0", instances: 2 }],
};
function env(deploymentId: string) {
  return { NODE_ENV: "production" as const, VERCEL: "1", VERCEL_ENV: "production", VERCEL_PROJECT_ID: current.projectId,
    VERCEL_DEPLOYMENT_ID: deploymentId, VERCEL_GIT_COMMIT_SHA: current.commit };
}

test("L’inventaire npm compare les manifestes installés et les versions du SBOM", async () => {
  const root = await mkdtemp(join(tmpdir(), "vigie-installed-fixture-"));
  try {
    async function add(path: string[], name: string, version: string) {
      const dir = join(root, "node_modules", ...path);
      await mkdir(dir, { recursive: true });
      await writeFile(join(dir, "package.json"), JSON.stringify({ name, version }));
    }
    await add(["a"], "a", "1.0.0");
    await add(["a", "node_modules", "@scope", "demo"], "@scope/demo", "2.0.0");
    await add(["@scope", "demo"], "@scope/demo", "2.0.0");
    await add(["b"], "b", "1.1.0");
    await add(["b", "node_modules", "@scope", "demo"], "@scope/demo", "1.0.0");
    const sbom = [{ name: "a", version: "1.0.0" }, { group: "@scope", name: "demo", version: "2.0.0" },
      { name: "b", version: "1.1.0" }, { name: "@scope/demo", version: "1.0.0" }];
    const found = await collectInstalledPackages(root, sbom);
    assert.equal(found.installedCount, 5);
    assert.deepEqual(found.packages.filter(x => x.name === "@scope/demo").map(x => [x.version, x.instances]),
      [["1.0.0", 1], ["2.0.0", 2]]);
    await assert.rejects(collectInstalledPackages(root, sbom.slice(0, -1)), /mêmes versions/);
    await assert.rejects(collectInstalledPackages(root, [...sbom, { name: "non-installe", version: "8.0.0" }]), /mêmes versions/);
  } finally { await rm(root, { force: true, recursive: true }); }
});

test("Le même commit ne permet pas de rejouer un inventaire Vercel précédent", async () => {
  const saved = process.env.VIGIE_CONNECTOR_ENCRYPTION_KEY;
  process.env.VIGIE_CONNECTOR_ENCRYPTION_KEY = "fe".repeat(32);
  try {
    const read = async (target: typeof current, manifest: InstalledManifest, deploymentId = target.deploymentId) => {
      const req = installedRequest(target);
      return answerInstalledRequest(req.body, req.headers["X-Vigie-Time"], req.headers["X-Vigie-Signature"],
        async () => JSON.stringify(manifest), env(deploymentId));
    };
    const previousManifest = { ...fixture, ...previous };
    const first = await read(previous, previousManifest);
    const second = await read(current, fixture);
    assert.deepEqual(verifyInstalledResponse(first, previous, first.nonce).manifest, previousManifest);
    assert.deepEqual(verifyInstalledResponse(second, current, second.nonce).manifest, fixture);
    assert.equal(matchesInstalledDeployment(first.manifest, current), false);
    assert.throws(() => verifyInstalledResponse(first, current, first.nonce), { status: 409 });
    await assert.rejects(read(previous, fixture, current.deploymentId), { status: 409 });
    await assert.rejects(read(current, previousManifest), { status: 409 });
    assert.throws(() => verifyInstalledResponse({ ...second, manifest: { ...fixture,
      packages: [{ name: "@scope/demo", version: "2.0.1", instances: 2 }] } }, current, second.nonce), /Empreinte/);
    assert.throws(() => verifyInstalledResponse(second, current, "b".repeat(64)), /demande/);
    assert.notEqual(first.digest, second.digest);
  } finally {
    if (saved === undefined) delete process.env.VIGIE_CONNECTOR_ENCRYPTION_KEY;
    else process.env.VIGIE_CONNECTOR_ENCRYPTION_KEY = saved;
  }
});
