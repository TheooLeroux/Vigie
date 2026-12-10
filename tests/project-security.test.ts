import test from "node:test";
import assert from "node:assert/strict";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { projectHostingLabels, publicHosting } from "../src/lib/production-observation";
import { projectSecurity, normalizedVulnerabilities } from "../src/lib/project-security";
import { summarizeProject } from "../src/lib/project-summary";
import { compareProjectSeverity, projectSeverityCounts } from "../src/lib/project-severity";
import { controlSource, controlInterval } from "../src/lib/automatic-control-state";
import type { AutomaticControl } from "../src/lib/automatic-control-state";
import { healthCheck, healthFixture, healthUpdates, healthRelease } from "./project-health-fixture";
import type { SecurityFinding, UpdateState } from "../src/lib/updates/types";
import { ProjectSecurityBadge } from "../src/components/project-security-badge";
import { ProjectHealthSummary } from "../src/components/project-health-summary";
import { npmDependencyUsage } from "../src/lib/updates/dependency-usage";
import { railpackImageIdentity, railpackImageReport } from "../src/lib/updates/railpack-image-report";
import type { VercelDeployment } from "../src/lib/vercel-types";
import { astroScopeLimitation, sharedWorkspaceCoverage, sharedWorkspaceFinding, unversionedGoogleFonts } from "../src/lib/vercel-security-scope";
import { sourceSnapshotScopeLimitation } from "../src/lib/updates/source-files";

function fixture(findings = healthCheck().findings) {
  const detail = healthFixture(), target = healthUpdates().runs[0].targets[0], now = new Date().toISOString();
  detail.railway![0].observedAt = now;
  const report: AutomaticControl = { targetId: target.id, identity: controlSource(target, detail)!.identity, attemptedAt: now, checkedAt: now, checks: [healthCheck({ phase: "before", checkedAt: now, findings })], updates: [], warnings: [], securityCoverage: { scope: "dependencies", packages: 30, limitations: [] } };
  const state: UpdateState = { enabled: false, targets: [target], runs: [], automaticControls: [report] };
  return { detail, target, report, state };
}

function vercelFixture() {
  const { detail, target, report, state } = fixture([]);
  detail.railway = [];
  Object.assign(target, { id: "vercel:connection:static", provider: "vercel", mode: "archive", remoteId: "static",
    root: "", repository: null, branch: null, environmentId: null, name: "Site exemple" });
  const now = new Date().toISOString();
  const deployment: VercelDeployment = { id: "dpl_static", url: detail.project.url, state: "READY", target: "production",
    createdAt: now, framework: null, nodeBranch: null, repository: null, branch: null, commit: null, regions: [] };
  detail.vercel = [{ id: target.remoteId, name: target.name, teamId: "team", teamSlug: "team", teamName: "Team",
    framework: null, nodeBranch: null, rootDirectory: null, repository: null, productionBranch: null, domains: [],
    production: deployment, latest: deployment, excluded: false, clientSuggestion: null,
    connectionId: target.connectionId, connectionName: "Vercel", configured: true, connectionError: null,
    observedAt: now, missingSince: null, projectId: target.projectId, projectName: detail.project.name, clientName: null, linkMethod: "created" }];
  Object.assign(report, { targetId: target.id, identity: controlSource(target, detail)!.identity, checkedAt: now });
  return { detail, target, report, state, deployment, now };
}

test("Vue d’ensemble : le bloc HTML valide le périmètre des fichiers de production et conserve les avis détectés", () => {
  const { detail, report, state, deployment, now } = vercelFixture();
  const staticSite = { languages: ["CSS", "HTML moderne (doctype HTML5)", "JavaScript"], resourceWarnings: [] as string[],
    packageStatus: "Aucune bibliothèque tierce versionnée confirmée dans les fichiers contrôlés." };
  const evidence: NonNullable<AutomaticControl["securityCoverage"]> = { scope: "sources", source: "vercel", deploymentId: deployment.id,
    files: 2, filesRead: ["index.html", "mobile.html"], packages: 0, inventory: [],
    limitations: ["Code personnalisé hors périmètre."], staticSite };
  report.securityCoverage = evidence;
  Object.assign(report, { coverage: "partial", checks: [] });
  const render = () => renderToStaticMarkup(createElement(ProjectHealthSummary, { detail, updates: state }));
  const html = render();
  assert.match(html, /<h2>Site HTML statique<\/h2>/);
  assert.match(html, /Fichiers servis vérifiés/);
  assert.match(html, /2 fichiers vérifiés/);
  assert.match(html, /HTML moderne \(doctype HTML5\)/);
  assert.match(html, /Aucune dépendance versionnée détectée/);
  assert.doesNotMatch(html, /0\/1 service|Aucune vulnérabilité connue/);
  assert.equal(projectSecurity(detail, state).status, "covered");
  assert.equal(projectSecurity(detail, state).label, "Fichiers servis vérifiés");

  evidence.packages = 1;
  evidence.inventory = [{ name: "library", version: "1.0.0", origin: "index.html" }];
  staticSite.packageStatus = "1 avis connu sur les versions servies.";
  report.checks = [healthCheck({ phase: "before", scope: "", checkedAt: now, findings: healthCheck().findings.map(finding => ({ ...finding, scope: "" })) })];
  assert.match(render(), /1 faille connue/);
  assert.match(render(), /library 1\.0\.0/);
  assert.match(render(), /CVE-2026-12345/);
  staticSite.resourceWarnings.push("Bibliothèque sans version confirmée.");
  assert.equal(projectSecurity(detail, state).status, "partial");

  detail.vercel![0].production = { ...deployment, id: "dpl_other" };
  assert.doesNotMatch(render(), /Fichiers servis vérifiés|security-static-site/);
  assert.equal(projectSecurity(detail, state).status, "stale");
});

