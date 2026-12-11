import "./auth-fixture";
import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { createProject, transaction } from "../src/lib/db";
import { createProjectSchema } from "../src/lib/validation";
import { saveHostingConnection } from "../src/lib/hosting-connections";
import { applyDiscoverySnapshot, hostingDiscovery } from "../src/lib/hosting-discovery";
import { relayedWordPressSql, refreshWordPressWeb, wordpressWebSignature, verifyWordPressWebSignature, wordpressWebCheckBody } from "../src/lib/updates/wordpress-web-check";
import { POST } from "../src/app/api/maintenance/wordpress/route";

process.env.VIGIE_CONNECTOR_ENCRYPTION_KEY = randomBytes(32).toString("hex");
test("Contrôle web distant : signature liée au corps, fraîcheur et actions strictement limitées à la lecture", () => {
  const body = JSON.stringify({ installationId: randomUUID(), action: "observe" });
  const time = String(Math.floor(Date.now() / 1000)), signature = wordpressWebSignature(body, time);
  assert.doesNotThrow(() => verifyWordPressWebSignature(body, time, signature));
  assert.throws(() => verifyWordPressWebSignature(body + " ", time, signature), /non autorisé/);
  assert.throws(() => verifyWordPressWebSignature(body, String(Number(time) - 120), signature), /non autorisé/);
  assert.throws(() => verifyWordPressWebSignature(body, time, "0".repeat(64)), /non autorisé/);
  assert.throws(() => wordpressWebCheckBody.parse({ installationId: randomUUID(), action: "update" }));
  assert.throws(() => wordpressWebCheckBody.parse({ installationId: randomUUID(), action: "inventory", url: "https://another-site.test" }));
});
test("une indisponibilité SQL transitoire est revérifiée, un refus d’accès est définitif", async t => {
  const installationId = randomUUID(), projectId = randomUUID();
  let calls = 0, status = 503;
  t.mock.method(globalThis, "fetch", async () => ++calls === 1 ? new Response(null, {status}) :
    Response.json({action:"sql-version",installationId,projectId,version:"11.4.14",observedAt:new Date().toISOString()}));
  assert.equal(await relayedWordPressSql("https://vigie.test", projectId, installationId), "11.4.14");
  assert.equal(calls, 2);
  calls = 0; status = 403;
  await assert.rejects(relayedWordPressSql("https://vigie.test", projectId, installationId), /HTTP 403/);
  assert.equal(calls, 1);
});
test("Le contrôle SQL exige la réponse récente de la même installation et du même projet", async t => {
  const installationId = randomUUID(), projectId = randomUUID(), origin = "https://vigie.example.test";
  const receipt = { installationId, projectId, action: "sql-version", observedAt: new Date().toISOString(), version: "11.4.14" };
  let reply = receipt;
  t.mock.method(globalThis, "fetch", async (_input: unknown, options: RequestInit) => {
    assert.deepEqual(JSON.parse(String(options.body)), { action: "sql-version", installationId, projectId });
    return Response.json(reply);
  });
  assert.equal(await relayedWordPressSql(origin, projectId, installationId), receipt.version);
  for (const change of [{ installationId: randomUUID() }, { projectId: randomUUID() }, { observedAt: new Date(0).toISOString() }, { version: "" }]) {
    reply = { ...receipt, ...change };
    await assert.rejects(relayedWordPressSql(origin, projectId, installationId));
  }
});

test("Route de contrôle : refus des appels anonymes et des corps excessifs avant tout accès à un site", async () => {
  const r = await POST(new Request("https://vigie.example.test/api/maintenance/wordpress", { method: "POST", body: "{}" }));
  assert.equal(r.status, 401);
  const large = await POST(new Request("https://vigie.example.test/api/maintenance/wordpress", { method: "POST", body: "x".repeat(2049) }));
  assert.equal(large.status, 413);
});

