import "./auth-fixture";
import test from "node:test";
import assert from "node:assert/strict";
import { automaticControlDue, automaticControlFresh, controlInterval, controlRenewalInterval, controlSource, deploymentSecurityPending, hasVerifiedSecurityControl, type AutomaticControl } from "../src/lib/automatic-control-state";
import { automaticControlsNeeded, claimAutomaticControl, publishedStaticQualification, readAutomaticControl, reconcileAutomaticControls, writeAutomaticControl } from "../src/lib/automatic-controls";
import { qualifySources } from "../src/lib/updates/capabilities";
import { ApiError } from "../src/lib/http";
import { healthCheck, healthFixture, healthUpdates } from "./project-health-fixture";
import { projectHealth } from "../src/lib/project-health";
import { projectSecurity } from "../src/lib/project-security";
import type { UpdateTarget } from "../src/lib/updates/types";
import { randomBytes, randomUUID } from "node:crypto";
import { createProject } from "../src/lib/db";
import { createProjectSchema } from "../src/lib/validation";
import { applyVercelSnapshot, linkVercelProject, saveVercelConnection } from "../src/lib/vercel";
import { observedProjectDetail } from "../src/lib/project-observations";
import { forcedControlRevision } from "../src/lib/control-force";
import { updateTargets } from "../src/lib/updates/targets";
import type { VercelProject } from "../src/lib/vercel-types";
import { railpackImageIdentity } from "../src/lib/updates/railpack-image-report";
import { readRailpackScan, refreshRailpackImage } from "../src/lib/updates/railpack-image-control";
import type { RailpackInventory } from "../src/lib/updates/railpack-image-scan";
import { scanRailwayPublication } from "../src/lib/updates/railway-publication-security";

test("L’audit publié garde le bouton du site statique lié aux sources de sa révision", async () => {
  const target = { repository: "owner/site", root: "" } as UpdateTarget;
  const commit = "a".repeat(40);
  const q = qualifySources(target, commit, ["package.json", "package-lock.json"], { dependencies: { astro: "5.0.0" }, scripts: { build: "astro build" } });
  const read = async () => q;
  assert.deepEqual(await publishedStaticQualification(target, commit, "astro", q, () => assert.fail()), q);
  assert.deepEqual(await publishedStaticQualification(target, commit, "astro", undefined, read), q);
  assert.equal(await publishedStaticQualification(target, "b".repeat(40), "astro", q, read), undefined);
  assert.equal(await publishedStaticQualification(target, commit, "vite", q, read), undefined);
  assert.equal(await publishedStaticQualification(target, commit, "astro", undefined, async () => ({ ...q, sharedLock: true })), undefined);
});

function fixture() {
  const detail = healthFixture(), target = healthUpdates().runs[0].targets[0];
  detail.railway![0].observedAt = new Date().toISOString();
  const source = controlSource(target, detail)!;
  const at = new Date().toISOString();
  const report: AutomaticControl = { targetId: target.id, identity: source.identity, attemptedAt: at, checkedAt: at, checks: [healthCheck({ phase: "before", checkedAt: at })], updates: ["library 1.0.0 → 2.0.0"], warnings: [] };
  return { detail, target, source, report };
}

