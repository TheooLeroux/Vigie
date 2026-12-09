import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { gzipSync } from "node:zlib";
import { scanVercelCra } from "../src/lib/updates/vercel-cra";
import { confirmMappedPackage, lockedModule } from "../src/lib/updates/npm-mapped-sources";
import { securityCheck } from "../src/lib/updates/security";
import type { UpdateTarget, SecurityFinding } from "../src/lib/updates/types";

const target = { provider: "vercel", root: "", remoteId: "prj_cra" } as UpdateTarget;
const host = "fixture.vercel.app", deploymentId = "dpl_cra", commit = "1".repeat(40);
const finding: SecurityFinding = { id: "GHSA-router", aliases: ["CVE-1"], package: "react-router", version: "7.6.2", severity: "high", scope: target.root };

test("les modules réellement mappés sont recoupés avec leurs chemins npm, puis leurs avis sont fusionnés", async () => {
  const entrypoint = "/static/js/main.hash.js", stylesheet = "/static/css/main.hash.css";
  const files = new Map([
    ["/", '<script src="' + entrypoint + '"></script>'],
    [entrypoint, 'window.__reactRouterVersion="7.6.2";\n//# sourceMappingURL=main.hash.js.map'],
    [stylesheet, "/*\n! tailwindcss v3.4.17 | MIT License | https://tailwindcss.com\n*/"],
    [entrypoint + ".map", JSON.stringify({ version: 3, file: entrypoint.slice(1), mappings: "AAAA,CAAA,CCAA",
      sources: ["../node_modules/react-router/index.js", "../node_modules/react-router/node_modules/cookie/src/index.ts", "../node_modules/unused/entry.js"],
      sourcesContent: ["router", "cookie", "unused"] })],
  ]);
  const baseline = { checks: [securityCheck("OSV", "before", "racine", [finding])], warnings: [], updates: [],
    securityCoverage: { scope: "dependencies" as const, limitations: [], packages: 500 } };
  const packages = {
    "node_modules/react-router": { version: "7.6.2" },
    "node_modules/react-router/node_modules/cookie": { version: "1.0.2" },
    "node_modules/cookie": { version: "0.5.0" },
    "node_modules/unused": { version: "1.0.0" },
  };
  const io = {
    api: async (_: UpdateTarget, path: string) => path.startsWith("/v4") ? { projectId: target.remoteId, deploymentId } :
      path.startsWith("/v3") ? ["> react-scripts build", "150 kB build" + entrypoint, "8 kB build" + stylesheet].map(text => ({ text })) :
        { id: deploymentId, projectId: target.remoteId, readyState: "READY", target: "production",
          projectSettings: { framework: "create-react-app" }, meta: { githubCommitSha: commit } },
    file: async (url: URL) => Buffer.from(files.get(url.pathname) ?? ""),
    query: async () => [{ ...finding, id: "CVE-1", aliases: ["GHSA-router"], usage: "runtime" as const }],
    artifact: async (module: { name: string }, pkg: { version?: string }) => {
      assert.notEqual(module.name, "unused");
      return pkg.version;
    },
  };
  const observation = await scanVercelCra(target, deploymentId, commit, host, baseline, JSON.stringify({ packages }), io);
  assert.deepEqual(observation.securityCoverage?.craSite?.components.map(item => [item.name, item.version, item.advisories]), [
    ["tailwindcss", "3.4.17", 0], ["react-router", "7.6.2", 1], ["cookie", "1.0.2", 0],
  ]);
  assert.equal(observation.checks[0].findings.length, 1);
  assert.equal(observation.securityCoverage?.packages, 500);
  assert.equal(lockedModule(packages, "node_modules/another-parent/node_modules/cookie", "cookie")?.version, "0.5.0");
});

test("les octets npm doivent correspondre à l’intégrité du verrou et aux modules de la carte", async () => {
  function member(name: string, text: string) {
    const data = Buffer.from(text);
    const header = Buffer.alloc(512);
    header.write("package/" + name);
    header.write(data.length.toString(8).padStart(11, "0") + "\0", 124);
    header[156] = 48;
    return Buffer.concat([header, data, Buffer.alloc((512 - (data.length % 512)) % 512)]);
  }
  const archive = gzipSync(Buffer.concat([
    member("package.json", '{"name":"example","version":"1.0.0"}'), member("index.js", "fixture"), Buffer.alloc(1024),
  ]));
  const lock = { resolved: "https://registry.npmjs.org/example/-/example-1.0.0.tgz", version: "1.0.0",
    integrity: "sha512-" + createHash("sha512").update(archive).digest("base64") };
  const module = { name: "example", installed: "node_modules/example", files: new Map([["index.js", createHash("sha256").update("fixture").digest("hex")]]) };
  const transport: typeof fetch = async () => new Response(Uint8Array.from(archive));
  assert.equal(await confirmMappedPackage(module, lock, transport), "1.0.0");
  assert.equal(await confirmMappedPackage(module, { ...lock, integrity: "sha512-AAAA" }, transport), undefined);
  module.files.set("index.js", "different");
  assert.equal(await confirmMappedPackage(module, lock, transport), undefined);
});