test("Apex : le statut distingue le réglage Node et les sources de l’archive vérifiée", () => {
  const { detail, target, report, state, deployment, now } = vercelFixture();
  target.remoteId = detail.vercel![0].id = "prj_JCmCVnSFt2kHAztq9jVuAQ8l1rCy";
  deployment.nodeBranch = "24.x";
  deployment.analysis = { status: "observed", checkedAt: now, truncated: false, languages: ["JavaScript"],
    runtimes: [{ name: "nodejs", functions: 2 }], technologies: [] };
  target.vercelArchive = { deploy: deployment.id, kind: "empty", count: 10,
    tree: "87a5d5e36811ff64cd11c559bf1f49da4424bce49be489f082e2e5644c69346e" };
  report.identity = controlSource(target, detail)!.identity;
  report.checks[0].status = "passed";
  report.securityCoverage = { scope: "sources", source: "vercel", deploymentId: deployment.id, packages: 0,
    filesRead: ["api/book.js", "api/contact.js", "lib/submissions.js", "package.json", "package-lock.json"],
    limitations: [sourceSnapshotScopeLimitation] };

  const label = "Sources vérifiées · Node 24.x géré par Vercel";
  const summary = summarizeProject(detail.project, detail, state);
  assert.equal(summary.unknownLabel, label);
  assert.equal(summary.coverageStatus, "covered");
  assert.match(renderToStaticMarkup(createElement(ProjectHealthSummary, { detail, updates: state })), /Sources vérifiées · Node 24\.x géré par Vercel/);

  target.vercelArchive.tree = "d".repeat(64);
  assert.equal(projectSecurity(detail, state).status, "partial");
});

test("Astro : Google Fonts seul laisse le périmètre des pages et du verrou couvert", () => {
  const { detail, report, state, deployment } = vercelFixture();
  const astroSite = { host: "example.test", pages: 2, languages: ["HTML"], stylesheets: 1, scripts: 0,
    components: [{ name: "astro", version: "6.4.6", origin: "Générateur", advisories: 0 }],
    resources: [unversionedGoogleFonts] };
  report.securityCoverage = { scope: "dependencies", deploymentId: deployment.id, limitations: [astroScopeLimitation], astroSite };
  const covered = projectSecurity(detail, state);
  assert.equal(covered.status, "covered");
  assert.ok(covered.services[0].limitations.includes(unversionedGoogleFonts));
  astroSite.scripts = 1;
  assert.equal(projectSecurity(detail, state).status, "partial");
  astroSite.scripts = 0;
  astroSite.resources.push("Autre ressource externe non confirmée.");
  assert.equal(projectSecurity(detail, state).status, "partial");
});

test("Next.js : le verrou partagé est rapproché du relevé d’installation du même déploiement", () => {
  const { detail, target, report, state, deployment, now } = vercelFixture();
  const commit = "a".repeat(40);
  deployment.commit = commit;
  deployment.repository = target.repository = "example/app";
  report.identity = controlSource(target, detail)!.identity;
  report.sourceQualification = { schema: 1, repository: target.repository, family: "node", root: "", commit, sharedLock: true,
    lock: "pnpm-lock.yaml", manifests: ["package.json"], scripts: [], checkedAt: now };
  report.securityCoverage = { scope: "dependencies", deploymentId: deployment.id, limitations: [sharedWorkspaceCoverage[0]],
    nextSite: { host: "example.test", path: "/", components: [], node: {}, limitations: ["Fonctions à inventorier."] },
    lockVersions: [{ name: "library", version: "1.0.0" }, { name: "other", version: "2.0.0" }] };
  const shared = { ...healthCheck().findings[0], scope: "", kind: "unconfirmed" as const, explanation: sharedWorkspaceFinding };
  report.checks = [healthCheck({ phase: "before", scope: "Verrou partagé du dépôt · ", checkedAt: now,
    findings: [shared, { ...shared, id: "CVE-2026-6789", aliases: [], package: "other", version: "2.0.0" }] })];
  assert.equal(projectSecurity(detail, state).status, "partial");
  const manifest = { schema: "vigie-build-installed-v2" as const, manager: "pnpm" as const, managerVersion: "10.0.0",
    environment: "production" as const, projectId: target.remoteId, deploymentId: deployment.id, commit, builtAt: now,
    nodeVersion: "24.0.0", installedCount: 1, packages: [{ name: "library", version: "1.0.0", instances: 1 }] };
  detail.vercelInstalled = { manifest, runId: null, digest: "a".repeat(64), checkedAt: now };
  const covered = projectSecurity(detail, state);
  assert.equal(covered.status, "covered");
  assert.equal(covered.count, 1);
  assert.equal(covered.signals.length, 0);
  assert.deepEqual(covered.services[0].limitations, ["Fonctions à inventorier."]);
  manifest.deploymentId = "dpl_previous";
  assert.equal(projectSecurity(detail, state).status, "partial");
  manifest.deploymentId = deployment.id;
  manifest.packages[0].version = "1.1.0";
  assert.equal(projectSecurity(detail, state).status, "partial");
});

