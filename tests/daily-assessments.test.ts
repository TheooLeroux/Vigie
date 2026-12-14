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

test("Workflow quotidien : une exécution journalière réutilise les validations avec la finalité obligatoire assessment", async () => {
  const daily = YAML.parse(await readFile(".github/workflows/vigie-daily-assessments.yml", "utf8"));
  const update = YAML.parse(await readFile(".github/workflows/vigie-updates.yml", "utf8"));
  assert.equal(daily.on.schedule[0].cron, "17 3 * * *");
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