test("Une publication Railway Vigie sans commit rattache le relevé npm à son déploiement et à son image", async () => {
  const { detail, target, report } = fixture();
  const [deployment] = detail.railway![0].services[0].activeDeployments;
  const evidence = deployment.evidence!;
  evidence.repository = null;
  evidence.commit = null;
  assert.equal(controlSource(target, detail), null);
  target.npmDeploymentId = deployment.id;
  const source = controlSource(target, detail)!;
  const publication = source.railwayPublication!;
  assert.equal(source.commit, null);
  assert.equal(publication.imageDigest, evidence.imageDigest);
  let releaseReads = 0;
  const release = { deploymentId: deployment.id, projectId: target.projectId, connectionId: target.connectionId,
    repository: target.repository!, root: target.root, commit: "a".repeat(40), lockName: "package-lock.json",
    node: "26.13.0", files: { manifest: "{}", lock: "{}" } };
  const readers = {
    release: async () => { releaseReads++; return release; },
    runtime: async () => [1, 2].map(() => ({ name: "library", version: "1.0.0", ecosystem: "npm" })),
    scan: async () => assert.fail("Un inventaire du conteneur est disponible"),
    advisories: async (items: { name: string; version: string }[]) => {
      assert.equal(items.length, 1);
      return items.map(item => ({ ...item, ids: ["GHSA-example"] }));
    },
    details: async () => [1, 2].map(() => ({ ...healthCheck().findings[0], usage: "runtime" as const })),
  };
  const runtime = await scanRailwayPublication(target, publication, readers);
  assert.equal(releaseReads, 2);
  assert.equal(runtime.checks[0].findings.length, 1);
  assert.equal(runtime.securityCoverage?.packages, 1);
  const state = { ...healthUpdates(), targets: [target], automaticControls: [{ ...report, ...runtime, identity: source.identity }] };
  assert.equal(projectSecurity(detail, state).services[0].scope, "Paquets npm observés dans le conteneur Railway actif");
  const lock = await scanRailwayPublication(target, publication, { ...readers, runtime: async () => undefined,
    scan: async (files, options) => {
      assert.equal(files[1].path, release.lockName);
      assert.equal(options.root, target.root);
      return { checks: [healthCheck({ findings: [] })], updates: [], warnings: [],
        securityCoverage: { scope: "sources", packages: 1, limitations: options.limitations! } };
    },
  });
  assert.equal(lock.securityCoverage?.railwayNpm, "release-lock");
  const build = { deploymentId: deployment.id, imageDigest: publication.imageDigest, manifest: {
    schema: "vigie-railway-installed-v1" as const, manager: "npm" as const, requestId: randomUUID(), lockHash: "e".repeat(64),
    managerVersion: "11.0.0", nodeVersion: "26.13.0", builtAt: healthCheck().checkedAt, installedCount: 1,
    packages: [{ name: "library", version: "1.0.0", instances: 1 }],
  } };
  const fromBuild = await scanRailwayPublication(target, publication, { ...readers,
    release: async () => ({ ...release, buildRequestId: build.manifest.requestId }), runtime: async () => undefined,
    build: async (_target, deploy, digest) => {
      assert.equal(deploy, deployment.id);
      assert.equal(digest, publication.imageDigest);
      return build;
    },
  });
  assert.equal(fromBuild.securityCoverage?.railwayNpm, "build");
  assert.equal(fromBuild.checks[0].findings[0].usage, "unknown");
  const buildState = { ...state, automaticControls: [{ ...report, ...fromBuild, identity: source.identity }] };
  assert.equal(projectSecurity(detail, buildState).services[0].scope, "Paquets npm installés lors du build Railway");
  const caddy = { commit: "a".repeat(40), version: "v2.11.8-0.20261109032948-9ea3108377d2",
    packages: [{ name: "stdlib", version: "v1.27.3", ecosystem: "golang" }] };
  const caddyReaders = { ...readers, runtime: async () => undefined, release: async () => ({ ...release, buildRequestId: build.manifest.requestId }),
    build: async () => build, caddy: async () => caddy };
  const audited = await scanRailwayPublication(target, publication, { ...caddyReaders,
    details: async (packages, _transport, ecosystem) => packages.map(pkg => ({ ...healthCheck().findings[0],
      package: pkg.name, version: pkg.version, id: ecosystem === "Go" ? "GO-2026-example" : "GHSA-example", usage: "runtime" as const })),
  });
  const coverage = (audit: typeof audited) => projectSecurity(detail, { ...state, automaticControls: [{ ...report, ...audit, identity: source.identity }] });
  assert.equal(coverage(audited).services[0].status, "covered");
  assert.match(coverage(audited).services[0].reason, /Caddy v2\.11\.8/);
  assert.ok(audited.checks[0].findings.some(f => f.id === "GO-2026-example" && f.package === "stdlib"));
  const failedGo = await scanRailwayPublication(target, publication, { ...caddyReaders,
    advisories: async (items, _transport, ecosystem) => {
      if (ecosystem === "Go") throw new Error("Catalogue indisponible");
      return readers.advisories(items);
    },
  });
  assert.equal(coverage(failedGo).services[0].status, "partial");
  assert.equal(failedGo.checks[0].findings.length, 1);
  assert.match(failedGo.warnings[0], /contrôle OSV/);
  await assert.rejects(scanRailwayPublication(target, publication, { ...readers, release: async () => undefined }), /reçu de publication/);
  evidence.imageDigest = "sha256:" + "c".repeat(64);
  assert.notEqual(controlSource(target, detail)?.identity, source.identity);
  deployment.id = "redéployé";
  assert.equal(controlSource(target, detail), null);
});

