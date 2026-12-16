import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import YAML from "yaml";
import { controlSource } from "../src/lib/automatic-control-state";
import { projectHealth } from "../src/lib/project-health";
import { assessmentResultIsSafe, currentAssessmentResults, assessmentInterval, nodeAssessmentChanges } from "../src/lib/updates/assessment";
import { securityCheck } from "../src/lib/updates/security";
import { planDailyAssessments } from "../src/lib/updates/daily-assessments";
import { assessmentSchedule, interruptedAssessment, renewalAge } from "../src/lib/updates/assessment-schedule";
import { packageAdvisories } from "../src/lib/updates/advisories";
import { latestPackageVersion } from "../src/lib/updates/versions";
import { TemporaryReadError } from "../src/lib/api-error";
import { githubRequest } from "../src/lib/updates/github";
import { recordAssessmentAfterUpdate } from "../src/lib/updates/assessment-after-update";
import { ProjectMaintenanceSummary } from "../src/components/project-health-summary";
import type { UpdateRun } from "../src/lib/updates/types";
import { healthFixture, healthUpdates, healthRelease } from "./project-health-fixture";

function fixture(changes: string[] = []) {
  const detail = healthFixture(), now = new Date().toISOString();
  detail.railway![0].observedAt = now;
  const pkg = detail.railway![0].services[0].activeDeployments[0].evidence!.packages[0];
  pkg.version = "24.21.0"; pkg.release = { ...healthRelease, state: "available" };
  const state = healthUpdates();
  state.targets = state.runs[0].targets; state.runs = [];
  const identity = controlSource(state.targets[0], detail)!.identity;
  state.automaticControls = [{ targetId: state.targets[0].id, identity, attemptedAt: now, checkedAt: now, checks: [], warnings: [], updates: ["library : 1.0.0 → 9.0.0 (catalogue)"] }];
  state.assessment = { id: "assessment", purpose: "assessment", projectId: detail.project.id, stage: "completed", createdAt: now, updatedAt: now, actor: { name: "Bilan", email: "" }, targets: state.targets, assessmentSources: { [state.targets[0].id]: identity }, results: [{ targetId: state.targets[0].id, name: "Backend", stage: "completed", message: "Proposition testée.", warnings: [], assessment: { changes } }], message: "Aucune installation." };
  return { detail, state, now };
}

test("Bilan : une combinaison actuelle validée remplace les estimations du catalogue sans annoncer une installation", () => {
  const { detail, state } = fixture();
  assert.equal(currentAssessmentResults(detail, state).length, 1);
  assert.equal(projectHealth(detail, state).updates.length, 0);
  const html = renderToStaticMarkup(createElement(ProjectMaintenanceSummary, { detail, updates: state }));
  assert.match(html, /Aucune meilleure version validée/);
  assert.doesNotMatch(html, /Mises à jour disponibles|9\.0\.0/);
  assert.match(html, /Aucune installation ni publication automatique/);
});

test("Bilan NES App : un contrôle final avec réserve distingue la correction du blocage ESLint", () => {
  const { detail, state } = fixture(["Verrou actualisé"]);
  const result = state.assessment!.results[0];
  const glob = { id: "CVE-2026-118773", aliases: [], package: "glob", version: "13.0.6", severity: "moderate" as const, scope: "backend" };
  const minimatch = { ...glob, id: "CVE-2026-118764", package: "minimatch", version: "10.2.6", explanation: "ESLint 10.14.0 exige la branche 10. Le correctif commence en 11.0.1." };
  const initial = securityCheck("OSV", "before", "backend", [glob, minimatch]);
  const rejected = securityCheck("OSV", "candidate", "backend", [minimatch]);
  const final = { ...rejected, status: "warning" as const, blockers: undefined, npmRetained: [minimatch] };
  result.checks = [initial, rejected];
  assert.equal(assessmentResultIsSafe(result), false);
  result.checks.push(final);
  assert.equal(assessmentResultIsSafe(result), true);
  const blockedImage = securityCheck("Trivy", "candidate", "Image finale", [{ ...glob, package: "zlib", version: "1.3.2-r1" }]);
  result.checks.push(blockedImage);
  assert.equal(assessmentResultIsSafe(result), false);
  result.checks.push(securityCheck("Trivy", "candidate", "Image finale", []));
  assert.equal(assessmentResultIsSafe(result), true);
  const html = renderToStaticMarkup(createElement(ProjectMaintenanceSummary, { detail, updates: state }));
  assert.match(html, /Failles npm corrigées dans la proposition.*glob \(CVE-2026-118773\)/);
  assert.match(html, /Failles npm qui resteraient après la mise à jour/);
  assert.match(html, /ESLint 10\.14\.0 exige la branche 10\. Le correctif commence en 11\.0\.1/);
});

