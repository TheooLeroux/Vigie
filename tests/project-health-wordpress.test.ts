import test from "node:test";
import assert from "node:assert/strict";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { projectHealth } from "../src/lib/project-health";
import { ProjectHealthSummary, ProjectMaintenanceSummary } from "../src/components/project-health-summary";
import { healthFixture, healthUpdates, healthCheck, healthAt } from "./project-health-fixture";
import type { SiteInventory, WordPressComponent } from "../src/lib/types";
import { wordpressSecurityVersions } from "../src/lib/updates/wordpress-security-key";
import { UpdateReadiness } from "../src/components/project-updates";
import { projectObservations } from "../src/lib/observation-freshness";
import { productionVersions } from "../src/lib/production-observation";
import { controlSource } from "../src/lib/automatic-control-state";
import { failedWordPressInspections } from "../src/lib/updates/assessment";
import { projectUpdateActions } from "../src/lib/updates/project-actions";
import { reviewBlockedService } from "../src/lib/updates/review-assessment";
import { repairReasons } from "../src/lib/updates/project-repair";

function component(slug: string, version: string, latestVersion = version): WordPressComponent {
  return { file: slug + "/main.php", slug, name: slug, version, latestVersion, updateState: version === latestVersion ? "current" : "available", updateCheckedAt: healthAt, updateSource: "wordpress", active: true, mustUse: false, autoUpdate: false, requiresPhp: null, requiresWordPress: null, template: null };
}
test("WordPress : une inspection échouée sur la production courante se résout par un nouveau bilan", () => {
  const {state,detail} = wordpressFixture();
  const run = state.runs[0];
  const target = { ...run.targets[0], provider:"o2switch" as const, root:detail.hosting![0].documentRoot, unavailable:null };
  state.targets = [target];
  state.runs = [];
  const result = {...run.results[0],targetId:target.id, stage:"failed" as const,message:"Échec du contrôle WordPress : command_failed"};
  state.assessment = {...run,targets:[target],stage:"failed",purpose:"assessment",updatedAt:new Date().toISOString(),
    assessmentSources:{[target.id]:controlSource(target,detail)!.identity}, results:[result]};
  state.failedInspectionIds = failedWordPressInspections(detail,state);
  assert.deepEqual(state.failedInspectionIds, [target.id]);
  assert.match(projectUpdateActions(state).reasons.get(target.id)!,/WP-CLI/);
  state.assessment.results[0].stage = "completed";
  assert.deepEqual(failedWordPressInspections(detail,state), []);
  state.assessment.results[0].stage = "failed";
  state.assessment.assessmentSources![target.id] = "ancien";
  assert.deepEqual(failedWordPressInspections(detail,state), []);
});
test("Une extension fermée est signalée seulement si le catalogue et l’inventaire concordent", () => {
  const {detail, inventory, state} = wordpressFixture();
  state.targets = [{ ...state.runs[0].targets[0], id: "wordpress:wordpress", provider: "o2switch" }];
  state.currentSecurity = [{ targetId: "wordpress:wordpress", versions: wordpressSecurityVersions(inventory),
    check: healthCheck(), warnings: [], closedPlugins: ["webtoffee", "absent"] }];
  assert.deepEqual(projectHealth(detail, state).maintenanceNotices?.[0]?.components, ["webtoffee 5.0.4 · active"]);
  inventory.plugins[1].version = "6.0.0";
  assert.deepEqual(projectHealth(detail, state).maintenanceNotices, []);
});
function wordpressFixture() {
  const detail = healthFixture(); detail.railway = [];
  const inventory: SiteInventory = { source: "wordpress-observer", observedAt: healthAt, lastAttemptAt: healthAt, error: null, wordpress: { version: "7.1.3", latestVersion: "7.1.3", updateState: "current", updateCheckedAt: healthAt, updateSource: "wordpress" }, php: null, site: null, configuration: null, database: null, plugins: [component("private-pro", "3.0.103", "3.0.124"), component("webtoffee", "5.0.4")], themes: [component("hello-elementor", "3.4.4", "3.5.1"), component("twentytwentyfive", "1.2", "1.5")], warnings: [] };
  detail.hosting = [{ id: "wordpress", connectionId: "hosting", connectionName: "o2switch", documentRoot: "/home/site/public_html", domains: [], aliases: [], kind: "wordpress", version: "7.1.3", observedAt: healthAt, firstSeenAt: healthAt, lastSeenAt: healthAt, missingSince: null, inspectionError: null, ignored: false, suggestedEnvironment: "production", observerConfigured: true, project: null, linkMethod: "manual", candidates: [], inventory }];
  const state = healthUpdates([]);
  Object.assign(state.runs[0].targets[0], { mode: "wordpress", remoteId: "wordpress", connectionId: "hosting" });
  state.runs[0].results[0].checks = [];
  state.runs[0].results[0].warnings = ["private-pro : catalogue privé, non identifié ou fermé ; extension conservée, couverture de sécurité limitée."];
  return { detail, inventory, state };
}