test("Railway : attendre le reçu de la publication sans masquer une erreur durable", async () => {
  const { detail, target } = fixture();
  const service = detail.railway![0].services[0];
  const [active] = service.activeDeployments;
  active.evidence!.repository = null;
  active.evidence!.commit = null;
  service.latestDeployment = active;
  const now = Date.parse(active.updatedAt);
  assert.equal(deploymentSecurityPending(target, detail, now), true);
  assert.equal(deploymentSecurityPending(target, detail, now + 5 * 60_000), false);
  const result = await reconcileAutomaticControls({}, {
    projects: async () => [detail.project], detail: async () => detail, targets: async () => [target],
    scan: async () => assert.fail("Publication en cours de rapprochement"),
    read: async () => null, write: async () => assert.fail("Un reçu en attente n’ouvre pas d’incident"),
    claim: async () => async () => {}, log: async () => {},
  });
  assert.equal(result.deferred, 1);
  target.npmDeploymentId = active.id;
  assert.equal(deploymentSecurityPending(target, detail, now), false);
  assert.ok(controlSource(target, detail, now)?.railwayPublication);
});

test("Railpack : le scan image suit sa propre cadence et réutilise uniquement l’inventaire attesté", async () => {
  const { detail, target, report } = fixture();
  target.id = randomUUID();
  report.targetId = target.id;
  const service = detail.railway![0].services[0];
  service.builder = "RAILPACK";
  const deployment = service.activeDeployments[0];
  deployment.evidence!.staticSite = true;
  deployment.evidence!.packages.push({ name: "caddy", version: "2.11.9", usage: "runtime" });
  report.identity = controlSource(target, detail)!.identity;
  const identity = railpackImageIdentity(target, detail.railway)!;
  const inventory = { sbom: "attesté", debian: "13", osRelease: "os", dpkgStatus: "dpkg" };
  const check = healthCheck({ tool: "Trivy", phase: "before" });
  const received: (RailpackInventory | undefined)[] = [];
  const scan = async (_target: UpdateTarget, _image: typeof identity, cached?: RailpackInventory) => {
    received.push(cached);
    return { check, inventory };
  };
  const result = await reconcileAutomaticControls({}, {
    projects: async () => [detail.project], detail: async () => detail, targets: async () => [target],
    scan: async () => { throw new Error("Le scan npm est encore frais"); },
    read: async () => report, write: async () => assert.fail("Le scan npm n’a pas à être remplacé"),
    claim: async () => async () => {}, log: async () => {},
    scanRailpack: (service, image, force, revision) => refreshRailpackImage(service, image, force, revision, scan),
  });
  assert.equal(result.checked, 1);
  assert.equal(await refreshRailpackImage(target, identity, false, undefined, scan), null);
  assert.equal(await refreshRailpackImage(target, identity, true, undefined, scan), "checked");
  assert.deepEqual(received, [undefined, inventory]);
  const unavailable = async () => { throw new ApiError("Inventaire de l’image indisponible.", 502); };
  assert.equal(await refreshRailpackImage(target, identity, true, undefined, unavailable), "failed");
  assert.equal(await refreshRailpackImage(target, identity, true, undefined, unavailable), "known");
  await assert.rejects(refreshRailpackImage(target, identity, true, undefined, async () => { throw Error("Trivy absent"); }), /Trivy absent/);
  assert.equal((await readRailpackScan(target.id))?.report?.check.checkedAt, check.checkedAt);
  assert.equal(await refreshRailpackImage(target, { ...identity, deploymentId: "nouveau" }, false, undefined, scan), "checked");
  assert.equal(received.at(-1), undefined);
});

test("Contrôle autonome : une image publique identifiée est analysée même sans dépôt Git", async () => {
  const { detail, target } = fixture();
  target.repository = null; target.mode = "archive";
  detail.railway![0].services[0].image = "postgres:17";
  let written: AutomaticControl | undefined, scans = 0;
  const result = await reconcileAutomaticControls({}, {
    projects: async () => [detail.project], detail: async () => detail, targets: async () => [target],
    scan: async (_target, source) => { scans++; assert.match(source.image!, /^docker\.io\/library\/postgres@sha256:/); return { checks: [healthCheck({ tool: "Trivy", scope: source.image!, phase: "before", findings: [] })], updates: [], warnings: [], securityCoverage: { scope: "image", limitations: [] } }; },
    read: async () => null, write: async control => { written = control; }, claim: async () => async () => {}, log: async () => {},
  });
  assert.equal(scans, 1);
  assert.equal(result.checked, 1);
  assert.equal(result.limited, 0);
  assert.equal(written?.securityCoverage?.scope, "image");
});