test("Railway : une première publication en cours laisse le contrôle en attente", () => {
  const { detail, state, report } = fixture([]);
  report.error = "Incident précédent";
  const service = detail.railway![0].services[0];
  const active = service.activeDeployments.pop()!;
  service.latestDeployment = { ...active, status: "DEPLOYING" };
  assert.equal(projectSecurity(detail, state).status, "pending");
  assert.equal(projectSecurity(detail, state).services[0].waitingForPublication, true);
  service.activeDeployments = [active];
  report.error = undefined;
  assert.equal(projectSecurity(detail, state).services[0].waitingForPublication, undefined);
});

test("Audit de publication : les signalements agrégés ne deviennent pas un zéro global", () => {
  const { detail, state, report } = fixture([]);
  const counts = { critical: 0, high: 1, moderate: 0, low: 0, info: 0, total: 1 };
  report.securityCoverage = { scope: "dependencies", limitations: [], npmAudit: { checkedAt: report.checkedAt!, lockDigest: "a".repeat(64), counts } };
  report.checks[0].tool = "npm audit";
  const security = projectSecurity(detail, state), summary = summarizeProject(detail.project, detail, state);
  assert.equal(security.buildAudits[0].audit.counts.high, 1);
  assert.equal(summary.alertCount, 1);
  assert.equal(projectSeverityCounts(summary), undefined);
  const html = renderToStaticMarkup(createElement(ProjectHealthSummary, { detail, updates: state }));
  assert.match(html, /1 alerte npm à la publication/);
  counts.high = counts.total = 0;
  assert.match(renderToStaticMarkup(createElement(ProjectHealthSummary, { detail, updates: state })), /0 alerte npm à la publication/);
});

test("Réenregistrer un audit npm ne renouvelle pas sa preuve", () => {
  const { report, detail, state } = fixture([]);
  const checkedAt = new Date(Date.now() - 2 * controlInterval).toISOString();
  report.securityCoverage = { scope: "dependencies", limitations: [], npmAudit: { checkedAt,
    lockDigest: "a".repeat(64), counts: { total: 0, critical: 0, high: 0, moderate: 0, low: 0, info: 0 } } };
  report.checks[0].tool = "npm audit";
  report.checks[0].checkedAt = checkedAt;
  const security = projectSecurity(detail, state);
  assert.equal(security.status, "stale");
  assert.equal(security.buildAudits.length, 0);
  assert.equal(security.lastKnown?.checkedAt, checkedAt);
});

test("Une lecture d’hébergeur manquante conserve les résultats des autres services", () => {
  const { detail, state } = fixture();
  detail.unavailableProviders = ["vercel"];
  const security = projectSecurity(detail, state);
  assert.equal(security.status, "partial");
  assert.equal(security.count, 1);
  assert.equal(security.known, false);
});


test("Une production Shopify confirmée remplace le badge WordPress historique et reste sans compteur", () => {
  const { detail, state } = fixture([]);
  detail.project.url = "https://boutique.example.test/";
  detail.railway = [];
  state.targets = [];
  detail.routing = {
    host: "boutique.example.test", checkedAt: new Date().toISOString(), provider: "shopify", status: "changed",
    availability: "available", candidates: [], displaced: ["o2switch:ancien"], held: ["o2switch:ancien"], observations: 2, lastConfirmed: [],
  };
  const wordpress = { id: "ancien", projectId: detail.project.id, environmentId: "production", name: "Ancien site",
    kind: "web" as const, technology: "WordPress", provider: "o2switch", url: "https://www.boutique.example.test/",
    repository: "", runtime: "PHP", version: "" };
  const worker = { ...wordpress, id: "worker", kind: "worker" as const, url: "", provider: "Railway", technology: "Node.js" };
  assert.deepEqual(projectHostingLabels([wordpress, worker], publicHosting(detail.routing)), {
    providers: ["Shopify", "Railway"], technologies: ["Shopify", "Node.js"],
  });
  const result = summarizeProject(detail.project, detail, state);
  assert.equal(result.unknownLabel, "Sécurité Shopify non couverte");
  assert.equal(result.disabledReason, "Maintenance Shopify indisponible.");
  assert.equal(projectSeverityCounts(result), undefined);
  detail.routing.observations = 1;
  assert.equal(publicHosting(detail.routing), null);
});

