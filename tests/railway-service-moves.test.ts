import "./auth-fixture";
import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createProject, requireProject, save } from "../src/lib/db";
import { createProjectSchema } from "../src/lib/validation";
import { applyRailwaySnapshot, railwayState, saveRailwayConnection } from "../src/lib/railway";
import type { RailwayProject, RailwayService } from "../src/lib/railway-types";
import { auditProductionRouting } from "../src/lib/production-routing";
import { confirmRailwayServiceMove, listRailwayMoveCandidates, railwayMoveDomainVerified } from "../src/lib/railway-relocations";
import { observedProjectDetail } from "../src/lib/project-observations";
import { updateTargets } from "../src/lib/updates/targets";

const oldHost = "front.example.test";
const newHost = "front-remplace.up.railway.app";
const inspect = async () => ({ status: 200, provider: "railway" as const });

function instance(name: string, environmentId: string, hostname?: string, root = "/web"): RailwayService {
  return {
    id: randomUUID(), name, environmentId, environmentName: "production", domains: hostname ? [hostname] : [],
    repository: "fixture/app", image: null, builder: "RAILPACK", region: null, replicas: 1, rootDirectory: root,
    cronSchedule: null, healthcheckPath: null, latestDeployment: null,
    activeDeployments: [{ id: randomUUID(), status: "SUCCESS", createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
      evidence: { repository: "fixture/app", branch: "main", commit: "a".repeat(40), rootDirectory: root,
        framework: null, staticSite: false, imageDigest: null, railpackVersion: null, packages: [] } }],
  };
}

async function setup(t: TestContext, conserved: boolean) {
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-12-07T10:00:00Z") });
  process.env.VIGIE_CONNECTOR_ENCRYPTION_KEY = "3a".repeat(32);
  const domain = randomUUID() + "." + oldHost;
  const project = await createProject("live", createProjectSchema.parse({ name: domain, url: "https://" + domain }));
  const c = await saveRailwayConnection({ name: domain, workspaceId: randomUUID(), secret: "unit-test-railway" });
  const remote = (name: string, definitions: [string, string | undefined, string][]): RailwayProject => {
    const id = randomUUID();
    return { id: randomUUID(), name, workspaceId: c.workspaceId, workspaceName: domain, environments: [{ id, name: "production", ephemeral: false }],
      services: definitions.map(([label, host, root]) => instance(label, id, host, root)) };
  };
  const old = remote("Ancien projet", [["ancien frontend", domain, "/web"], ["base d’origine", undefined, "/base"]]);
  const next = remote("Projet de destination", [["nouveau frontend", conserved ? domain : newHost, "/web"],
    ["worker sans rapport", undefined, "/worker"], ["autre base", undefined, "/other-db"]]);
  // Historiquement, une référence vers l’ancienne console excluait le nouveau projet du rapprochement.
  await save("accesses", "live", { id: randomUUID(), projectId: project.id, kind: "hosting", label: "Railway",
    url: "https://railway.com/project/" + old.id }, project.id);
  await applyRailwaySnapshot(c.id, [old]);
  return { c, project, old, next, domain };
}

async function scopes(projectId: string) {
  return (await updateTargets(projectId)).map(t => [t.name, t.url]).sort();
}