test("Une sauvegarde bloquée autorise uniquement une inspection WordPress sans installation", async () => {
  const { detail, state } = wordpressFixture();
  const run = state.runs[0], result = run.results[0];
  const target = { ...run.targets[0], root: detail.hosting![0].documentRoot, provider: "o2switch" as const,
    unavailable: repairReasons.backup, sourceBlock: repairReasons.backup };
  run.targets = [target]; run.purpose = "assessment"; run.reviewOnlyIds = [target.id];
  const identity = controlSource(target, detail)!.identity;
  run.assessmentSources = { [target.id]: identity };
  await reviewBlockedService(run, target, result, detail, { targetId: target.id, identity, attemptedAt: healthAt,
    checkedAt: healthAt, warnings: [], checks: [], updates: [], securityCoverage: { scope: "wordpress", packages: 2, limitations: [] } }, {
    wordpress: async (_site, inspection, _runId, assessment) => {
      assert.equal(assessment, true);
      inspection.stage = "completed";
      inspection.assessment = { changes: ["offre"] };
    },
  });
  assert.deepEqual(result.review?.offers, ["offre"]);
  assert.equal(result.preflightOnly, true);
  assert.equal(result.assessment, undefined);
  assert.equal(projectUpdateActions({ ...state, targets: [target] }).reasons.get(target.id), repairReasons.backup);
});

test("WordPress : seule une offre contrôlée du même thème remplace l’attente de confirmation", () => {
  const { state, detail, inventory } = wordpressFixture();
  const run = state.runs[0], target = { ...run.targets[0], id: "wordpress:wordpress", provider: "o2switch" as const, root: detail.hosting![0].documentRoot };
  state.targets = [target]; state.runs = [];
  const reason = "Aucune mise à jour officielle confirmée pour ce thème.";
  const item = { package: "themes/twentytwentyfive", version: "1.2", target: "1.5", reason, action: "Vérifier" };
  state.currentSecurity = [{ targetId: target.id, versions: wordpressSecurityVersions(inventory), manualUpdates: [item], warnings: [] }];
  const manual = () => projectHealth(detail, state).manualUpdates.some(r => r.label.includes("twentytwentyfive"));
  assert.equal(manual(), true);
  const changes = ["twentytwentyfive : 1.2 → 1.5"];
  state.assessment = { ...run, purpose: "assessment", stage: "completed", targets: [target],
    assessmentSources: { [target.id]: controlSource(target, detail)!.identity },
    results: [{ ...run.results[0], targetId: target.id, stage: "completed", assessment: { changes },
      checks: [healthCheck({ tool: "WPVulnerability", phase: "candidate", status: "warning", findings: [] })] }] };
  assert.equal(manual(), false);
  item.reason = "Thème personnalisé";
  assert.equal(manual(), true);
  item.reason = reason;
  changes[0] = "twentytwentyfive : 1.2 → 1.4";
  assert.equal(manual(), true);
  changes[0] = "twentytwentyfive : 1.2 → 1.5";
  state.assessment.assessmentSources![target.id] = "ancien";
  assert.equal(manual(), true);
});

