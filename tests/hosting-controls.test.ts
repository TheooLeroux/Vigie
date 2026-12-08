import "./auth-fixture";
import test from "node:test";
import assert from "node:assert/strict";
import { reconcileHostingConnections, hostingControlIssue } from "../src/lib/hosting-controls";
import { ApiError } from "../src/lib/http";
import { readO2switchVersions } from "../src/lib/connectors/o2switch-versions";
import { createProject } from "../src/lib/db";
import { saveHostingConnection } from "../src/lib/hosting-connections";
import { applyDiscoverySnapshot, hostingDiscovery } from "../src/lib/hosting-discovery";
import { hostingStorage, readCatalogReports } from "../src/lib/hosting-storage";
import { collectO2switchProductionVersions } from "../src/lib/o2switch-version-observations";
import { createProjectSchema } from "../src/lib/validation";
import { readHeader } from "../src/lib/connectors/wordpress-files";

test("Contrôles hébergeurs : isoler les pannes et ignorer les comptes déconnectés", async () => {
  for (const provider of ["o2switch", "vercel", "railway"] as const) {
    const visited: string[] = [];
    const result = await reconcileHostingConnections(provider, {
      connections: async () => ["failed", "disconnected", "busy", "limited", "healthy"].map(id => ({ id, configured: id !== "disconnected" })),
      synchronize: async id => {
        visited.push(id);
        if (id === "failed") throw new Error("unavailable");
        if (id === "busy") throw new ApiError("busy", 409);
        if (id === "limited") throw new ApiError("recent", 429);
      },
    });
    assert.deepEqual(visited, ["failed", "busy", "limited", "healthy"]);
    assert.deepEqual(result, { checked: 1, failed: 1, known: 0, deferred: 2 });
  }
});

test("Contrôles hébergeurs : une ancienne observation ne constitue plus un accès vérifié", () => {
  const now = Date.now();
  const observation = (age: number) => ({ observedAt: new Date(now - age).toISOString(), connectionError: null });
  assert.equal(hostingControlIssue("Vercel", observation(60_000), now), null);
  assert.match(hostingControlIssue("Railway", observation(16 * 60_000), now) || "", /expiré/);
  assert.match(hostingControlIssue("Vercel", { ...observation(0), connectionError: "fixture-only" }, now) || "", /indisponible/);
  assert.match(hostingControlIssue("Vercel", { observedAt: "invalid", connectionError: null }, now) || "", /expiré/);
});

test("Versions o2switch : distinguer les paquets installés des versions résolues", async () => {
  const root = "/home/client/site";
  const file = (name: string) => ({ file: name, type: "file", size: 12 });
  const dir = (name: string) => ({ file: name, type: "dir", size: 0 });
  const directories = new Map([
    [root, [dir("vendor"), dir("htdocs"), file("composer.lock"), file(".env")]],
    [`${root}/vendor`, [dir("composer")]],
    [`${root}/vendor/composer`, [file("installed.json")]],
    [`${root}/htdocs`, [file("package-lock.json"), file("composer.json")]],
  ]);
  const opened: string[] = [];
  let broken = false;
  const client = {
    async list(path: string) {
      assert.ok(directories.has(path), path);
      return directories.get(path)!;
    },
    async readSource(base: string, name: string) {
      assert.equal(base, root);
      opened.push(name);
      if (name === "vendor/composer/installed.json") {
        return broken ? "incomplete" : JSON.stringify({
          packages: [{ name: "site/live-lib", version: "2.0.0" }, { name: "site/dev-tool", version: "1.1.0" }],
          "dev-package-names": ["site/dev-tool"],
        });
      }
      if (name === "composer.lock") return JSON.stringify({ packages: [{ name: "site/live-lib", version: "1.0.0" }] });
      if (name === "htdocs/package-lock.json") return JSON.stringify({ packages: {
        "": { dependencies: { widget: "~3.0.0" } }, "node_modules/widget": { version: "3.0.1" },
      } });
      assert.fail(`Fichier imprévu : ${name}`);
    },
  };
  const versions = await readO2switchVersions(client, root, true);
  assert.deepEqual(opened, ["vendor/composer/installed.json", "htdocs/package-lock.json"]);
  assert.deepEqual(versions.evidence.map(item => [item.source, ...item.components.map(pkg => [pkg.name, pkg.version, pkg.scope])]), [
    ["installed", ["site/live-lib", "2.0.0", "production"], ["site/dev-tool", "1.1.0", "development"]],
    ["lockfile", ["widget", "3.0.1", "production"]],
  ]);
  assert.deepEqual(versions.issues, ["htdocs/composer.json : aucune version résolue vérifiable."]);

  broken = true;
  const degraded = await readO2switchVersions(client, root, true);
  assert.deepEqual(degraded.evidence.map(item => [item.path, item.source]), [
    ["composer.lock", "lockfile"], ["htdocs/package-lock.json", "lockfile"],
  ]);
  assert.ok(degraded.issues.some(issue => issue.includes("inventaire installé illisible")));
});