test("Bilan : seules les propositions testées sont comptées pour le bloc validé", () => {
  const { detail, state } = fixture(["library : 1.0.0 → 1.2.0"]);
  assert.deepEqual(projectHealth(detail, state).updates, ["Backend · library : 1.0.0 → 1.2.0"]);
  const html = renderToStaticMarkup(createElement(ProjectMaintenanceSummary, { detail, updates: state }));
  assert.match(html, /Propositions validées avant installation/);
  assert.doesNotMatch(html, /9\.0\.0/);
});

test("Bilan : expiration, déploiement différent et maintenance plus récente invalident la proposition", () => {
  for (const change of ["age", "deployment", "update", "source", "failed"] as const) {
    const { detail, state, now } = fixture(["library : 1.0.0 → 1.2.0"]);
    if (change === "age") state.assessment!.updatedAt = new Date(Date.now() - assessmentInterval - 1).toISOString();
    if (change === "deployment") detail.railway![0].services[0].activeDeployments[0].id = "different";
    if (change === "update") state.runs.push({ ...state.assessment!, purpose: undefined, id: "installation", updatedAt: new Date(Date.parse(now) + 1000).toISOString() });
    if (change === "source") state.assessment!.results[0].assessment!.sourceCommit = "c".repeat(40);
    if (change === "failed") state.assessment!.results[0].stage = "failed";
    assert.equal(currentAssessmentResults(detail, state).length, 0, change);
    assert.ok(!projectHealth(detail, state).updates.some(update => update.includes("1.2.0")), change);
  }
});

test("Bilan : un rapport partiel ne valide pas les autres blocs", () => {
  const { detail, state } = fixture();
  state.assessment!.stage = "failed";
  const second = structuredClone(detail.railway![0].services[0]);
  second.id = "second"; second.name = "Second";
  detail.railway![0].services.push(second);
  state.targets.push({ ...state.targets[0], id: "second", remoteId: second.id, name: second.name });
  state.assessment!.results.push({ targetId: "second", name: "Second", stage: "failed", warnings: [], message: "Tests en échec." });
  assert.equal(projectHealth(detail, state).assessedServices, 1);
  assert.ok(projectHealth(detail, state).updates.some(update => update.includes("Second")));
  assert.match(renderToStaticMarkup(createElement(ProjectMaintenanceSummary, { detail, updates: state })), /Bilan partiel|À actualiser/);
});

test("Plan quotidien : projets archivés exclus, installation en cours différée, échec isolé", async () => {
  const projects = ["ready", "busy", "empty", "broken", "archived"].map(id => ({ ...healthFixture().project, id, lifecycle: id === "archived" ? "archived" as const : "active" as const }));
  const seen: string[] = [];
  const result = await planDailyAssessments({ projects: async () => projects, expire: async () => {}, start: async (raw, _dispatch, options) => {
    const id = (raw as { projectId: string }).projectId;
    seen.push(id); assert.equal(options?.assessment, true);
    assert.equal(options.requestId, undefined);
    if (id === "broken") throw new Error("isolated");
    if (id === "empty") return { ...fixture().state.assessment!, id, targets: [], results: [] };
    return { ...fixture().state.assessment!, id, purpose: id === "busy" ? undefined : "assessment", stage: id === "busy" ? "checking" : "queued" } as UpdateRun;
  } });
  assert.deepEqual(seen, ["ready", "busy", "empty", "broken"]);
  assert.deepEqual(result, { runs: ["ready"], noEligibleTarget: 1, deferred: 1, failed: 1 });
});

test("Un nouveau bilan du parc reste sans installation et possède une clé par projet et par exécution", async () => {
  const project = healthFixture().project;
  const seen: string[] = [];
  for (const batch of ["123", "123", "124"]) await planDailyAssessments({
    projects: async () => [project, { ...project, id: "other" }], expire: async () => {},
    start: async (_raw, _dispatch, options) => {
      assert.equal(options?.assessment, true);
      seen.push(options.requestId!);
      return fixture().state.assessment!;
    },
  }, undefined, batch);
  assert.deepEqual(seen.slice(0, 2), seen.slice(2, 4));
  assert.equal(new Set(seen).size, 4);
});