test("Contrôle autonome : cadence horaire, nouveau déploiement et reprise des erreurs", () => {
  const { report } = fixture(), now = Date.parse(report.checkedAt!);
  assert.equal(automaticControlDue(null, report.identity, now), true);
  assert.equal(automaticControlDue(report, report.identity, now + controlRenewalInterval - 1), false);
  assert.equal(automaticControlDue(report, report.identity, now + controlRenewalInterval), true);
  assert.equal(automaticControlFresh(report, now + controlRenewalInterval), true);
  assert.equal(automaticControlDue(report, report.identity, now + controlInterval), true);
  assert.equal(automaticControlDue(report, "new-deployment", now), true);
  assert.equal(automaticControlDue(report, report.identity, now, true), true);
  const failed = { ...report, error: "offline" };
  assert.equal(automaticControlFresh(failed, now), false);
  assert.equal(automaticControlDue(failed, report.identity, now + 299_999), false);
  assert.equal(automaticControlDue(failed, report.identity, now + 300_000), true);
  assert.equal(automaticControlDue({ ...report, checkedAt: "invalid" }, report.identity, now), true);
  assert.equal(automaticControlFresh(report, now - 1), false);
});

test("Contrôle autonome : un push et son déploiement ne forcent qu’une analyse par révision du moteur", async () => {
  const { report, detail, target } = fixture(), now = Date.parse(report.checkedAt!), revision = "a".repeat(40);
  const evaluated = { ...report, attemptRevision: revision };
  assert.equal(automaticControlDue(evaluated, report.identity, now + 1, true, revision), false);
  assert.equal(automaticControlDue(evaluated, report.identity, now + 1, true, "b".repeat(40)), true);
  assert.equal(automaticControlDue(evaluated, "new-deployment", now + 1, true, revision), true);
  assert.equal(automaticControlDue(evaluated, report.identity, now + controlInterval, true, revision), true);
  assert.equal(automaticControlDue(evaluated, report.identity, now + 1, true), true, "La relance manuelle reste disponible");
  assert.equal(automaticControlDue({ ...evaluated, error: "offline" }, report.identity, now + 1, true, revision), false);
  assert.equal(automaticControlDue({ ...evaluated, error: "offline" }, report.identity, now + 300_000, true, revision), true);
  let stored: AutomaticControl | null = null, scans = 0;
  const dependencies = { projects: async () => [detail.project], detail: async () => detail, targets: async () => [target], scan: async () => { scans++; return { checks: report.checks, warnings: [], updates: [] }; }, read: async () => stored, write: async (value: AutomaticControl) => { stored = value; }, claim: async () => async () => {}, log: async () => {} };
  await reconcileAutomaticControls({ force: true, forceRevision: revision }, dependencies);
  await reconcileAutomaticControls({ force: true, forceRevision: revision }, dependencies);
  assert.equal(scans, 1);
  await reconcileAutomaticControls({ force: true, forceRevision: "b".repeat(40) }, dependencies);
  assert.equal(scans, 2);
});

test("Contrôle autonome : révision automatique GitHub, relance manuelle et configuration invalide", () => {
  const sha = "a".repeat(40);
  for (const event of ["push", "deployment_status"]) assert.equal(forcedControlRevision({ GITHUB_EVENT_NAME: event, GITHUB_SHA: sha }), sha);
  for (const event of ["schedule", "workflow_dispatch", undefined]) assert.equal(forcedControlRevision({ GITHUB_EVENT_NAME: event, GITHUB_SHA: sha }), undefined);
  assert.equal(forcedControlRevision({ VIGIE_CONTROL_FORCE_REVISION: sha }), sha);
  assert.throws(() => forcedControlRevision({ GITHUB_EVENT_NAME: "push", GITHUB_SHA: "invalid" }), /Révision/);
});