test("Versions o2switch : le worker archive uniquement les installations actives en production", async t => {
  const encryptionKey = process.env.VIGIE_CONNECTOR_ENCRYPTION_KEY;
  process.env.VIGIE_CONNECTOR_ENCRYPTION_KEY = "3a".repeat(32);
  t.after(() => {
    if (encryptionKey === undefined) delete process.env.VIGIE_CONNECTOR_ENCRYPTION_KEY;
    else process.env.VIGIE_CONNECTOR_ENCRYPTION_KEY = encryptionKey;
  });
  const host = await saveHostingConnection({
    name: "Inventaire test", endpoint: "https://gaz.o2switch.net:2083", username: "testuser",
    authMode: "token", secret: "jeton-de-test",
  });
  const root = "/home/testuser/public_html";
  const current = await createProject("live", createProjectSchema.parse({ name: "Dolibarr", url: "https://erp.example.org/" }));
  const former = await createProject("live", createProjectSchema.parse({ name: "Ancien site", url: "https://former.example.org/" }));
  const staging = await createProject("live", createProjectSchema.parse({ name: "Préversion", url: "https://staging.example.org/" }));
  const observedAt = new Date().toISOString();
  await applyDiscoverySnapshot(host, {
    observedAt,
    installations: ([
      { documentRoot: root, domains: ["erp.example.org"], kind: "dolibarr", version: "15.0.2", suggestedEnvironment: "production" },
      { documentRoot: root + "/previous", domains: ["former.example.org"], kind: "static", version: null, suggestedEnvironment: "production" },
      { documentRoot: root + "/staging", domains: ["staging.example.org"], kind: "php", version: null, suggestedEnvironment: "staging" },
    ] as const).map(site => ({ ...site, domains: [...site.domains], aliases: [], inspectionError: null })),
  });
  const sites = (await hostingDiscovery(host.id)).installations;
  assert.equal(sites.find(site => site.domains.includes("staging.example.org"))?.project?.id, staging.id);
  const previous = sites.find(site => site.domains.includes("former.example.org"))!;
  const active = sites.find(site => site.project?.id === current.id)!;
  await (await hostingStorage()).prepare("INSERT INTO wordpress_catalog VALUES(?,?,?)").run(
    `production:routing:1:${former.id}`, JSON.stringify({ host: "former.example.org", held: [`o2switch:${previous.id}`] }), observedAt,
  );
  const opened: string[] = [];
  t.mock.method(globalThis, "fetch", async (input: string, init?: RequestInit) => {
    const url = new URL(input);
    const dir = url.searchParams.get("dir");
    const file = url.searchParams.get("file");
    assert.equal(url.origin, "https://gaz.o2switch.net:2083");
    assert.equal(init?.method, "GET");
    assert.ok([root, root + "/vendor", root + "/vendor/composer"].includes(dir!));
    opened.push(file ?? dir!);
    const data = file
      ? { content: JSON.stringify({ packages: [{ name: "example/package", version: "1.2.3" }], "dev-package-names": [] }) }
      : [{ file: dir === root ? "vendor" : dir === root + "/vendor" ? "composer" : "installed.json", type: dir!.endsWith("/composer") ? "file" : "dir", size: 12 }];
    return Response.json({ result: { status: 1, data } });
  });
  const summary = await collectO2switchProductionVersions();
  assert.equal(summary.checked, 1);
  assert.equal(summary.failed, 0);
  assert.equal(opened.at(-1), "installed.json");
  const key = `production:versions:o2switch:1:${active.id}`;
  const report = (await readCatalogReports<Record<string, unknown>>([key])).get(key);
  assert.equal(report?.projectId, current.id);
  assert.deepEqual(report?.application, { kind: "dolibarr", version: "15.0.2", observedAt });
  assert.deepEqual(report?.evidence, [{
    path: "vendor/composer/installed.json", source: "installed",
    components: [{ name: "example/package", version: "1.2.3", ecosystem: "Packagist", scope: "production", direct: false }],
  }]);
  const calls = opened.length;
  assert.equal((await collectO2switchProductionVersions()).deferred, 1);
  assert.equal(opened.length, calls);
});