test("La reprise des exclusions cible uniquement les projets concernés et reste sans installation", async () => {
  const projects = ["ok", "empty", "mixed"].map(id => ({ ...healthFixture().project, id }));
  const run = fixture().state.assessment!;
  const seen: string[] = [];
  await planDailyAssessments({ projects: async () => projects, expire: async () => {},
    start: async (raw, _dispatch, options) => {
      assert.equal(options?.assessment, true);
      seen.push((raw as { projectId: string }).projectId);
      return run;
    } }, undefined, "123", true, async () => new Map([
      ["ok", { runs: [], assessment: run }],
      ["mixed", { runs: [], assessment: { ...run, excludedTargets: [{ targetId: "x", name: "x", reason: "bloqué" }] } }],
      ["empty", { runs: [], assessment: { ...run, results: [], targets: [] } }],
    ]));
  assert.deepEqual(seen, ["empty", "mixed"]);
});

test("Bilan historique sans cible : le résultat affiche le périmètre à qualifier", () => {
  const { detail, state } = fixture();
  state.assessment!.targets = [];
  state.assessment!.results = [];
  const html = renderToStaticMarkup(createElement(ProjectMaintenanceSummary, { detail, updates: state }));
  assert.match(html, /Bilan quotidien · Aucun service admissible/);
  assert.doesNotMatch(html, /Aucune meilleure version validée/);
});

test("Renouvellement sur 24 h glissantes, avant expiration et indépendamment de minuit UTC", () => {
  const end = Date.parse("2026-12-15T23:59:00Z");
  const run = { ...fixture().state.assessment!, updatedAt: new Date(end).toISOString() };
  assert.equal(assessmentSchedule(null), "renew");
  assert.equal(assessmentSchedule(run, end + 120000), "wait");
  assert.equal(assessmentSchedule(run, end + renewalAge - 1), "wait");
  assert.equal(assessmentSchedule(run, end + renewalAge), "renew");
  assert.equal(assessmentSchedule(run, end + 31 * 3600000), "renew");
  for (const stage of ["checking", "queued", "attention"] as const)
    assert.equal(assessmentSchedule({ ...run, stage }, end + 2 * assessmentInterval), "wait");
});

test("Reprises espacées et bornées, sans assimiler un refus de sécurité ou un accueil HTTP 500 à une panne npm", () => {
  const run = fixture().state.assessment!;
  const end = Date.parse(run.updatedAt), minute = 60000;
  run.stage = "failed";
  const result = run.results[0];
  result.stage = "failed";
  result.message = "Catalogue npm de @eslint/js temporairement indisponible (HTTP 502).";
  const at = (minutes: number) => assessmentSchedule(run, end + minutes * minute);
  assert.equal(at(29), "wait");
  assert.equal(at(30), "retry");
  run.assessmentRetry = { previousId: "last", attempt: 1 };
  assert.equal(at(179), "wait");
  assert.equal(at(180), "retry");
  run.assessmentRetry.attempt = 2;
  assert.equal(at(600), "wait");
  assert.equal(at(1440), "renew");
  delete run.assessmentRetry;
  for (const message of ["Accueil HTTP 500", "TS2305", "Sécurité bloquée", "Catalogue npm de x temporairement indisponible (HTTP 403)."]) {
    result.message = message;
    assert.equal(at(600), "wait");
  }
  result.message = "Erreur réseau";
  result.retryReadAfterSeconds = 7200;
  assert.equal(at(119), "wait");
  assert.equal(at(120), "retry");
  run.results.push({ ...result, retryReadAfterSeconds: undefined, message: "Tests en échec." });
  assert.equal(at(600), "wait");
  run.results.pop();
  run.results[0].retryReadAfterSeconds = 90000;
  assert.equal(at(1440), "wait");
  run.message = interruptedAssessment;
  run.results = [];
  assert.equal(at(30), "retry");
  run.assessmentOrigin = "maintenance";
  assert.equal(at(60), "wait");
});