test("Route de contrôle : un corps signé mais mal formé donne une erreur de saisie", async () => {
  const body = "{";
  const timestamp = String(Math.floor(Date.now() / 1000));
  const response = await POST(new Request("https://vigie.example.test/api/maintenance/wordpress", {
    method: "POST",
    body,
    headers: { "X-Vigie-Time": timestamp, "X-Vigie-Signature": wordpressWebSignature(body, timestamp) },
  }));
  assert.equal(response.status, 400);
  assert.equal((await response.json()).error, "JSON invalide.");
});

test("Le runner reconnaît un incident connu uniquement pour l’observation signée de la bonne installation", async t => {
  const old = process.env.VIGIE_WORDPRESS_CONTROL_URL;
  process.env.VIGIE_WORDPRESS_CONTROL_URL = "https://vigie.example.test";
  t.after(() => { if (old) process.env.VIGIE_WORDPRESS_CONTROL_URL = old; else delete process.env.VIGIE_WORDPRESS_CONTROL_URL; });
  const site = { remoteId: randomUUID() };
  let installationId = site.remoteId;
  let status = 200;
  t.mock.method(globalThis, "fetch", async () => Response.json({ ok: false, installationId, outcome: "known" }, { status }));
  assert.equal(await refreshWordPressWeb(site), "known");
  for (const action of ["preflight", "postflight", "inventory"]) assert.equal(wordpressWebCheckBody.safeParse({ installationId, action }).success, false);
  installationId = randomUUID();
  await assert.rejects(refreshWordPressWeb(site));
  status = 503;
  await assert.rejects(refreshWordPressWeb(site));
});

test("Contrôle local : l’observation vérifie le rattachement avant de contacter le site", async () => {
  const controlUrl = process.env.VIGIE_WORDPRESS_CONTROL_URL;
  delete process.env.VIGIE_WORDPRESS_CONTROL_URL;
  try {
    await assert.rejects(refreshWordPressWeb({ remoteId: randomUUID() }), /Installation introuvable/);
  } finally {
    if (controlUrl !== undefined) process.env.VIGIE_WORDPRESS_CONTROL_URL = controlUrl;
  }
});

test("Contrôle WordPress : une tâche liée à un autre projet ou compte est refusée en local et à distance", async t => {
  const domain = "audit-wordpress.example.test";
  const root = "/home/auditwp/site";
  const host = await saveHostingConnection({ name: "Contrôle WordPress", endpoint: "https://gaz.o2switch.net:2083", username: "auditwp", secret: "fixture" });
  const project = await transaction(async () => {
    const item = await createProject("live", createProjectSchema.parse({ name: "Contrôle WordPress", url: "https://" + domain }));
    await applyDiscoverySnapshot(host, {
      observedAt: new Date().toISOString(),
      installations: [{ documentRoot: root, domains: [domain], aliases: [], kind: "wordpress", version: "6.8.3", inspectionError: null, suggestedEnvironment: "production" }],
    });
    return item;
  });
  const [site] = (await hostingDiscovery(host.id)).installations;
  assert.equal(site.project?.id, project.id);
  const target = { remoteId: site.id, projectId: project.id, connectionId: host.id, root };
  const fetch = t.mock.method(globalThis, "fetch", async () => { throw new Error("Aucun appel attendu"); });
  const previous = process.env.VIGIE_WORDPRESS_CONTROL_URL;
  try {
    for (const controlUrl of [undefined, "https://vigie.example.test"]) {
      if (controlUrl) process.env.VIGIE_WORDPRESS_CONTROL_URL = controlUrl;
      else delete process.env.VIGIE_WORDPRESS_CONTROL_URL;
      for (const difference of [{ projectId: randomUUID() }, { connectionId: randomUUID() }, { root: root + "-other" }]) {
        await assert.rejects(refreshWordPressWeb({ ...target, ...difference }), /rattachement WordPress a changé/);
      }
    }
    assert.equal(fetch.mock.callCount(), 0);
  } finally {
    if (previous === undefined) delete process.env.VIGIE_WORDPRESS_CONTROL_URL;
    else process.env.VIGIE_WORDPRESS_CONTROL_URL = previous;
  }
});