test("Versions o2switch : WordPress est inventorié depuis cPanel même sans sonde", async t => {
  const encryptionKey = process.env.VIGIE_CONNECTOR_ENCRYPTION_KEY;
  process.env.VIGIE_CONNECTOR_ENCRYPTION_KEY = "3a".repeat(32);
  t.after(() => {
    if (encryptionKey === undefined) delete process.env.VIGIE_CONNECTOR_ENCRYPTION_KEY;
    else process.env.VIGIE_CONNECTOR_ENCRYPTION_KEY = encryptionKey;
  });
  const host = await saveHostingConnection({
    name: "WordPress par cPanel", endpoint: "https://gaz.o2switch.net:2083", username: "testwp",
    authMode: "token", secret: "jeton-de-test",
  });
  const project = await createProject("live", createProjectSchema.parse({ name: "WordPress", url: "https://wp-example.example.org/" }));
  const root = "/home/testwp/public_html";
  await applyDiscoverySnapshot(host, {
    observedAt: new Date().toISOString(),
    installations: [
      { documentRoot: root, domains: ["wp-example.example.org"], aliases: [], inspectionError: null, kind: "wordpress", version: "6.9.4", suggestedEnvironment: "production" },
      { documentRoot: root + "/unlinked", domains: ["unlinked.example.org"], aliases: [], inspectionError: null, kind: "wordpress", version: "6.9.4", suggestedEnvironment: "production" },
    ],
  });
  const site = (await hostingDiscovery(host.id)).installations.find(site => site.project?.id === project.id)!;
  assert.equal(site.observerConfigured, false);
  const file = (name: string) => ({ file: name, type: "file", size: 40 });
  const folders = new Map([
    [`${root}/wp-content/plugins`, [file("catalogue.php")]],
    [`${root}/wp-content/mu-plugins`, [file("custom.php"), file("vigie-observer.php")]],
    [`${root}/wp-content/themes`, [
      { file: "exemple", type: "dir", size: 0 },
      { file: "theme-local", type: "dir", size: 0 },
    ]],
  ]);
  const contents = new Map([
    [`${root}/wp-includes/version.php`, "<?php\n$wp_version = '6.9.4';"],
    [`${root}/wp-content/plugins/catalogue.php`, "<?php /* Plugin Name: Catalogue\n * Version: 2.3.4 */"],
    [`${root}/wp-content/mu-plugins/custom.php`, "<?php\n// Script local sans en-tête."],
    [`${root}/wp-content/themes/exemple/style.css`, "/* Theme Name: Exemple\n * Version: 1.2.3 */"],
    [`${root}/wp-content/themes/theme-local/style.css`, "/* Thème local sans en-tête WordPress. */"],
  ]);
  const calls = t.mock.method(globalThis, "fetch", async (input: string, init?: RequestInit) => {
    const url = new URL(input);
    assert.equal(url.origin, "https://gaz.o2switch.net:2083");
    assert.equal(init?.method, "GET");
    const dir = url.searchParams.get("dir");
    const filename = url.searchParams.get("file");
    const key = filename ? dir + "/" + filename : dir!;
    const data = filename ? { content: contents.get(key) } : folders.get(key);
    assert.ok(filename ? contents.has(key) : folders.has(key), key);
    return Response.json({ result: { status: 1, data } });
  });
  const summary = await collectO2switchProductionVersions(project.id);
  assert.deepEqual(summary, { checked: 1, failed: 0, known: 0, deferred: 0, limited: 1 });
  assert.equal(calls.mock.callCount(), folders.size + contents.size);
  const key = `production:versions:o2switch:1:${site.id}`;
  const report = (await readCatalogReports<Record<string, any>>([key])).get(key);
  assert.equal(report?.application.version, "6.9.4");
  assert.equal(report?.version, 2);
  assert.equal(report?.wordpress.source, "cpanel-files");
  assert.deepEqual(report?.wordpress.plugins, [
    { file: "catalogue.php", name: "Catalogue", version: "2.3.4" },
    { file: "custom.php", name: "custom.php", version: null },
  ]);
  assert.deepEqual(report?.wordpress.themes, [
    { file: "exemple/style.css", name: "Exemple", version: "1.2.3" },
    { file: "theme-local/style.css", name: "theme-local", version: null },
  ]);
  assert.equal(report?.wordpress.runtime, null);
  assert.ok(report?.issues.includes("custom.php : version non déclarée."));
  assert.ok(report?.issues.includes("theme-local/style.css : version non déclarée."));
  assert.equal(readHeader("/* Plugin Name: Exemple\r\n * Version: \r\n * Requires PHP: 8.2 */", "Version"), null);

  const secondRun = await collectO2switchProductionVersions();
  assert.equal(secondRun.checked, 0);
  assert.equal(secondRun.failed, 0);
  assert.equal(calls.mock.callCount(), folders.size + contents.size);
});