test("Les lectures npm, OSV et GitHub respectent Retry-After sans réessayer les refus d’accès", async () => {
  for (const read of [
    (transport: typeof fetch) => latestPackageVersion("x", transport),
    (transport: typeof fetch) => packageAdvisories([{ name: "x", version: "1.0.0" }], transport),
    (transport: typeof fetch) => githubRequest("/repos/qa/test", "fake", "GET", undefined, transport),
  ]) {
    let count = 0;
    await assert.rejects(read(async () => {
      count++;
      return new Response(null, { status: 429, headers: { "Retry-After": "7200" } });
    }), error => error instanceof TemporaryReadError && error.delay === 7200000);
    assert.equal(count, 1);
    await assert.rejects(read(async () => new Response(null, {status: 403})), error => !(error instanceof TemporaryReadError));
  }
  await assert.rejects(githubRequest("/repos/qa/test", "fake", "POST", {}, async () => new Response(null, {status: 502})),
    error => !(error instanceof TemporaryReadError));
});

test("Passage horaire : seuls les projets à renouveler sont préparés, y compris si un autre échoue", async () => {
  const base = fixture().state.assessment!;
  const projects = ["fresh", "old", "new", "busy", "broken"].map(id => ({ ...healthFixture().project, id }));
  const seen: string[] = [];
  const result = await planDailyAssessments({ projects: async () => projects, expire: async () => {},
    start: async (raw, _dispatch, options) => {
      const id = (raw as {projectId: string}).projectId;
      assert.equal(options?.scheduledAssessment, true);
      assert.equal(options.assessment, true);
      seen.push(id);
      if (id === "broken") throw new Error();
      return { ...base, id, stage: "queued" };
    } }, undefined, undefined, false, async () => new Map([
      ["fresh", {runs: [], assessment: base}],
      ["old", {runs: [], assessment: {...base, updatedAt: new Date(Date.now() - assessmentInterval).toISOString()}}],
      ["busy", {runs: [], assessment: {...base, stage: "checking"}}],
    ]), true);
  assert.deepEqual(seen, ["old", "new", "broken"]);
  assert.deepEqual(result, {runs: ["old", "new"], failed: 1, deferred: 2, noEligibleTarget: 0});
});

test("Workflow horaire : les reprises conservent la finalité obligatoire assessment", async () => {
  const daily = YAML.parse(await readFile(".github/workflows/vigie-daily-assessments.yml", "utf8"));
  const update = YAML.parse(await readFile(".github/workflows/vigie-updates.yml", "utf8"));
  assert.equal(daily.on.schedule[0].cron, "17 * * * *");
  assert.match(daily.jobs.plan.steps.at(-1).env.VIGIE_ASSESSMENT_SCHEDULED, /github.event_name == 'schedule'/);
  assert.equal(daily.on.workflow_dispatch.inputs.due.default, false);
  assert.equal(daily.on.workflow_dispatch.inputs.project.type, "string");
  assert.equal(daily.on.workflow_dispatch.inputs.fresh.default, false);
  assert.match(daily.jobs.plan.steps.at(-1).env.VIGIE_ASSESSMENT_PROJECT, /inputs\.project/);
  assert.equal(daily.jobs.assess.with.assessment, true);
  assert.equal(daily.jobs.assess.strategy["max-parallel"], 2);
  assert.equal(update.on.workflow_call.inputs.assessment.default, false);
  assert.match(update.jobs.update.steps.at(-1).env.VIGIE_UPDATE_EXPECT_PURPOSE, /assessment/);
});

test("Propositions : un verrou changé sans version directe modifiée reste une amélioration, seules les versions du bloc sont exposées", () => {
  const target = healthUpdates().runs[0].targets[0];
  const result = nodeAssessmentChanges(target, { dependencies: { lib: "1.0.0" } }, { dependencies: { lib: "1.0.0" } }, ["backend/package-lock.json", "frontend/package.json"]);
  assert.deepEqual(result, ["Verrou des dépendances actualisé et validé."]);
});

test("Après maintenance : seule l’observation du déploiement réellement contrôlé produit un bilan actuel", async () => {
  for (const changed of [false, true]) {
    const detail = healthFixture(); detail.railway![0].observedAt = new Date().toISOString();
    const run = healthUpdates().runs[0];
    if (changed) detail.railway![0].services[0].activeDeployments[0].id = "different";
    const reports: UpdateRun[] = [];
    await recordAssessmentAfterUpdate(run, { detail: async () => detail, targets: async () => run.targets, save: async report => { reports.push(report); } });
    assert.equal(reports.length, changed ? 0 : 1);
    if (!changed) {
      assert.equal(reports[0].assessmentOrigin, "maintenance");
      assert.deepEqual(reports[0].results[0].assessment!.changes, []);
      assert.equal(currentAssessmentResults(detail, { ...healthUpdates(), targets: run.targets, runs: [run], assessment: reports[0] }).length, 1);
    }
  }
});
