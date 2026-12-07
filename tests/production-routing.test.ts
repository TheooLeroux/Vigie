import "./auth-fixture";
import { randomUUID } from "node:crypto";
import type { VercelProject } from "../src/lib/vercel-types";
import assert from "node:assert/strict";
import test from "node:test";
import { productionRouting } from "../src/lib/production-routing";
import { productionTargetHeld, publicHosting } from "../src/lib/production-observation";
import { inspectPublicProduction } from "../src/lib/public-production";

const project = { id: "lovidol", url: "https://lovidol.example.test/" };
const at = (minute: number) => new Date(Date.UTC(2026, 11, 7, 12, minute)).toISOString();
const wp = { id: "wp", name: "Ancien WordPress", provider: "o2switch" as const, projectId: project.id, domains: ["lovidol.example.test"], ready: true };

test("Un changement Shopify doit être confirmé avant d’écarter le WordPress", async () => {
  const shop = { provider: "shopify", status: 200 } as const;
  const first = productionRouting(project, shop, [wp], at(0))!;
  assert.equal(first.status, "changed");
  assert.equal(first.availability, "available");
  assert.deepEqual(first.held, []);
  const replay = productionRouting(project, shop, [wp], at(1), first)!;
  assert.deepEqual(replay.held, []);
  const confirmed = productionRouting(project, shop, [wp], at(10), first)!;
  assert.equal(productionTargetHeld({ routing: confirmed }, "o2switch", wp.id), true);
  const failure = productionRouting(project, {}, [wp], at(20), confirmed)!;
  assert.equal(failure.status, "unknown");
  assert.deepEqual(failure.held, confirmed.held);
  assert.equal(publicHosting(failure, Date.parse(at(20)))?.provider, "Shopify");
  const rollback = productionRouting(project, { provider: "o2switch", status: 200 }, [wp], at(30), failure)!;
  assert.deepEqual(rollback.held, confirmed.held);
  assert.deepEqual(productionRouting(project, { provider: "o2switch", status: 200 }, [wp], at(40), rollback)!.held, []);
});

test("Une boutique Shopify découverte sans installation historique confirme son hébergeur", () => {
  const discovered = productionRouting(project, { provider: "shopify", status: 200 }, [], at(0))!;
  assert.equal(discovered.status, "confirmed");
  assert.equal(publicHosting(discovered, Date.parse(at(0)))?.provider, "Shopify");
});

test("Le service Vercel actif reste suivi lorsque le répertoire o2switch est écarté", () => {
  const active = { ...wp, id: "frontend", name: "Frontend", provider: "vercel" as const };
  const sibling = { ...wp, id: "autre", domains: ["api.example.test"] };
  const reading = { provider: "vercel", status: 200 } as const;
  const first = productionRouting(project, reading, [wp, active, sibling], at(0))!;
  const verified = productionRouting(project, reading, [wp, active, sibling], at(10), first)!;
  assert.deepEqual(verified.held, ["o2switch:wp"]);
  assert.deepEqual(verified.candidates, [{ id: "frontend", name: "Frontend", provider: "vercel" }]);
  assert.equal(productionRouting(project, reading, [{ ...active, projectId: "other" }, wp], at(10))!.status, "ambiguous");
});

test("La cible Vercel précédente est reconnue lorsque le domaine change de projet", () => {
  const original = { ...wp, provider: "vercel" as const, id: "original" };
  const next = { ...original, id: "replacement", projectId: null };
  const reading = { provider: "vercel", status: 200 } as const;
  const before = productionRouting(project, reading, [original], at(0))!;
  const revised = [{ ...original, domains: [] }, next];
  const change = productionRouting(project, reading, revised, at(10), before)!;
  const stable = productionRouting(project, reading, revised, at(20), change)!;
  assert.deepEqual(stable.held, ["vercel:original"]);
  assert.deepEqual(stable.candidates.map(item => item.id), ["replacement"]);
});


test("Un retour arrière entre deux projets déjà liés écarte la cible qui vient de perdre le domaine", () => {
  const prior = { ...wp, id: "prior", provider: "vercel" as const, domains: [] };
  const current = { ...prior, id: "current", domains: ["lovidol.example.test"] };
  const reading = { provider: "vercel", status: 200 } as const;
  const before = productionRouting(project, reading, [prior, current], at(0))!;
  const switched = [{ ...prior, domains: current.domains }, { ...current, domains: [] }];
  const first = productionRouting(project, reading, switched, at(10), before)!;
  assert.equal(first.status, "changed");
  assert.deepEqual(productionRouting(project, reading, switched, at(20), first)!.held, ["vercel:current"]);
});

test("La disponibilité refuse les adresses locales et les URLs authentifiées", async () => {
  assert.deepEqual(await inspectPublicProduction("https://127.0.0.1/"), {});
  assert.deepEqual(await inspectPublicProduction("https://user:password@example.test/"), {});
});

test("Vercel : un domaine vérifié déplacé dans la même équipe rattache le nouveau projet au second relevé", async t => {
  const { createProject, save } = await import("../src/lib/db");
  const { createProjectSchema } = await import("../src/lib/validation");
  const { applyVercelSnapshot, saveVercelConnection, vercelState } = await import("../src/lib/vercel");
  const { auditProductionRouting } = await import("../src/lib/production-routing");
  process.env.VIGIE_CONNECTOR_ENCRYPTION_KEY = "b".repeat(64);
  t.mock.timers.enable({ apis: ["Date"], now: new Date(at(0)) });
  const site = await createProject("live", createProjectSchema.parse({ name: "Migration Vercel", url: "https://movement.example.test" }));
  const c = await saveVercelConnection({ name: "Vercel migré", teamId: "team_MigrationTest", secret: "unit-test-token" });
  await save("accesses", "live", { id: randomUUID(), projectId: site.id, label: "Vercel", kind: "hosting", url: "https://vercel.com/migration/ancien" }, site.id);
  const deployed = (id: string, name: string, domains: VercelProject["domains"]): VercelProject => ({
    id, name, teamId: c.teamId, teamSlug: "migration", teamName: "Migration", domains, excluded: false,
    clientSuggestion: null, framework: null, nodeBranch: null, rootDirectory: null, repository: null, productionBranch: null, latest: null,
    production: { id: "dpl_" + id, state: "READY", publication: "published", url: null, target: "production",
      createdAt: at(0), framework: null, nodeBranch: null, repository: null, branch: null, commit: null, regions: [] },
  });
  const domain = { name: "movement.example.test", verified: true, redirect: null, environment: "production" as const };
  const old = deployed("prj_old", "ancien", [domain]);
  const next = deployed("prj_new", "nouveau", [domain]);
  const inspect = async () => ({ status: 200, provider: "vercel" as const });
  await applyVercelSnapshot(c.id, [old]);
  await auditProductionRouting({ persist: true, inspect });
  t.mock.timers.tick(10 * 60_000);
  const move = [{ ...old, domains: [] }, next];
  await applyVercelSnapshot(c.id, move);
  await auditProductionRouting({ persist: true, inspect });
  assert.equal((await vercelState()).projects.find(remote => remote.id === next.id)?.projectId, null);
  t.mock.timers.tick(10 * 60_000);
  await applyVercelSnapshot(c.id, move);
  await auditProductionRouting({ persist: true, inspect });
  assert.equal((await vercelState()).projects.find(remote => remote.id === next.id)?.projectId, site.id);
  assert.equal((await vercelState()).projects.find(remote => remote.id === old.id)?.projectId, site.id);
});


