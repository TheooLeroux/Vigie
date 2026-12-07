import assert from "node:assert/strict";
import test from "node:test";
import { compatibleVersions, latestPackageVersion, type PackageVersion } from "../src/lib/updates/versions";

function registry(packages: Record<string, PackageVersion[]>): typeof fetch {
  return async input => {
    const [name, head] = new URL(String(input)).pathname.slice(1).split("/");
    const rows = packages[name];
    assert.ok(rows, name);
    return Response.json(head ? rows[0] : { versions: Object.fromEntries(rows.map(row => [row.version, row])), "dist-tags": { latest: rows[0].version } });
  };
}
const node = "24.14.0";
const plugin = (version: string, common: string) => ({ version, peerDependencies: { common } });

test("un pair npm implicite coordonne seulement ses consommateurs", async () => {
  const api = registry({ a: [plugin("2.0.0", "^1"), plugin("1.0.0", "^2")], b: [plugin("2.0.0", "^2"), plugin("1.0.0", "^2")], independent: [{ version: "5.0.0" }] });
  const result = await compatibleVersions({ dependencies: { a: "1", b: "1", independent: "1" } }, node, api);
  assert.deepEqual(result.versions, { a: "1.0.0", b: "2.0.0", independent: "5.0.0" });
  assert.equal(result.manifest.dependencies.common, undefined);
});
test("le pair partagé doit avoir une version publiée dans l’intersection", async () => {
  const api = registry({ a: [plugin("2.0.0", ">=2"), plugin("1.0.0", "^1")], b: [plugin("2.0.0", "<3")], common: [{ version: "3.0.0" }, { version: "1.0.0" }] });
  assert.deepEqual((await compatibleVersions({ dependencies: { a: "1", b: "1" } }, node, api)).versions, { a: "1.0.0", b: "2.0.0" });
});
test("le verrou direct protège la version installée, indépendamment des copies indirectes", async () => {
  const m = { dependencies: { core: "^1.0.0", plugin: "1" } };
  const api = registry({ core: [{ version: "1.9.0" }, { version: "1.1.0" }], plugin: [{ version: "2.0.0", peerDependencies: { core: "<=1.1.0" } }, { version: "1.0.0" }] });
  const lockedVersions = { core: "1.9.0" };
  assert.deepEqual((await compatibleVersions(m, node, api, {}, {}, { lockedVersions })).versions, { core: "1.9.0", plugin: "1.0.0" });
});
test("une sélection de dépendances préserve les engagements Node et les pairs de la racine", async () => {
  const api = registry({ core: [{ version: "2.0.0" }, { version: "1.9.0" }] });
  const m = { engines: { node: ">=20 <23" }, devEngines: { runtime: { name: "node", version: "22.x" } }, peerDependencies: { core: "^1" }, devDependencies: { core: "^1" } };
  await assert.rejects(compatibleVersions(m, node, api, {}, {}, { migrateNode: false }), /migration Node/);
  const { manifest } = await compatibleVersions(m, "22.1.0", api, {}, {}, { migrateNode: false });
  assert.deepEqual(manifest, { ...m, devDependencies: { core: "1.9.0" } });
});
test("npm reprend une seule fois les réponses temporaires et respecte Retry-After", async () => {
  for (const status of [408, 429, 500, 502, 503, 504, 404, 403]) {
    let calls = 0;
    const get = latestPackageVersion("core", async () => ++calls === 1 ? new Response(null, { status, headers: { "Retry-After": "0" } }) : Response.json({ version: "2.0.0" }));
    if ([403, 404].includes(status)) { await assert.rejects(get); assert.equal(calls, 1); }
    else { assert.equal(await get, "2.0.0"); assert.equal(calls, 2); }
  }
  let calls = 0;
  await assert.rejects(latestPackageVersion("core", async () => { calls++; return new Response(null, {status: 429, headers: { "Retry-After": "60" }}); }), /429/);
  assert.equal(calls, 1);
  calls = 0;
  await assert.rejects(latestPackageVersion("core", async () => { calls++; return new Response(null, {status: 503, headers: { "Retry-After": "0" }}); }), /503/);
  assert.equal(calls, 2);
});
