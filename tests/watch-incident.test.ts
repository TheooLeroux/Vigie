import "./auth-fixture";
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { parse } from "yaml";
import { recordWatchFailure } from "../src/lib/watch-incident";
import { reportWatchResult } from "../scripts/watch-workflow-result";
import { automaticControlDue } from "../src/lib/automatic-control-state";
import { queueWatchAlert, claimWatchAlerts } from "../src/lib/watch-alerts";

test("Surveillance sur 24 h : un seul échec GitHub pour une sonde en HTTP 405", async () => {
  const start = Date.parse("2026-11-25T10:00:00Z");
  let previous: ReturnType<typeof recordWatchFailure> | undefined;
  let red = 0, retries = 0;
  for (let tick = 0; tick < 288; tick++) {
    const now = start + tick * 300_000;
    if (previous && now < Date.parse(previous.incident.retryAt)) continue;
    previous = recordWatchFailure(previous, "Sonde indisponible (HTTP 405)", now);
    retries++;
    red += await reportWatchResult("Inventaires WordPress", { checked: 0, failed: Number(previous.opened), known: Number(!previous.opened), deferred: 0 }, "");
  }
  assert.equal(red, 1);
  assert.equal(retries, 5);
  assert.equal(previous?.incident.openedAt, new Date(start).toISOString());
  assert.equal(previous?.incident.attempts, retries);
});

test("Délais transitoires, Retry-After, reprise d’un ancien incident et nouvelle version", () => {
  let now = Date.now();
  let prior: ReturnType<typeof recordWatchFailure> | undefined;
  for (const minutes of [5, 15, 60, 360, 360]) {
    prior = recordWatchFailure(prior, "Délai dépassé", now);
    assert.equal(Date.parse(prior.incident.retryAt) - now, minutes * 60_000);
    now += minutes * 60_000;
  }
  const later = now + 12 * 3600_000;
  const legacy = recordWatchFailure({ error: "interdit", lastAttemptAt: new Date(now - 86_400_000).toISOString() }, "HTTP 403", now, later);
  assert.equal(legacy.opened, false);
  assert.equal(Date.parse(legacy.incident.retryAt), later);
  const schedule = { incident: legacy.incident, identity: "A", attemptedAt: new Date(now).toISOString(), error: "HTTP 403" };
  assert.equal(automaticControlDue(schedule, "A", later - 1), false);
  assert.equal(automaticControlDue(schedule, "A", later), true);
  assert.equal(automaticControlDue(schedule, "B", now), true);
  assert.equal(automaticControlDue(schedule, "A", now, true), true);
});

test("Les ouvertures découvertes hors GitHub sont réclamées une fois dans leur périmètre", async () => {
  await queueWatchAlert("wordpress", "site-a", "a");
  await queueWatchAlert("wordpress", "site-a", "a");
  await queueWatchAlert("wordpress", "site-b", "b");
  assert.equal(await claimWatchAlerts("railway"), 0);
  assert.equal(await claimWatchAlerts("wordpress", "b"), 1);
  assert.deepEqual((await Promise.all([claimWatchAlerts("wordpress"), claimWatchAlerts("wordpress")])).sort(), [0, 1]);
});

test("Un relevé Railway annulé ne déclenche pas son analyse et laisse Vercel indépendant", async () => {
  const { observations, providers } = parse(await readFile(".github/workflows/vigie-wordpress-agents.yml", "utf8")).jobs;
  const marker = observations.steps.at(-1);
  assert.equal(marker.id, "observed");
  assert.match(marker.if, /success\(\)/);
  assert.match(marker.run, /\$\{VIGIE_CONTROL_PROVIDER\}=true/);
  assert.equal(observations.env.VIGIE_CONTROL_PROVIDER, "${{ matrix.provider }}");
  for (const host of providers.strategy.matrix.provider) {
    assert.equal(observations.outputs[host], "${{ steps.observed.outputs." + host + " }}");
  }
  const plan = providers.steps.find((s: { id?: string }) => s.id === "plan");
  assert.ok(plan.if.includes("&& (inputs.project_id != '' || needs.observations.outputs[matrix.provider] == 'true')"));
  assert.match(providers.steps.find((s: { id?: string }) => s.id === "scanners").if, /steps\.plan\.outputs\.needed == 'true'/);
});

test("Le workflow séquence les dépendances WordPress et garde les pannes d’exécution visibles", async () => {
  const workflow = parse(await readFile(".github/workflows/vigie-wordpress-agents.yml", "utf8"));
  assert.equal(workflow.on.schedule[0].cron, "2-59/5 * * * *");
  assert.equal(workflow.jobs.agents, undefined);
  assert.ok(workflow.jobs["wordpress-security"].needs.includes("wordpress-observations"));
  for (const id of ["wordpress-security", "providers"]) {
    const steps = workflow.jobs[id].steps;
    assert.match(steps.find((s: { id?: string }) => s.id === "scanners").if, /steps\.plan\.outcome == 'success'/);
    assert.match(steps.at(-1).if, /steps\.scanners\.outcome == 'success'/);
    assert.equal(steps.at(-1)["continue-on-error"], undefined);
  }
  assert.equal(await reportWatchResult("Un contrôle indisponible", { checked: 4, failed: 1, deferred: 0, known: 2 }, ""), 1);
  assert.equal(await reportWatchResult("Un contrôle différé", { checked: 4, failed: 0, deferred: 1, known: 2 }, ""), 0);
});