test("Railpack : OSV et Trivy coexistent avec leurs dates pour le déploiement et l’image attestés", () => {
  const { detail, target, report, state } = fixture();
  const service = detail.railway![0].services[0];
  service.builder = "RAILPACK";
  const deployment = service.activeDeployments[0], evidence = deployment.evidence!;
  evidence.staticSite = true;
  evidence.packages.push({ name: "caddy", version: "2.11.9", usage: "runtime" });
  const imageFinding: SecurityFinding = { id: "CVE-2026-4321", aliases: [], package: "apt", version: "3.0.3", severity: "high", fixedVersions: ["3.0.4"], scope: target.root };
  const check = healthCheck({ tool: "Trivy", scope: "Image Railpack Caddy 2.11.9", checkedAt: report.checkedAt, findings: [imageFinding] });
  const proof = healthCheck({ tool: "Caddy", phase: "after", status: "passed", checkedAt: report.checkedAt, findings: [],
    caddyEvidence: { version: "2.11.9", deploymentId: deployment.id, imageDigest: evidence.imageDigest!, instances: ["instance"],
      packagesHash: "c".repeat(64), binaryHash: "d".repeat(64) } });
  const run = healthUpdates([check, proof]).runs[0];
  Object.assign(run.results[0], { commit: evidence.commit, deploymentId: deployment.id });
  const noop = healthUpdates().runs[0];
  noop.id = "noop";
  state.runs = [noop, run];
  const read = () => projectSecurity(detail, state);
  const current = read();
  assert.equal(current.count, 2);
  assert.deepEqual(current.vulnerabilities.find(item => item.package === "apt")?.scanners, [{ tool: "Trivy", checkedAt: report.checkedAt }]);
  assert.equal(current.services[0].railpackImageCheckedAt, report.checkedAt);
  const html = renderToStaticMarkup(createElement(ProjectHealthSummary, { detail, updates: state }));
  assert.match(html, /Version corrigée référencée, image à valider/);
  assert.match(html, /Trivy · image Railpack/);
  check.findings = [{ ...imageFinding, fixedVersions: undefined }];
  const withoutFix = renderToStaticMarkup(createElement(ProjectHealthSummary, { detail, updates: state }));
  assert.match(withoutFix, /Aucune installation proposée pour ce signalement/);
  assert.match(withoutFix, /aucune version correctrice indiquée dans ce rapport/);
  assert.doesNotMatch(withoutFix, /Version corrigée référencée, image à valider/);
  check.findings = [imageFinding];

  // Evidence must survive the normal five-run history window.
  const identity = railpackImageIdentity(target, detail.railway)!;
  assert.equal(railpackImageReport({ ...run, results: [{ ...run.results[0], stage: "attention" }] }, identity), null);
  assert.equal(railpackImageReport({ ...run, purpose: "assessment" }, identity), null);
  assert.equal(railpackImageReport({ ...run, projectId: "another-project" }, identity), null);
  assert.equal(railpackImageReport({ ...run, results: [{ ...run.results[0], checks: [check] }] }, identity), null);
  const old = railpackImageReport(run, identity)!;
  state.runs = [noop];
  state.railpackImageReports = [old];
  assert.equal(read().count, 2);
  old.check.checkedAt = new Date(Date.now() - controlInterval - 1).toISOString();
  assert.equal(read().count, 2, "les alertes du même digest restent visibles et datées");
  assert.equal(read().services[0].status, "partial");
  assert.match(read().services[0].limitations.join(" "), /nouveau scan/);

  deployment.id = "redeployed";
  report.identity = controlSource(target, detail)!.identity;
  assert.equal(read().count, 1);
  deployment.id = identity.deploymentId;
  // Same commit and same Caddy version are insufficient for a new image.
  evidence.imageDigest = "sha256:" + "e".repeat(64);
  report.identity = controlSource(target, detail)!.identity;
  assert.equal(read().count, 1);
  assert.equal(read().services[0].status, "partial");
  assert.match(read().services[0].limitations.join(" "), /attendent un scan/);
});

test("Compteur : vulnérabilités, soupçons et fins de support sont distincts", () => {
  const finding = healthCheck().findings[0];
  const { detail, state } = fixture([finding, { ...finding, id: "WPV-SUPPLY-test", aliases: [], kind: "supply-chain" }, { ...finding, id: "uncertain", aliases: [], kind: "unconfirmed" }, { ...finding, id: "EOL-OS", aliases: [], package: "base-image" }]);
  detail.railway![0].services[0].activeDeployments[0].evidence!.packages[0].release = { ...healthRelease, supported: false, securityUpdate: true };
  const security = projectSecurity(detail, state), summary = summarizeProject(detail.project, detail, state);
  assert.equal(security.count, 1);
  assert.equal(security.signals.length, 2);
  assert.equal(security.alerts.length, 3);
  assert.equal(summary.count, 1);
  assert.equal(summary.known, false, "l’applicabilité non confirmée limite la couverture");
  assert.equal(summary.severityCounts?.high, 1);
});