test("Contrôle autonome : verrou durable, récupération après arrêt et protection du nouveau propriétaire", async () => {
  const now = Date.now(), id = "lease-fixture";
  const expired = await claimAutomaticControl(id, now - 11 * 60_000);
  assert.ok(expired);
  const current = await claimAutomaticControl(id, now);
  assert.ok(current);
  await expired();
  assert.equal(await claimAutomaticControl(id, now), null, "l’ancien propriétaire ne supprime pas le verrou courant");
  await current();
  const next = await claimAutomaticControl(id, now);
  assert.ok(next); await next();
});

test("Contrôle autonome : exécution sans interface, conservation des résultats et isolation des pannes", async () => {
  const { detail, target, report } = fixture();
  const targets = [target, { ...target, id: "healthy" }];
  await writeAutomaticControl({ ...report, checkedAt: new Date(Date.now() - 2 * controlInterval).toISOString(), attemptedAt: new Date(Date.now() - 2 * controlInterval).toISOString() });
  const scanned: string[] = [];
  const dependencies = {
    projects: async () => [detail.project, { ...detail.project, id: "archived", lifecycle: "archived" as const }],
    detail: async () => detail,
    targets: async () => targets,
    scan: async (item: UpdateTarget) => { scanned.push(item.id); if (item.id === target.id) throw new ApiError("Le dépôt ne répond pas.", 502); return { checks: [], updates: [], warnings: [] }; },
    read: readAutomaticControl, write: writeAutomaticControl, claim: claimAutomaticControl,
    log: async () => {},
  };
  assert.deepEqual(await reconcileAutomaticControls({}, dependencies), { checked: 1, failed: 1, known: 0, deferred: 0, limited: 0 });
  assert.deepEqual(scanned, [target.id, "healthy"]);
  const failed = (await readAutomaticControl(target.id))!;
  assert.deepEqual(failed.checks, report.checks, "la dernière preuve reste conservée avec son ancienne date");
  assert.ok(failed.error);
  assert.equal(failed.incident?.reason, "Le dépôt ne répond pas.");
  assert.equal(automaticControlFresh(failed), false);
  scanned.length = 0;
  assert.deepEqual(await reconcileAutomaticControls({}, dependencies), { checked: 0, failed: 0, deferred: 0, limited: 0, known: 0 });
  assert.deepEqual(scanned, [], "aucun nouveau scan avant son échéance");
  const release = await claimAutomaticControl("healthy"); assert.ok(release);
  assert.deepEqual(await reconcileAutomaticControls({ force: true }, dependencies), { checked: 0, failed: 0, known: 1, deferred: 1, limited: 0 });
  await release();
  for (let attempt = 0; attempt < 2; attempt++) {
    const engine = await reconcileAutomaticControls({ force: true }, { ...dependencies, targets: async () => [target], scan: async () => { throw new Error("engine"); } });
    assert.equal(engine.failed, 1);
    assert.equal(engine.known, 0);
  }
});

test("Contrôle autonome : un déploiement qui change pendant le scan ne reçoit pas le rapport précédent", async () => {
  const { detail, target } = fixture(); target.id = "changed-during-scan";
  let written: AutomaticControl | undefined;
  const result = await reconcileAutomaticControls({ projectId: detail.project.id }, {
    projects: async () => [detail.project, { ...detail.project, id: "another-project" }], detail: async () => detail, targets: async () => [target],
    scan: async () => { detail.railway![0].services[0].activeDeployments[0].id = "new"; return { checks: [], updates: [], warnings: [] }; },
    read: async () => null, write: async control => { written = control; }, claim: claimAutomaticControl, log: async () => {},
  });
  assert.equal(result.failed, 1); assert.ok(written?.error); assert.equal(written?.checkedAt, undefined);
});

test("Santé : alertes et versions automatiques liées au déploiement actuel, expiration et pannes visibles", () => {
  const { detail, target, report } = fixture();
  const state = { enabled: false, targets: [target], runs: [], automaticControls: [report] };
  const health = projectHealth(detail, state);
  assert.equal(health.security.length, 1);
  assert.equal(health.securityFromScan, true);
  assert.ok(health.updates.includes("library 1.0.0 → 2.0.0"));
  report.error = "offline";
  assert.equal(projectHealth(detail, state).securityFromScan, true, "les alertes déjà connues restent visibles pendant la panne");
  assert.equal(projectHealth(detail, state).incomplete, true);
  delete report.error;
  report.checkedAt = new Date(Date.now() - controlInterval).toISOString();
  assert.equal(projectHealth(detail, state).securityFromScan, true, "l’expiration ne fait pas disparaître les alertes connues");
  report.checks = [];
  assert.equal(projectHealth(detail, state).securityFromScan, false);
  report.checkedAt = new Date().toISOString();
  detail.railway![0].services[0].activeDeployments[0].id = "redeployed-same-commit";
  assert.equal(projectHealth(detail, state).security.length, 0);
  assert.equal(projectHealth(detail, state).incomplete, true);
});

