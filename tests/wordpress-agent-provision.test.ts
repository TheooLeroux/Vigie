import "./auth-fixture";
import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { saveHostingConnection } from "../src/lib/hosting-connections";
import { applyDiscoverySnapshot, hostingDiscovery } from "../src/lib/hosting-discovery";
import { createProject, transaction } from "../src/lib/db";
import { createProjectSchema } from "../src/lib/validation";
import { configureUpdateSource } from "../src/lib/updates/service";
import { updateTargets } from "../src/lib/updates/targets";
import { readUpdateSource, writeUpdateSource } from "../src/lib/updates/storage";
import { agentDirectory } from "../src/lib/updates/wordpress-agent";

process.env.VIGIE_CONNECTOR_ENCRYPTION_KEY = randomBytes(32).toString("hex");
test("Agent local : seul un agent prêt en production qualifie le site, la configuration par l’ancienne route reste suspendue", async () => {
  const domain = `${randomUUID()}.example.test`, root = `/home/agenttest/${domain}`;
  const host = await saveHostingConnection({ name: "Agent fixture", endpoint: "https://gaz.o2switch.net:2083", username: "agenttest", authMode: "token", secret: "fixture-no-real-secret" });
  const project = await transaction(async () => {
    const project = await createProject("live", createProjectSchema.parse({ name: "Agent fixture", url: `https://${domain}` }));
    await applyDiscoverySnapshot(host, { observedAt: new Date().toISOString(), installations: [{ documentRoot: root, domains: [domain], aliases: [], kind: "wordpress", version: "6.8.3", inspectionError: null, suggestedEnvironment: "production" }] });
    return project;
  });
  const item = (await hostingDiscovery(host.id)).installations[0]; assert.equal(item.project?.id, project.id);
  const target = (await updateTargets(project.id))[0];
  assert.equal(target.configured, false);
  assert.equal(target.capability?.status, "qualify");
  assert.match(target.unavailable!, /Agent de production WordPress à confirmer/);
  await assert.rejects(configureUpdateSource(project.id, { targetId: target.id, localAgent: true }), /suspendues/);
  assert.equal(await readUpdateSource(target.id), null);
  const agent = { protocol: "vigie-local-v1" as const, directory: agentDirectory(root, "agenttest"), secret: randomBytes(32).toString("hex"), phpBinary: "/php", wpBinary: "/wp", environment: "production" as const, ready: true };
  await writeUpdateSource(target.id, project.id, { localAgent: { ...agent, ready: false } });
  assert.equal((await updateTargets(project.id))[0].configured, false);
  await writeUpdateSource(target.id, project.id, { localAgent: agent });
  const [ready] = await updateTargets(project.id);
  assert.equal(ready.configured, true);
  assert.equal(ready.capability?.status, "automatic");
  assert.equal(ready.unavailable, null);
  await assert.rejects(configureUpdateSource(project.id, { targetId: target.id, localAgent: true }), /suspendues/);
});