test("Signalements : fusion transitive des alias par composant, version et service", () => {
  const finding = healthCheck().findings[0];
  const items: SecurityFinding[] = [
    { ...finding, id: "GHSA-one", aliases: ["CVE-2026-0001"], severity: "low" },
    { ...finding, id: "GHSA-two", aliases: ["CVE-2026-0002"] },
    { ...finding, id: "CVE-2026-0001", aliases: ["GHSA-two"], severity: "critical" },
    { ...finding, id: "GHSA-one", aliases: [], package: "different" },
    { ...finding, id: "GHSA-one", aliases: [], version: "2.0.0" },
  ];
  const evidence = items.map(finding => ({ targetId: "a", name: "A", tool: "OSV" as const, checkedAt: new Date().toISOString(), finding }));
  evidence.push({ ...evidence[0], targetId: "b", name: "B" });
  const entries = normalizedVulnerabilities(evidence);
  assert.equal(entries.length, 4);
  assert.equal(entries[0].severity, "critical");
  assert.deepEqual(entries[0].aliases, ["CVE-2026-0001", "CVE-2026-0002", "GHSA-ONE", "GHSA-TWO"]);
});

test("Fiche : les failles sont regroupées par composant, les groupes les plus graves en premier", () => {
  const base = healthCheck().findings[0];
  const { detail, state } = fixture([
    ...Array.from({ length: 5 }, (_, index) => ({ ...base, id: `GHSA-low-${index}`, aliases: [], severity: "low" as const, package: `library-${index}` })),
    { ...base, id: "GHSA-other-version", aliases: [], severity: "low", version: "1.1.0" },
    { ...base, id: "GHSA-critical", aliases: [], severity: "critical", title: "Exécution de code à distance", fixedVersions: ["1.2.3"], url: "https://example.test/advisory" },
  ]);
  const security = projectSecurity(detail, state);
  assert.equal(security.vulnerabilities[0].title, "Exécution de code à distance");
  assert.deepEqual(security.vulnerabilities[0].fixedVersions, ["1.2.3"]);
  const html = renderToStaticMarkup(createElement(ProjectHealthSummary, { detail, updates: state }));
  assert.match(html, /7 failles connues/);
  assert.match(html, /Correction :/);
  assert.match(html, /1\.2\.3/);
  assert.match(html, /href="https:\/\/example.test\/advisory"/);
  assert.ok(html.indexOf("Exécution de code à distance") < html.indexOf("library-0"));
  assert.equal(html.match(/<details class="security-finding">/g)?.length, 7);
  assert.doesNotMatch(html, /autres signalements/);
  assert.match(html, /<details class="security-findings-block" open="">/);
  const packages = html.split('<details class="security-findings-package">').slice(1);
  assert.equal(packages.length, 6);
  const firstPackageSummary = packages[0].split("</summary>")[0];
  assert.match(firstPackageSummary, /<strong class="security-group-name">library<\/strong>/);
  assert.match(firstPackageSummary, /<span class="security-severity critical">.*Critique<\/span><small>2 signalements<\/small>/);
  assert.doesNotMatch(firstPackageSummary, /Intervention manuelle|Faible/);
  assert.match(packages[0], /GHSA-CRITICAL.*GHSA-OTHER-VERSION/);
  assert.doesNotMatch(html, /<details class="security-finding"[^>]*open/);
});

test("Fiche : le pictogramme annonce un motif lié au déploiement analysé, visible dans le détail", () => {
  const base = healthCheck().findings[0];
  const { detail, state, target, report } = fixture([
    { ...base, fixedVersions: ["1.2.3"] },
    { ...base, package: "other-library" },
  ]);
  state.enabled = true;
  const blocked = healthCheck({ checkedAt: report.checkedAt, status: "blocked", findings: [{ ...base, id: "CVE-2026-12345", aliases: [], explanation: "La dépendance parente impose encore cette version." }] });
  const assessment = healthUpdates([blocked]).runs[0];
  state.assessment = { ...assessment, createdAt: report.attemptedAt, updatedAt: report.attemptedAt, purpose: "assessment", stage: "failed", assessmentSources: { [target.id]: report.identity } };
  assessment.results[0].stage = "failed";
  const markup = () => renderToStaticMarkup(createElement(ProjectHealthSummary, { detail, updates: state }));
  const html = markup();
  assert.equal(html.match(/<article\b/g)?.length, 1);
  assert.match(html, /aria-label="Failles du projet"/);
  const summaries = [...html.matchAll(/<details class="security-finding"><summary>(.*?)<\/summary>/g)].map(match => match[1]);
  const blockedSummary = summaries.find(summary => summary.includes("security-finding-reason"));
  assert.match(blockedSummary || "", /Motif disponible/);
  assert.doesNotMatch(blockedSummary || "", /La dépendance parente impose encore cette version/);
  assert.doesNotMatch(html, /Intervention manuelle requise/);
  assert.match(html, /<div class="security-finding-body">.*La faille bloque la proposition de mise à jour.*La dépendance parente impose encore cette version/);
  assert.equal(summaries.filter(summary => summary.includes("security-finding-reason")).length, 1);

  assessment.results[0] = { ...assessment.results[0], stage: "completed", assessment: { changes: ["Autres dépendances mises à jour"] }, checks: [healthCheck({ npmRetained: blocked.findings })] };
  state.assessment.stage = "completed";
  assert.match(markup(), /Toujours présente dans la proposition/);

  state.assessment.assessmentSources![target.id] = "ancien-déploiement";
  const stale = markup();
  assert.doesNotMatch(stale, /security-finding-reason|Compatibilité du correctif à confirmer/);

  const actualRun = healthUpdates([healthCheck({ npmRetained: blocked.findings })]).runs[0];
  state.runs = [actualRun];
  assert.match(markup(), /security-finding-reason.*Toujours présente après la mise à jour.*La dépendance parente impose encore cette version/);
  actualRun.results[0].checks = [blocked];
  actualRun.stage = actualRun.results[0].stage = "failed";
  actualRun.results[0].previousDeploymentId = "deployed";
  assert.match(markup(), /security-finding-reason.*La version proposée contient encore cette faille/);
  actualRun.results[0].previousDeploymentId = "ancien-déploiement";
  assert.doesNotMatch(markup(), /security-finding-reason/);
});