test("Couverture partielle : un service externe ne masque pas un contrôle npm réussi, sans inventer une couverture complète", () => {
  const { detail, target, report } = fixture();
  report.checks[0].findings = [];
  const external = { ...target, id: "external", repository: null, mode: "archive" as const };
  const state = { enabled: false, targets: [target, external], runs: [], automaticControls: [report, {...report, targetId: external.id, checks: [], error: "Image externe non analysée"}] };
  assert.equal(hasVerifiedSecurityControl(detail, state), true);
  assert.equal(projectHealth(detail, state).incomplete, true);
  state.automaticControls = state.automaticControls.slice(1);
  assert.equal(hasVerifiedSecurityControl(detail, state), false, "un service externe inconnu ne produit pas de faux zéro");
  state.automaticControls = [report];
  detail.railway![0].services[0].activeDeployments[0].id = "new";
  assert.equal(hasVerifiedSecurityControl(detail, state), false, "un ancien déploiement n’autorise pas l’affichage d’un zéro partiel");
});

test("Source du contrôle : refuser des instances avec des commits différents ou une racine différente", () => {
  const { detail, target } = fixture(), service = detail.railway![0].services[0];
  service.activeDeployments.push(structuredClone(service.activeDeployments[0]));
  service.activeDeployments[1].evidence!.commit = "a".repeat(40);
  assert.equal(controlSource(target, detail), null);
  service.activeDeployments.pop();
  service.activeDeployments[0].evidence!.rootDirectory = "/other";
  assert.equal(controlSource(target, detail), null);
  service.activeDeployments[0].evidence!.rootDirectory = "/backend";
  detail.railway![0].observedAt = new Date(Date.now() - 16 * 60_000).toISOString();
  assert.equal(controlSource(target, detail), null, "un relevé hébergeur périmé ne confirme pas le commit courant");
});

