import test from "node:test";
import assert from "node:assert/strict";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { UpdatePlan } from "../src/components/update-plan";
import { controlSource } from "../src/lib/automatic-control-state";
import { npmLockReport } from "../src/lib/updates/npm-maintenance";
import { summarizeProject } from "../src/lib/project-summary";
import { healthAt, healthFixture, healthUpdates } from "./project-health-fixture";

test("Verrou npm : sépare les copies directes et indirectes et ignore les versions hors inventaire", () => {
  const dependencies = { "@vendor/app": "^2" };
  const lock = JSON.stringify({ lockfileVersion: 3, packages: {
    "": { dependencies },
    "node_modules/@vendor/app": { version: "2.2.0", deprecated: "private-message" },
    "node_modules/peer/node_modules/@vendor/app": { version: "1.0.0", deprecated: "x" },
    "node_modules/other": { version: "1.0.0", deprecated: "x" },
    "node_modules/alias": { name: "foreign", version: "1.0.0", deprecated: "x" },
  } });
  const result = npmLockReport({ dependencies }, lock, [
    { name: "@vendor/app", version: "2.2.0" }, { name: "@vendor/app", version: "1.0.0" },
    { name: "other", version: "2.0.0" }, { name: "alias", version: "1.0.0" }
  ]);
  assert.deepEqual(result.deprecated, [{ name: "@vendor/app", version: "2.2.0", kind: "direct" },
    { name: "@vendor/app", version: "1.0.0", kind: "indirect" }]);
});

test("Alertes visibles dans le parc et la fiche uniquement pour le contrôle courant", () => {
  const detail = healthFixture(), state = healthUpdates();
  const target = state.runs[0].targets[0];
  state.targets = [target];
  state.runs = [];
  state.automaticControls = [{ targetId: target.id, checkedAt: healthAt, attemptedAt: healthAt,
    checks: [], updates: [], warnings: [], identity: controlSource(target, detail)!.identity,
    securityCoverage: { scope: "dependencies", limitations: [], deprecatedPackages: [
      { kind: "indirect", name: "old-library", version: "1.0.0" },
      { kind: "indirect", name: "old-library", version: "1.0.0" },
    ] } }];
  const notices = () => summarizeProject(detail.project, detail, state).maintenanceAlerts;
  const html = () => renderToStaticMarkup(createElement(UpdatePlan, { detail, state, selected: [], disabled: false, onToggle() {} }));
  assert.deepEqual(notices(), ["Dépendance indirecte obsolète"]);
  assert.match(html(), /old-library@1.0.0.*npm explain/);
  state.automaticControls[0].checkedAt = "2020-01-01T00:00:00Z";
  assert.deepEqual(notices(), []);
  state.automaticControls[0].checkedAt = healthAt;
  state.automaticControls[0].identity = "ancien";
  assert.doesNotMatch(html(), /old-library/);
  assert.deepEqual(notices(), []);
  target.sourceBlock = "Mise à jour bloquée. src/view.ts, ligne 5 (TS2339). Propriété introuvable.";
  assert.deepEqual(notices(), ["Code à adapter"]);
  assert.equal(html().split("src/view.ts").length, 2);
});