test("Versions observées : PHP inconnu conserve WordPress et Railway exclut la recette", () => {
  const { detail, inventory } = wordpressFixture();
  detail.railway = healthFixture().railway;
  const railway = detail.railway![0];
  const preview = structuredClone(railway.services[0]);
  preview.environmentName = "Recette";
  preview.environmentId = "preview";
  preview.activeDeployments[0].evidence!.packages[0].version = "99.1.0";
  preview.activeDeployments[0].evidence!.packages[0].release!.securityUpdate = true;
  railway.services.push(preview);
  const versions = () => productionVersions(detail, Date.parse(healthAt));
  assert.equal(versions().length, 2);
  assert.deepEqual(versions().find(service => service.provider === "o2switch")?.components.map(item => item.version), ["7.1.3", null]);
  assert.deepEqual(versions().find(service => service.provider === "Railway")?.components.map(item => item.version), ["24.22.1"]);
  assert.ok(!projectHealth(detail).securityOtherAlerts.some(item => item.includes("99.1.0")));
  inventory.error = "Source WordPress indisponible";
  assert.deepEqual(versions().find(service => service.provider === "o2switch")?.components[0],
    { name: "WordPress", version: "7.1.3", source: "Fichiers de l’hébergement" });
});

test("L’inventaire HTTP 405 reste en erreur pendant le délai de reprise", () => {
  const { detail, inventory } = wordpressFixture();
  const now = Date.parse(inventory.lastAttemptAt);
  inventory.error = "Le connecteur WordPress n’est pas joignable (HTTP 405).";
  const [during] = projectObservations(detail, now + 5 * 60_000);
  assert.equal(during.status, "error");
  assert.equal(during.due, false);
  assert.equal(projectObservations(detail, now + 30 * 60_000)[0].due, true);
  inventory.error = "Erreur temporaire";
  assert.equal(projectObservations(detail, now + 5 * 60_000)[0].due, true);
});

test("WordPress : succès avec extension privée et deux thèmes restants explique les trois interventions", () => {
  const { detail, state } = wordpressFixture(), health = projectHealth(detail, state);
  assert.equal(health.updates.length, 3);
  assert.equal(health.manualUpdates.length, 3);
  const html = renderToStaticMarkup(createElement(ProjectMaintenanceSummary, { detail, updates: state }));
  assert.match(html, /Interventions manuelles requises/);
  assert.match(html, /Paquet officiel à confirmer par l’agent WordPress ou auprès de l’éditeur/);
  assert.match(html, /Paquet officiel à confirmer par l’agent WordPress/);
  assert.match(html, /Apparence → Thèmes/);
  assert.match(html, /hello-elementor/);
  assert.match(html, /twentytwentyfive/);
  assert.doesNotMatch(html, /Mises à jour disponibles|webtoffee/);
  detail.hosting![0].inventory!.plugins[0].version = "3.0.124";
  detail.hosting![0].inventory!.plugins[0].updateState = "current";
  assert.equal(projectHealth(detail, state).manualUpdates.length, 2, "une mise à jour extérieure effectivement observée disparaît du suivi");
});

test("WordPress : les mises à jour publiques restent disponibles et PHP est géré par l’hébergeur", () => {
  const { detail, inventory, state } = wordpressFixture();
  inventory.plugins.push(component("public-plugin", "1.0", "2.0"));
  inventory.php = { version: "8.2.0", scope: "web", sapi: "litespeed", extensions: [], limits: {}, release: { latestVersion: "8.2.35", updateAvailable: true, securityRelease: false, upstreamSupported: true, supportEndsAt: null, checkedAt: healthAt } };
  const health = projectHealth(detail, state);
  assert.equal(health.manualUpdates.length, 4);
  assert.equal(health.updates.length, 5);
  const html = renderToStaticMarkup(createElement(ProjectMaintenanceSummary, { detail, updates: state }));
  assert.match(html, /Mises à jour disponibles/);
  assert.match(html, /public-plugin : 1.0 → 2.0/);
  assert.match(html, /PHP est affiché uniquement/);
});

test("WordPress : WPVulnerability après installation montre les alertes applicables sans reprendre le candidat", () => {
  const { detail, inventory, state } = wordpressFixture();
  state.runs[0].results[0].checks = [
    healthCheck({ tool: "WPVulnerability", phase: "candidate", findings: [{ ...healthCheck().findings[0], package: "plugins/rejected", scope: undefined }] }),
    healthCheck({ tool: "WPVulnerability", phase: "after", findings: [
      { ...healthCheck().findings[0], package: "plugins/private-pro", version: "3.0.103", scope: undefined },
      { ...healthCheck().findings[0], id: "WPV-core", aliases: [], package: "wordpress/wordpress", version: "7.1.3", scope: undefined },
      { ...healthCheck().findings[0], id: "WPV-fixed", package: "plugins/webtoffee", version: "4.9.0", scope: undefined },
    ] }),
  ];
  assert.equal(projectHealth(detail, state).security.length, 2);
  const html = renderToStaticMarkup(createElement(ProjectHealthSummary, { detail, updates: state }));
  assert.match(html, /2 failles connues/);
  assert.doesNotMatch(html, /Aucune alerte connue|plugins\/rejected|plugins\/webtoffee/);
  inventory.wordpress!.version = "7.1.4";
  assert.equal(projectHealth(detail, state).security.length, 1);
});