test("Contrôle réel depuis la base : les observations hébergeur sont chargées sans assemblage fictif", async () => {
  process.env.VIGIE_CONNECTOR_ENCRYPTION_KEY = randomBytes(32).toString("hex");
  const project = await createProject("live", createProjectSchema.parse({ name: "Observed fixture", url: "https://observed.example.test" }));
  const connection = await saveVercelConnection({ name: "Observed fixture", teamId: `team_${randomUUID().replaceAll("-", "")}`, secret: "unit-test-only" });
  const at = new Date().toISOString(), commit = "c".repeat(40);
  const remote: VercelProject = { id: `prj_${randomUUID().replaceAll("-", "")}`, name: project.name, teamId: connection.teamId, teamSlug: "qa", teamName: "QA", framework: "nextjs", nodeBranch: "24.x", rootDirectory: null, repository: "qa/observed", productionBranch: "main", domains: [], excluded: false, clientSuggestion: null, latest: null, production: { id: "deployed", state: "READY", target: "production", createdAt: at, url: project.url, framework: "nextjs", nodeBranch: "24.x", repository: "qa/observed", branch: "main", commit, regions: [] } };
  await applyVercelSnapshot(connection.id, [remote]);
  await linkVercelProject(connection.id, remote.id, project.id);
  const detail = await observedProjectDetail(project.id, "live");
  const target = (await updateTargets(project.id))[0];
  assert.equal(detail.vercel?.[0].production?.commit, commit);
  assert.equal(controlSource(target, detail)?.commit, commit);
  assert.equal(await automaticControlsNeeded("vercel", false, project.id), true);
  assert.equal(await automaticControlsNeeded("railway", false, project.id), false);
  let scanned = false;
  const result = await reconcileAutomaticControls({ provider: "vercel" }, {
    projects: async () => [project], detail: observedProjectDetail, targets: updateTargets,
    scan: async (_target, source) => { assert.equal(source.commit, commit); scanned = true; return { checks: [], updates: [], warnings: [] }; },
    read: readAutomaticControl, write: writeAutomaticControl, claim: claimAutomaticControl, log: async () => {},
  });
  assert.equal(scanned, true);
  assert.equal(result.checked, 1);
  assert.equal(result.failed, 0);
  assert.equal((await readAutomaticControl(target.id))?.error, undefined);
  assert.equal(await automaticControlsNeeded("vercel", false, project.id), false);
  assert.equal(await automaticControlsNeeded("vercel", true, project.id, "a".repeat(40)), true);
  assert.deepEqual(await reconcileAutomaticControls({ provider: "vercel", projectId: project.id }),
    { checked: 0, failed: 0, deferred: 0, limited: 0, known: 0 });
  remote.production!.id = "same-commit-redeployed";
  await applyVercelSnapshot(connection.id, [remote]);
  assert.equal(await automaticControlsNeeded("vercel", false, project.id), true);
  let scans = 0, writes = 0, logged = 0;
  let previous: AutomaticControl | null = {
    targetId: target.id, identity: "unavailable", attemptedAt: at, checks: [], updates: [], warnings: [], error: "Ancien incident",
  };
  const pendingControl = {
    projects: async () => [project], detail: observedProjectDetail, targets: updateTargets,
    scan: async () => { scans++; return { checks: [], warnings: [], updates: [] }; },
    read: async () => previous, write: async (value: AutomaticControl) => { writes++; previous = value; },
    claim: async () => async () => {}, log: async () => { logged++; },
  };
  for (const state of ["BUILDING", "READY"]) {
    remote.production!.state = state;
    remote.production!.publication = "pending";
    await applyVercelSnapshot(connection.id, [remote]);
    assert.equal(await automaticControlsNeeded("vercel", false, project.id), false);
    assert.deepEqual(await reconcileAutomaticControls({ provider: "vercel", projectId: project.id }, pendingControl),
      { checked: 0, failed: 0, deferred: 1, limited: 0, known: 0 });
    const waiting = await observedProjectDetail(project.id, "live");
    const coverage = projectSecurity(waiting, { enabled: true, runs: [], targets: await updateTargets(project.id), automaticControls: [previous!] });
    assert.equal(coverage.services[0].waitingForPublication, true);
    assert.equal(coverage.services[0].status, "pending");
  }
  assert.deepEqual([scans, writes, logged], [0, 0, 0]);
  remote.production!.publication = "published";
  await applyVercelSnapshot(connection.id, [remote]);
  assert.equal(await automaticControlsNeeded("vercel", false, project.id), true);
  assert.equal((await reconcileAutomaticControls({ provider: "vercel", projectId: project.id }, pendingControl)).checked, 1);
  assert.deepEqual([scans, writes], [1, 1]);
  // The same deployed-source identity remains usable without a Git repository.
  remote.repository = null; remote.production!.repository = null; remote.production!.commit = null;
  await applyVercelSnapshot(connection.id, [remote]);
  const noGitTargets = await updateTargets(project.id);
  let deploymentRead = false;
  const noGit = await reconcileAutomaticControls({ provider: "vercel", force: true }, {
    projects: async () => [project], detail: observedProjectDetail, targets: async () => noGitTargets,
    scan: async (_target, source) => { assert.equal(source.deploymentId, "same-commit-redeployed"); assert.equal(source.commit, null); deploymentRead = true; return { checks: [], updates: [], warnings: [] }; },
    read: readAutomaticControl, write: writeAutomaticControl, claim: claimAutomaticControl, log: async () => {},
  });
  assert.equal(deploymentRead, true); assert.equal(noGit.checked, 1); assert.equal(noGit.limited, 0);
});

test("Parc : limiter à trois projets simultanés pour ne pas retarder tout le parc derrière un scan lent", async () => {
  const { detail, target } = fixture();
  const projects = Array.from({length: 7}, (_, index) => ({...detail.project, id: `parallel-${index}`}));
  let active = 0, maximum = 0;
  const result = await reconcileAutomaticControls({}, {
    projects: async () => projects,
    detail: async id => ({...detail, project: {...detail.project, id}}),
    targets: async id => [{...target, id: `target-${id}`, projectId: id}],
    scan: async () => {
      maximum = Math.max(maximum, ++active);
      await new Promise(resolve => setTimeout(resolve, 10));
      active--;
      return {checks: [], updates: [], warnings: []};
    },
    read: async () => null, write: async () => {}, claim: async () => async () => {}, log: async () => {},
  });
  assert.equal(result.checked, 7);
  assert.equal(maximum, 3);
});