test("Couverture : un scan complet sans alerte donne un zéro borné à son périmètre", () => {
  const { detail, state, report } = fixture([]);
  report.warnings.push("Le code métier n’est pas analysé.", "Catalogue de mises à jour indisponible.");
  const sourceOnly = projectSecurity(detail, state);
  assert.equal(sourceOnly.count, 0);
  assert.equal(sourceOnly.partial, true);
  assert.match(sourceOnly.services[0].limitations.join(" "), /paquets de l’image déployée restent à analyser/);
  report.securityCoverage!.scope = "image";
  report.checks.push(healthCheck({ tool: "Trivy", phase: "before", checkedAt: report.checkedAt, status: "passed", findings: [] }));
  const summary = summarizeProject(detail.project, detail, state);
  assert.equal(summary.known, true);
  assert.equal(summary.count, 0);
  assert.equal(summary.coveredServices, 1);
  const html = renderToStaticMarkup(createElement(ProjectSecurityBadge, { summary, onOpen() {} }));
  assert.match(html, /0 faille/);
  assert.match(html, /Périmètre couvert/);
  assert.doesNotMatch(html, /Contrôles incomplets|Non vérifiable/);
});

test("Compteur projet : une seule faille, de gravité maximale, même dans plusieurs blocs", () => {
  const { detail, target, report, state } = fixture();
  const service = structuredClone(detail.railway![0].services[0]);
  service.id = "tailscale";
  service.name = "tailscale";
  detail.railway![0].services.push(service);
  const secondTarget = { ...target, id: "tailscale-target", remoteId: service.id, name: service.name };
  state.targets.push(secondTarget);
  const finding = report.checks[0].findings[0];
  const secondCheck = { ...report.checks[0], findings: [{ ...finding, id: finding.aliases[0], aliases: [finding.id], severity: "critical" as const }] };
  state.automaticControls!.push({ ...report, targetId: secondTarget.id, identity: controlSource(secondTarget, detail)!.identity, checks: [secondCheck] });
  const summary = summarizeProject(detail.project, detail, state);
  assert.equal(summary.count, 1);
  assert.equal(summary.severityCounts?.critical, 1);
  assert.equal(summary.severityCounts?.high, 0);
  const moderate = { ...summary, count: 150, severityCounts: { critical: 0, high: 0, moderate: 150, low: 0, unknown: 0 } };
  assert.ok(compareProjectSeverity(summary, moderate) < 0);
  assert.ok(compareProjectSeverity(moderate, undefined) < 0);
  const html = renderToStaticMarkup(createElement(ProjectHealthSummary, { detail, updates: state }));
  assert.match(html, /1 faille connue/);
  const blocks = html.split('<details class="security-findings-block"').slice(1).map(section => section.split("</details>")[0]);
  assert.equal(blocks.length, 2);
  const backend = blocks.find(block => block.includes('Bloc : <strong>Backend</strong>'));
  const tailscale = blocks.find(block => block.includes('Bloc : <strong>tailscale</strong>'));
  assert.ok(backend);
  assert.ok(tailscale);
  for (const block of [backend, tailscale]) {
    assert.match(block, /CVE-2026-12345/);
    assert.match(block, /1 signalement/);
    assert.match(block, /<details class="security-findings-package">.*<strong class="security-group-name">library<\/strong>/);
  }
  detail.railway![0].observedAt = new Date(0).toISOString();
  const historical = summarizeProject(detail.project, detail, state);
  assert.equal(historical.lastKnown?.count, 1);
  assert.equal(historical.lastKnown?.severityCounts.critical, 1);
  assert.ok(compareProjectSeverity(historical, moderate) < 0);
});