test("WordPress : un ancien inventaire ne réannonce pas une extension déjà corrigée par le rapport gratuit", () => {
  const { detail, inventory, state } = wordpressFixture();
  inventory.plugins[1] = component("webtoffee", "4.9.0", "5.0.4");
  state.runs[0].results[0].checks = [healthCheck({ tool: "WPVulnerability", phase: "after", checkedAt: new Date(Date.parse(healthAt) + 60_000).toISOString(), findings: [] })];
  assert.equal(projectHealth(detail, state).updates.length, 0);
  assert.equal(projectHealth(detail, state).incomplete, true);
});

test("WordPress : un inventaire récent ne rend pas actuels des flux de mises à jour expirés", () => {
  const { detail, inventory } = wordpressFixture();
  for (const item of [inventory.wordpress!, ...inventory.plugins, ...inventory.themes]) item.updateCheckedAt = new Date(Date.now() - 25 * 3600_000).toISOString();
  assert.equal(projectObservations(detail)[0].status, "fresh");
  assert.equal(projectObservations(detail)[0].expiredCatalogs, 5);
  assert.equal(projectHealth(detail).updates.length, 0);
  assert.match(renderToStaticMarkup(createElement(ProjectMaintenanceSummary, { detail })), /Relevés à vérifier/);
});

test("WordPress : contrôle actuel remplace le faux positif historique, y compris sans exécution préalable", () => {
  const { detail, inventory, state } = wordpressFixture();
  state.targets = state.runs[0].targets;
  state.targets[0].root = detail.hosting![0].documentRoot;
  state.runs[0].results[0].checks = [healthCheck({ tool: "WPVulnerability", phase: "after", findings: [{ ...healthCheck().findings[0], package: "plugins/private-pro", version: "3.0.103", scope: undefined }] })];
  state.currentSecurity = [{ targetId: "target", versions: wordpressSecurityVersions(inventory), warnings: [], check: healthCheck({ tool: "WPVulnerability", phase: "before", findings: [] }) }];
  assert.equal(projectHealth(detail, state).security.length, 0);
  state.runs = [];
  state.currentSecurity[0].check!.findings = [{ ...healthCheck().findings[0], package: "plugins/private-pro", version: "3.0.103", scope: undefined }];
  assert.equal(projectHealth(detail, state).security.length, 1, "la détection ne nécessite aucune mise à jour");
  const observedAt = new Date().toISOString();
  inventory.observedAt = observedAt;
  state.currentSecurity[0].check!.checkedAt = observedAt;
  state.currentSecurity[0].manualUpdates = [{ package: "plugins/private-pro", version: "3.0.103", reason: "Catalogue privé.", action: "Consulter l’éditeur." }];
  const html = renderToStaticMarkup(createElement(ProjectHealthSummary, { detail, updates: state }));
  const packageSummary = html.split('<details class="security-findings-package">')[1]?.split("</summary>")[0] || "";
  assert.match(packageSummary, /plugins\/private-pro.*Intervention manuelle requise.*Élevée.*1 signalement/);
  const rowSummary = html.split('<details class="security-finding"><summary>')[1]?.split("</summary>")[0] || "";
  assert.match(rowSummary, /Intervention manuelle/);
  inventory.plugins[0].version = "3.0.124";
  assert.equal(projectHealth(detail, state).security.length, 0, "un contrôle portant sur d’autres versions n’est pas réutilisé");
  assert.doesNotMatch(renderToStaticMarkup(createElement(ProjectHealthSummary, { detail, updates: state })), /Aucune alerte connue/);
});

