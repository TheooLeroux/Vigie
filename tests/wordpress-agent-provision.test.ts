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
test("Agent local : le retrait bloque aussi les anciennes demandes et les agents déjà prêts", async () => {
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
  assert.match(target.unavailable!, /suspendues/);
  await assert.rejects(configureUpdateSource(project.id, { targetId: target.id, localAgent: true }), /suspendues/);
  assert.equal(await readUpdateSource(target.id), null);
  await writeUpdateSource(target.id, project.id, { localAgent: { protocol: "vigie-local-v1", directory: agentDirectory(root, "agenttest"), secret: randomBytes(32).toString("hex"), phpBinary: "/php", wpBinary: "/wp", environment: "production", ready: true } });
  assert.match((await updateTargets(project.id))[0].unavailable!, /suspendues/);
});