test("Vue d’ensemble : les blocs avec faille, sans faille et en attente sont visibles ensemble", () => {
  const { detail, target, report, state } = fixture();
  const services = detail.railway![0].services;
  services.push({ ...services[0], id: "worker", name: "Worker" }, { ...services[0], id: "front", name: "Frontend" });
  const worker = { ...target, id: "worker-target", remoteId: "worker", name: "Worker" };
  state.targets.push(worker);
  state.automaticControls!.push({
    ...report, targetId: worker.id, identity: controlSource(worker, detail)!.identity,
    securityCoverage: { scope: "image", packages: 30, limitations: [] },
    checks: [healthCheck({ tool: "Trivy", phase: "before", status: "passed", findings: [] })],
  });
  const html = renderToStaticMarkup(createElement(ProjectHealthSummary, { detail, updates: state }));
  assert.doesNotMatch(html, /Couverture et actions par service/);
  const [overview, workerBlock, frontendBlock] = html.split('<details class="security-findings-block">');
  assert.match(overview, /Détails du contrôle.*30 composant\(s\) identifié\(s\)/);
  assert.match(workerBlock, /30 composant\(s\) identifié\(s\)/);
  assert.match(frontendBlock, /Attendre le prochain contrôle/);
  assert.match(overview, /1 faille connue/);
  assert.deepEqual([...html.matchAll(/Bloc : <strong>([^<]+)<\/strong>/g)].map(match => match[1]), ["Backend", "Worker", "Frontend"]);
  assert.match(workerBlock, /Worker<\/strong><\/span><span[^>]*>Aucune faille connue/);
  assert.match(frontendBlock, /Frontend<\/strong><\/span><span[^>]*>Analyse attendue/);
});

test("Vue d’ensemble : les bases rattachées figurent avec les services, même si la base est le seul bloc", () => {
  const { detail, state } = fixture();
  detail.databaseBlocks = [
    { id: "supabase:nes", name: "NES App", provider: "supabase", reference: "nes", monitored: true, report: null },
    { id: "archives", name: "Archives", provider: "postgres", reference: null, monitored: false },
  ];
  const render = () => renderToStaticMarkup(createElement(ProjectHealthSummary, { detail, updates: state }));
  const html = render();
  const list = html.split("security-current-findings")[1];
  assert.match(list, /Bloc : <strong>Backend/);
  assert.match(list, /Base de données : <strong>NES App · Supabase/);
  assert.match(list, /Premier relevé en attente/);
  assert.match(list, /Base de données : <strong>Archives · PostgreSQL/);
  assert.match(list, /Accès à configurer/);
  detail.railway = [];
  state.targets = [];
  assert.match(render(), /Base de données : <strong>NES App · Supabase/);
});

test("Vue d’ensemble : un bloc reste visible avant, après et en cas d’échec du contrôle", () => {
  const { detail, state } = fixture([]);
  for (const [updates, label] of [[undefined, "Chargement du contrôle"], [state, "Couverture partielle"], [null, "Contrôle en erreur"]] as const) {
    const html = renderToStaticMarkup(createElement(ProjectHealthSummary, { detail, updates }));
    assert.match(html, new RegExp(`Bloc : <strong>Backend</strong></span><span[^>]*>${label}</span>`));
  }
});

test("Couverture : aucun zéro depuis un runtime seul, un service absent ou un rapport vide", () => {
  const { detail, state, report } = fixture([]);
  report.checks = [];
  assert.equal(summarizeProject(detail.project, detail, state).known, false);
  state.automaticControls = [];
  assert.equal(projectSecurity(detail, state).status, "pending");
  const html = renderToStaticMarkup(createElement(ProjectSecurityBadge, { summary: summarizeProject(detail.project, detail, state), onOpen() {} }));
  assert.doesNotMatch(html, /0 faille/);
  assert.equal(summarizeProject(detail.project, detail, null).known, false);
  detail.railway = [];
  state.targets = [];
  assert.equal(projectSecurity(detail, state).known, false);
});

test("Couverture : une ressource observée sans cible de maintenance reste dans le dénominateur", () => {
  const { detail, state } = fixture([]);
  const database = structuredClone(detail.railway![0].services[0]);
  Object.assign(database, { id: "database", name: "PostgreSQL", repository: null, image: "postgres:17" });
  detail.railway![0].services.push(database);
  const security = projectSecurity(detail, state);
  assert.equal(security.totalServices, 2);
  assert.equal(security.coveredServices, 0);
  assert.equal(security.analyzedServices, 1);
  assert.equal(security.partial, true);
  const html = renderToStaticMarkup(createElement(ProjectHealthSummary, { detail, updates: state }));
  assert.match(html, /PostgreSQL/);
  assert.match(html, /0\/2 service/);
  assert.match(html, /Aucun rapport automatique/);
});

test("Couverture : un verrou partagé conserve les signalements sans les compter comme applicables", () => {
  const { detail, state, report } = fixture([{ ...healthCheck().findings[0], kind: "unconfirmed", explanation: "Verrou partagé" }]);
  report.securityCoverage!.limitations = ["Autres applications présentes dans le verrou."];
  const result = projectSecurity(detail, state);
  assert.equal(result.count, 0);
  assert.equal(result.signals.length, 1);
  assert.equal(result.status, "partial");
  assert.equal(result.known, false);
});