test("Un domaine conservé rattache uniquement son bloc après deux preuves et une vérification Railway", async t => {
  const { c, project, old, next, domain } = await setup(t, true);
  await auditProductionRouting({ persist: true, inspect });
  t.mock.timers.tick(10 * 60_000);
  const remaining = { ...old, services: [{ ...old.services[0], domains: [] }, old.services[1]] };
  await applyRailwaySnapshot(c.id, [remaining, next]);
  await auditProductionRouting({ persist: true, inspect });
  assert.deepEqual((await scopes(project.id)).map(value => value[0]), ["ancien frontend", "base d’origine"]);
  const rawBefore = (await railwayState()).projects.filter(item => item.connectionId === c.id).map(item => [item.id, item.projectId, item.services.map(s => s.id)]);

  t.mock.timers.tick(10 * 60_000);
  await applyRailwaySnapshot(c.id, [remaining, next]);
  await auditProductionRouting({ persist: true, inspect, verifyRailwayDomain(connectionId, candidate) {
    return railwayMoveDomainVerified(connectionId, candidate, async () => Response.json({ data: { domains: {
      serviceDomains: [], customDomains: [{ id: "custom-domain", domain, status: { certificateStatus: "ISSUED", dnsRecords: [{ status: "PENDING" }] } }],
    } } }));
  } });
  assert.deepEqual((await scopes(project.id)).map(value => value[0]), ["ancien frontend", "base d’origine"]);

  t.mock.timers.tick(10 * 60_000);
  await applyRailwaySnapshot(c.id, [remaining, next]);
  let proofReads = 0;
  await auditProductionRouting({ persist: true, inspect, verifyRailwayDomain(connectionId, candidate) {
    return railwayMoveDomainVerified(connectionId, candidate, async (_url, init) => {
      proofReads++;
      const { variables } = JSON.parse(String(init?.body));
      assert.deepEqual(variables, { projectId: next.id, serviceId: next.services[0].id, environmentId: next.services[0].environmentId });
      return Response.json({ data: { domains: { serviceDomains: [], customDomains: [{ id: "custom-domain",
        domain, status: { certificateStatus: "ISSUED", dnsRecords: [{ status: "VALID" }, { status: "VALID" }] } }] } } });
    });
  } });
  assert.equal(proofReads, 1);
  assert.deepEqual(await scopes(project.id), [["base d’origine", null], ["nouveau frontend", "https://" + domain + "/"]]);
  assert.deepEqual((await railwayState()).projects.filter(item => item.connectionId === c.id)
    .map(item => [item.id, item.projectId, item.services.map(s => s.id)]), rawBefore);
  assert.equal((await requireProject(project.id, "live")).url, project.url);
  const view = await observedProjectDetail(project.id, "live");
  assert.deepEqual(view.railway?.find(item => item.id === next.id)?.services.map(s => s.id), [next.services[0].id]);
});

test("Une nouvelle URL attend une confirmation et met à jour uniquement l’adresse et le bloc déplacés", async t => {
  const { c, project, old, next } = await setup(t, false);
  await auditProductionRouting({ persist: true, inspect });
  t.mock.timers.tick(10 * 60_000);
  const remaining = { ...old, services: [old.services[1]] };
  await applyRailwaySnapshot(c.id, [remaining, next]);
  await auditProductionRouting({ persist: true, inspect: async () => ({ status: 404, provider: "railway" }) });
  assert.deepEqual(await scopes(project.id), [["base d’origine", null]]);
  const candidates = await listRailwayMoveCandidates(project.id);
  assert.equal(candidates.length, 1);
  const [candidate] = candidates;
  assert.equal(candidate.matchedDomain, null);
  const input = { projectId: project.id, moveId: candidate.moveId, remoteProjectId: candidate.remoteProjectId,
    serviceId: candidate.serviceId, environmentId: candidate.environmentId };
  await assert.rejects(confirmRailwayServiceMove({ ...input, serviceId: next.services[1].id }, inspect), /plus un remplaçant possible/);
  assert.equal((await requireProject(project.id, "live")).url, project.url);
  await confirmRailwayServiceMove(input, async url => {
    assert.equal(url, "https://" + newHost);
    return inspect();
  });
  assert.deepEqual(await scopes(project.id), [["base d’origine", null], ["nouveau frontend", "https://" + newHost + "/"]]);
  assert.equal((await requireProject(project.id, "live")).url, "https://" + newHost + "/");
  const rawDestination = (await railwayState()).projects.find(item => item.id === next.id)!;
  assert.equal(rawDestination.projectId, null);
  assert.deepEqual(rawDestination.services.map(service => service.id), next.services.map(service => service.id));
  assert.deepEqual(await listRailwayMoveCandidates(project.id), []);
  await assert.rejects(confirmRailwayServiceMove(input, inspect), /plus un remplaçant possible/);
});
