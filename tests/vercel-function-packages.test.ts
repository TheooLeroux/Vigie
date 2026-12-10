import "./auth-fixture";
import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readPrebuiltFunctionPackages } from "../src/lib/updates/vercel-function-packages";
import { scanAutomaticTarget } from "../src/lib/automatic-controls";
import { healthUpdates } from "./project-health-fixture";

const dep = "dpl_Test", project = "prj_Test";
type File = { name: string; type: string; uid?: string; children?: File[] };
const dir = (name: string, ...children: File[]): File => ({ name, type: "directory", children });
function fixture() {
  const blobs = new Map<string, Buffer>();
  function file(name: string, contents: string) {
    const bytes = Buffer.from(contents);
    const uid = createHash("sha1").update(bytes).digest("hex");
    blobs.set(uid, bytes);
    return { type: "file", name, uid };
  }
  const pkg = file("package.json", '{"name":"example","version":"1.0.0"}');
  const app = file("package.json", '{"name":"app","version":"2.0.0"}');
  const config = file(".vc-config.json", '{"runtime":"nodejs24.x","handler":"index.js"}');
  const folder = dir("index.func", config, file("index.js", ""), app,
    dir("node_modules",dir("example", pkg)));
  const lambda = { name: "index", type: "lambda", uid: "fn1" };
  const tree = [dir("src", dir(".vercel", dir("output", dir("functions", folder)))), dir("out", lambda)];
  const meta = { readyState: "READY", prebuilt: true, id: dep, projectId: project, lambdas: [{ output: [{ functionName: "fn1" }] }] };
  async function get(path: string) {
    if (path === "/v13/deployments/"+dep) return meta;
    if (path === "/v6/deployments/"+dep+"/files") return tree;
    assert.ok(path.startsWith("/v8/deployments/"+dep+"/files/"));
    const bytes = blobs.get(path.split("/").pop()!)!;
    return { data: bytes.toString("base64") };
  }
  return { get, blobs, tree, meta, lambda, pkg };
}

test("Rattacher au livrable ses manifestes réellement livrés, y compris le workspace", async () => {
  const f = fixture();
  const result = await readPrebuiltFunctionPackages(project,dep,f.get);
  assert.deepEqual(result, [{ route: "index", runtime: "nodejs24.x", functionId: "fn1", packages: [
    { name: "app", version: "2.0.0" }, { name: "example", version: "1.0.0" },
  ] }]);
  f.blobs.set(f.pkg.uid, Buffer.from('{"name":"example","version":"9.9.9"}'));
  await assert.rejects(readPrebuiltFunctionPackages(project,dep,f.get), /vérifiable/);
});

test("Refuser les fichiers hors du projet, du build préconstruit ou de la fonction listée", async () => {
  const f = fixture();
  await assert.rejects(readPrebuiltFunctionPackages("prj_Other",dep,f.get), /vérifiable/);
  f.meta.prebuilt = false;
  await assert.rejects(readPrebuiltFunctionPackages(project,dep,f.get), /vérifiable/);
  f.meta.prebuilt = true;
  f.lambda.uid = "other";
  await assert.rejects(readPrebuiltFunctionPackages(project,dep,f.get), /vérifiable/);
});

test("Le contrôle habituel conserve les sources et l’inventaire par fonction ensemble", async () => {
  const target = { ...healthUpdates().runs[0].targets[0], provider: "vercel" as const, remoteId: project };
  const baseline = { checks: [], updates: [], warnings: [], securityCoverage: { scope: "dependencies" as const, limitations: [], packages: 5 } };
  const readers = { dependencies: async () => baseline, railway: async () => { throw Error("Railway"); } } as unknown as NonNullable<Parameters<typeof scanAutomaticTarget>[2]>;
  const source = { identity: "test", deploymentId: dep, prebuilt: true as const, commit: "a".repeat(40) };
  const observe = () => readPrebuiltFunctionPackages(project,dep,fixture().get);
  const report = await scanAutomaticTarget(target,source,readers,observe);
  assert.equal(report.securityCoverage?.packages, 5);
  assert.equal(report.securityCoverage?.functionPackages?.[0].packages.length, 2);
  assert.equal(report.securityCoverage?.deploymentId, dep);
  const git = await scanAutomaticTarget(target,{ ...source, prebuilt: undefined },readers,async () => {throw Error("Non préconstruit");});
  assert.equal(git.securityCoverage?.functionPackages, undefined);
});