test("Fraîcheur : une panne conserve les alertes du même déploiement, un nouveau déploiement les invalide", () => {
  const { detail, state, report } = fixture();
  report.error = "GitHub refuse l’accès au dépôt";
  assert.equal(projectSecurity(detail, state).count, 1);
  assert.equal(projectSecurity(detail, state).status, "error");
  delete report.error;
  report.checkedAt = new Date(Date.now() - controlInterval - 1000).toISOString();
  assert.equal(projectSecurity(detail, state).count, 1);
  assert.equal(projectSecurity(detail, state).status, "stale");
  detail.railway![0].services[0].activeDeployments[0].id = "new-deployment";
  assert.equal(projectSecurity(detail, state).count, 0);
  assert.equal(projectSecurity(detail, state).known, false);
});

test("Usage : seules les dépendances npm prouvées exclusivement dev sont classées construction", () => {
  const lock = JSON.stringify({ lockfileVersion: 3, packages: { "node_modules/lib": { version: "1.0.0", dev: true }, "node_modules/other/node_modules/lib": { version: "1.0.0" }, "node_modules/tool": { version: "2.0.0", dev: true } } });
  assert.equal(npmDependencyUsage(lock, "lib", "1.0.0"), "runtime");
  assert.equal(npmDependencyUsage(lock, "tool", "2.0.0"), "build");
  assert.equal(npmDependencyUsage(lock, "absent", "1.0.0"), "unknown");
  assert.equal(npmDependencyUsage("lockfileVersion: 9", "lib", "1.0.0"), "unknown");
});

test("Historique : l’expiration du relevé hébergeur conserve le nombre et la date sans valider le présent", () => {
  const { detail, state, report } = fixture();
  detail.railway![0].observedAt = new Date(Date.now() - 6 * 60 * 60_000).toISOString();
  const security = projectSecurity(detail, state), summary = summarizeProject(detail.project, detail, state);
  assert.equal(security.status, "stale");
  assert.equal(security.count, 0, "le rapport ne prouve pas l’état actuel");
  assert.equal(security.known, false);
  assert.equal(summary.lastKnown?.count, 1);
  assert.equal(summary.lastKnown?.checkedAt, report.checks[0].checkedAt);
  const html = renderToStaticMarkup(createElement(ProjectSecurityBadge, { summary, onOpen() {} }));
  assert.match(html, /project-severity high" title="Élevée">1</);
  assert.match(html, /Ancien relevé/);
  assert.match(html, /dateTime=/);
  const panel = renderToStaticMarkup(createElement(ProjectHealthSummary, { detail, updates: state }));
  assert.match(panel, /derniers contrôles enregistrés/);
  assert.match(panel, /ne confirment pas l’état actuel/);
});

test("Historique : ancien zéro clairement daté, aucun zéro inventé depuis un scan bloqué ou absent", () => {
  const { detail, state, report } = fixture([]);
  report.checks[0].status = "passed";
  report.checkedAt = new Date(Date.now() - 6 * 60 * 60_000).toISOString();
  report.checks[0].checkedAt = report.checkedAt;
  let summary = summarizeProject(detail.project, detail, state);
  assert.equal(summary.lastKnown?.count, 0);
  let html = renderToStaticMarkup(createElement(ProjectSecurityBadge, { summary, onOpen() {} }));
  assert.match(html, /project-severity">0</);
  assert.match(html, /Ancien relevé/);
  assert.doesNotMatch(html, /Périmètre couvert/);
  report.checks[0].status = "blocked";
  summary = summarizeProject(detail.project, detail, state);
  assert.equal(summary.lastKnown, undefined);
  report.checks = [];
  assert.equal(summarizeProject(detail.project, detail, state).lastKnown, undefined);
});

test("Historique : un changement de déploiement distingue ancien rapport et périmètre actuel", () => {
  const { detail, state } = fixture();
  detail.railway![0].services[0].activeDeployments[0].id = "new-deployment";
  const security = projectSecurity(detail, state);
  assert.equal(security.count, 0);
  assert.equal(security.known, false);
  assert.equal(security.lastKnown?.count, 1);
  state.automaticControls![0].identity = JSON.stringify([state.targets[0].id, "another-project"]);
  assert.equal(projectSecurity(detail, state).lastKnown, undefined);
  state.targets = []; detail.railway = [];
  assert.equal(projectSecurity(detail, state).lastKnown, undefined);
});

test("Historique : dédoublonnage des CVE, séparation des soupçons et périmètre incomplet", () => {
  const finding = healthCheck().findings[0];
  const { detail, state, report } = fixture([finding, { ...finding, id: finding.aliases[0], aliases: [finding.id] }, { ...finding, id: "uncertain", aliases: [], kind: "unconfirmed" }]);
  report.coverage = "partial";
  detail.railway![0].observedAt = new Date(0).toISOString();
  const old = projectSecurity(detail, state).lastKnown!;
  assert.equal(old.count, 1);
  assert.equal(old.signalCount, 1);
  assert.equal(old.partial, true);
});