test("WordPress : contrôle indisponible ne présente pas de confirmation de sécurité", () => {
  const { detail, inventory, state } = wordpressFixture();
  state.targets = state.runs[0].targets;
  state.currentSecurity = [{ targetId: "target", versions: wordpressSecurityVersions(inventory), warnings: [], error: "Fournisseur indisponible" }];
  const html = renderToStaticMarkup(createElement(ProjectHealthSummary, { detail, updates: state }));
  assert.match(html, /Contrôle de sécurité indisponible/);
  assert.doesNotMatch(html, /Aucune alerte connue/);
});

test("WordPress : le résumé distingue la configuration actuelle de l’ancien échec", () => {
  const { detail, state } = wordpressFixture();
  state.runs[0].stage = "failed";
  state.runs[0].results[0].checks = [healthCheck({tool:"WPVulnerability",status:"blocked"})];
  state.targets = state.runs[0].targets;
  state.enabled = false;
  state.disabledReason = "L’exécuteur de maintenance n’est pas connecté à cette instance de Vigie.";
  let html = renderToStaticMarkup(createElement(ProjectMaintenanceSummary,{detail,updates:state}));
  assert.match(html, /Maintenance non activée/);
  assert.match(html, /exécuteur de maintenance n’est pas connecté/);
  assert.doesNotMatch(html, /Dernière tentative WordPress bloquée|Combinaison sûre non validée/);
  state.enabled = true;
  state.targets[0].unavailable = "Le contrôle de l’agent a expiré.";
  html = renderToStaticMarkup(createElement(ProjectMaintenanceSummary,{detail,updates:state}));
  assert.match(html, /Vérification technique requise/);
  state.targets[0].unavailable = null;
  html = renderToStaticMarkup(createElement(ProjectMaintenanceSummary,{detail,updates:state}));
  assert.match(html, /Interventions manuelles requises/);
});

test("WordPress : les correctifs manuels ne gonflent pas le compteur automatique", () => {
  const {detail,inventory,state} = wordpressFixture();
  state.targets = state.runs[0].targets;
  state.currentSecurity = [{targetId:"target",versions:wordpressSecurityVersions(inventory),warnings:state.runs[0].results[0].warnings,check:healthCheck({tool:"WPVulnerability",phase:"before",findings:[{...healthCheck().findings[0],package:"plugins/private-pro",version:"3.0.103",scope:undefined,fixedVersions:["3.0.124"]}]})}];
  const health = projectHealth(detail,state);
  assert.equal(health.manualSecurityFixes.length,1);
  const html = renderToStaticMarkup(createElement(ProjectMaintenanceSummary,{detail,updates:state}));
  assert.match(html,/Interventions manuelles requises/);
  assert.match(html,/Correctifs de sécurité à traiter manuellement/);
  assert.doesNotMatch(html,/1 correctif\(s\) ou mise\(s\) à jour à examiner/);
  state.currentSecurity[0].warnings=[];
  state.runs[0].results[0].warnings=[];
  state.currentSecurity[0].manualUpdates=[{package:"plugins/private-pro",version:"3.0.103",reason:"Fichiers personnalisés",action:"Reporter les modifications avec le développeur"}];
  assert.equal(projectHealth(detail,state).manualSecurityFixes.length,1,"une extension personnalisée est conservée même sans avertissement de catalogue privé");
});

test("Disponibilité : les composants manuels n’empêchent pas un WordPress techniquement prêt", () => {
  const {state} = wordpressFixture();
  state.targets = state.runs[0].targets;
  state.runs[0].results[0].manualUpdates = [{package:"plugins/private-pro",version:"3",reason:"Privé",action:"Intervention manuelle"}];
  let html = renderToStaticMarkup(createElement(UpdateReadiness,{state}));
  assert.match(html,/WordPress est prêt pour une maintenance/);
  assert.match(html,/extensions et les thèmes compatibles/);
  assert.match(html,/Le cœur WordPress conserve sa version/);
  state.enabled = false;
  state.disabledReason = "Exécuteur déconnecté.";
  state.targets[0].unavailable = "Le contrôle de l’agent a expiré.";
  html = renderToStaticMarkup(createElement(UpdateReadiness,{state}));
  assert.match(html,/Maintenance non activée/);
  assert.match(html,/Exécuteur déconnecté/);
  assert.match(html,/Vérification technique/);
  assert.doesNotMatch(html,/0 service|WordPress est prêt/);
});
