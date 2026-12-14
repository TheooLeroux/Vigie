import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { scanPublishedStaticSite, staticDocument } from "../src/lib/updates/vercel-published-static";
import { StaticFileUnavailable } from "../src/lib/updates/vercel-static";
import type { UpdateTarget } from "../src/lib/updates/types";

const target = { provider: "vercel", mode: "archive", root: "", remoteId: "prj_static" } as UpdateTarget;
const deploymentId = "dpl_static";
const host = "example.vercel.app";
const html = '<!doctype html><style>body{margin:0}</style><script src="https://cdnjs.cloudflare.com/ajax/libs/jspdf/2.5.1/jspdf.umd.min.js"></script>';
const cdn = Buffer.from("fixture library");
function fixture() {
  const snapshot = { files: [{ path: "index.html", content: html }], limitations: [] };
  const dep = { id: deploymentId, readyState: "READY", target: "production", projectId: target.remoteId, url: host, lambdas: [{ readyState: "READY", output: [] }] };
  return {
    api: async (_target: UpdateTarget, path: string) => path.startsWith("/v4/") ? { deploymentId, projectId: target.remoteId } : dep,
    read: async () => snapshot,
    file: async (url: URL) => url.hostname === host ? Buffer.from(html) : cdn,
    digest: async () => createHash("sha256").update(cdn).digest("base64"),
    query: async () => [],
    latest: async () => "2.5.1",
  };
}

test("les commentaires et les métadonnées JSON ne constituent pas du JavaScript", () => {
  const doc = staticDocument('<!DOCTYPE html><!-- <script src="x"></script> --><script type="application/ld+json">{}</script>');
  assert.equal(doc.modern, true);
  assert.equal(doc.js, false);
  assert.equal(doc.references.size, 0);
});

test("seuls les octets livrés et reconnus sont envoyés à OSV", async () => {
  let queried = false;
  const io = fixture();
  const result = await scanPublishedStaticSite(target, deploymentId, host, { ...io, query: async packages => {
    queried = true;
    assert.deepEqual(packages.map(p => [p.name, p.version]), [["jspdf", "2.5.1"]]);
    return [{ id: "fixture-advisory", aliases: [], package: "jspdf", version: "2.5.1", severity: "high", usage: "runtime", scope: packages[0].origin }];
  } });
  assert.equal(queried, true);
  assert.deepEqual(result.securityCoverage?.staticSite?.languages, ["CSS", "HTML moderne (doctype HTML5)", "JavaScript"]);
  assert.equal(result.checks.length, 1);
  assert.equal(result.checks[0].findings[0].scope, target.root);
  assert.match(result.securityCoverage!.inventory![0].origin, /index\.html/);
  for (const missing of [true, false]) {
    const partial = await scanPublishedStaticSite(target, deploymentId, host, { ...io,
      file: async url => { if (url.hostname === host) return Buffer.from(html); if (missing) throw new StaticFileUnavailable(404); return Buffer.from("different"); },
      query: async () => { throw Error("unexpected OSV call"); },
    });
    assert.equal(partial.checks.length, 0);
    assert.deepEqual(partial.updates, []);
    assert.equal(partial.securityCoverage?.inventory?.length, 0);
    assert.match(partial.securityCoverage!.staticSite!.resourceWarnings[0], missing ? /HTTP 404/ : /non confirmé/);
  }
});

test("Catalogue CDN limité aux octets confirmés, sans rétrogradation ni perte du contrôle OSV", async () => {
  const io = fixture(), site = { ...target, name: "Site" };
  const report = await scanPublishedStaticSite(site, deploymentId, host, { ...io, latest: async name => {
    assert.equal(name, "jspdf"); return "4.2.1";
  } });
  assert.deepEqual(report.updates, ["Site · jspdf 2.5.1 → 4.2.1 (catalogue npm)"]);
  assert.equal(report.coverage, "partial");
  for (const version of ["2.5.1", "2.0.0"]) {
    const current = await scanPublishedStaticSite(site, deploymentId, host, { ...io, latest: async () => version });
    assert.deepEqual(current.updates, []);
  }
  const failed = await scanPublishedStaticSite(site, deploymentId, host, { ...io, latest: async () => { throw Error("offline"); } });
  assert.equal(failed.checks.length, 1);
  assert.equal(failed.sourceDigest, report.sourceDigest);
  assert.deepEqual(failed.updates, []);
  assert.match(failed.warnings.join(" "), /stable non confirmée/);
});

test("les références locales sont résolues depuis la base HTML et comparées aux fichiers vérifiés", async () => {
  const io = fixture();
  const page = '<base href="/js/"><script src="ok.js"></script><script src="absent.js"></script>';
  const files = [{path:"index.html", content:page}, {path:"js/ok.js", content:"foo()"}];
  const result = await scanPublishedStaticSite(target,deploymentId,host,{ ...io,
    read: async () => ({files, limitations:[]}),
    file: async url => Buffer.from(url.pathname.endsWith(".js") ? "foo()" : page),
  });
  const evidence = result.securityCoverage!.staticSite!;
  assert.equal(evidence.verifiedFiles?.length, 2);
  assert.equal(evidence.localReferences, 1);
  assert.equal(evidence.verifiedFiles?.[0].sha256, createHash("sha256").update(page).digest("hex"));
  assert.match(evidence.resourceWarnings[0], /locale/);
  assert.equal(result.coverage, "partial");
});

test("une promotion concurrente ou un fichier de production différent invalide le relevé", async () => {
  const io = fixture();
  let aliases = 0;
  await assert.rejects(scanPublishedStaticSite(target, deploymentId, host, { ...io, api: async (target, path) => {
    if (path.startsWith("/v4/") && ++aliases === 2) return { deploymentId: "dpl_new", projectId: target.remoteId };
    return io.api(target, path);
  } }), /changé de production/);
  await assert.rejects(scanPublishedStaticSite(target, deploymentId, host, { ...io, file: async () => Buffer.from("old page") }), /diffèrent/);
});

test("jsDelivr : le fichier npm versionné n’est analysé qu’après vérification de son empreinte", async () => {
  const io = fixture();
  const script = "https://cdn.jsdelivr.net/npm/chart.js@4.4.4/dist/chart.umd.js";
  const content = `<!doctype html><script src="${script}"></script>`;
  const result = await scanPublishedStaticSite(target, deploymentId, host, { ...io,
    read: async () => ({ files: [{ path: "index.html", content }], limitations: [] }),
    file: async url => {
      if (url.hostname === host) return Buffer.from(content);
      assert.equal(url.href, script);
      return cdn;
    },
    digest: async (pkg, path) => {
      assert.deepEqual([pkg.name, pkg.version, path], ["chart.js", "4.4.4", "/dist/chart.umd.js"]);
      return createHash("sha256").update(cdn).digest("base64");
    },
    query: async packages => {
      assert.deepEqual(packages.map(pkg => [pkg.name, pkg.version]), [["chart.js", "4.4.4"]]);
      return [];
    },
  });
  assert.match(result.securityCoverage!.inventory![0].origin, /jsDelivr/);
  assert.deepEqual(result.securityCoverage?.staticSite?.resourceWarnings, []);
  assert.equal(result.checks[0].status, "passed");
});

