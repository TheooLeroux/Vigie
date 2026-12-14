import "./auth-fixture";
import assert from "node:assert/strict";
import { Readable } from "node:stream";
import test from "node:test";
import { createProject } from "../src/lib/db";
import { monitoredPublicUrl } from "../src/lib/fleet-availability";
import { cabinesHost } from "../src/lib/updates/fastify-function-inventory";
import { availabilityState, fleetDispatchState, observeFleetAvailability, readFleetAvailability, recordGithubScheduledCheck } from "../src/lib/fleet-availability";
import { readPublicHtmlTitle } from "../src/lib/public-production";
import { createProjectSchema } from "../src/lib/validation";

test("seule la racine du domaine de l’API Fastify utilise sa route de santé", () => {
  const origin = "https://" + cabinesHost;
  assert.equal(monitoredPublicUrl(origin + "/?a=b"), origin + "/sante");
  assert.equal(monitoredPublicUrl(origin + "/other"), origin + "/other");
  assert.equal(monitoredPublicUrl(origin + ".example.org/"), origin + ".example.org/");
  assert.equal(monitoredPublicUrl("http://" + cabinesHost), null);
});

test("La surveillance conserve les états par URL pour tous les projets actifs", async t => {
  const add = (name: string, url: string, lifecycle: "active" | "archived" = "active") =>
    createProject("live", createProjectSchema.parse({ name, url, lifecycle }));
  const home = await add("Site témoin", "https://watch.example.test/connexion");
  await add("API témoin", "https://api.example.test/");
  await add("Sans URL", "");
  await add("Historique", "https://archive.example.test/", "archived");
  const sample = t.mock.fn(async (url: string, title?: boolean) => {
    assert.ok(title);
    return url.includes("api.") ? { status: 404 } : { status: 200, htmlTitle: true };
  });
  const fleet = await observeFleetAvailability("123", sample);
  assert.ok(fleet);
  assert.equal(fleet.projects.length, 3);
  assert.equal(sample.mock.callCount(), 2);
  assert.equal(fleet.projects.find(project => project.id === home.id)?.targets[0].htmlTitle, true);
  assert.equal(fleet.projects.find(project => project.name === "API témoin")?.targets[0].state, "unavailable");
  assert.deepEqual(fleet.projects.find(project => project.name === "Sans URL")?.targets, []);
  assert.deepEqual(await readFleetAvailability(), JSON.parse(JSON.stringify(fleet)));
  assert.equal(availabilityState(403), "protected");
  assert.equal(availabilityState(429), "rate-limited");
  assert.equal(availabilityState(302), "redirect");
});

test("La réservation GitHub expire pour permettre le retour au secours", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() + 40 * 60_000 });
  assert.deepEqual(await fleetDispatchState(), { githubPrimary: false, healthDue: false });
  await observeFleetAvailability("123", async () => ({ status: 200 }));
  await recordGithubScheduledCheck();
  assert.deepEqual(await fleetDispatchState(), { githubPrimary: true, healthDue: false });
  t.mock.timers.tick(5 * 60_000);
  assert.deepEqual(await fleetDispatchState(), { githubPrimary: false, healthDue: true });
  t.mock.timers.tick(25 * 60_000);
  assert.deepEqual(await fleetDispatchState(), { githubPrimary: false, healthDue: false });
});

test("Le titre HTML est détecté sur plusieurs fragments avec une lecture bornée", async () => {
  const read = (...chunks: string[]) => readPublicHtmlTitle(Readable.from(chunks.map(chunk => Buffer.from(chunk))));
  assert.equal(await read("<tit", "le>Site témoin</title>"), true);
  assert.equal(await read("<title> </title>"), false);
  assert.equal(await read(" ".repeat(32768), "<title>Trop loin</title>"), false);
});
