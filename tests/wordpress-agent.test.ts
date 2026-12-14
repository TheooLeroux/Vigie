import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { accountWordPressBackup, agentDirectory, agentRequestId, assertAgentRunStopped, checkAgentHeartbeat, openAgentPayload, signAgentPayload, type AgentFiles, type LocalAgentSettings } from "../src/lib/updates/wordpress-agent";

test("Une sauvegarde attend le compte et libère le verrou seulement après un arrêt confirmé", async () => {
  for (const outcome of ["success", "failed", "unknown"]) {
    const events: string[] = [];
    let claims = 0;
    const run = accountWordPressBackup("account", async () => {
      events.push("backup");
      if (outcome !== "success") throw Error("interruption");
    }, async () => {
      events.push("receipt");
      if (outcome === "unknown") throw Error("en cours");
    }, async () => ++claims === 1 ? null : async () => { events.push("released"); },
    async () => { events.push("wait"); });
    if (outcome === "success") await run;
    else await assert.rejects(run, /interruption/);
    assert.deepEqual(events, ["wait", "backup", ...(outcome !== "success" ? ["receipt"] : []), ...(outcome !== "unknown" ? ["released"] : [])]);
  }
});

const root = "/home/fixture/site";
const settings: LocalAgentSettings = { protocol: "vigie-local-v1", directory: agentDirectory(root, "fixture"), secret: randomBytes(32).toString("hex"), phpBinary: "/opt/alt/php83/usr/bin/php", wpBinary: "/usr/local/bin/wp", environment: "staging", ready: true };
test("Un signal signé ancien ou étranger ne peut pas valider une nouvelle inspection", () => {
  const now = 1_800_000_000;
  const check = (time: number, site = root) => checkAgentHeartbeat(JSON.stringify(signAgentPayload({
    protocol: settings.protocol, root: site, time
  }, settings.secret)), settings, root, now * 1000);
  check(now - 60);
  assert.throws(() => check(now - 601), /cron PHP/);
  assert.throws(() => check(now + 61), /non concordant/);
  assert.throws(() => check(now, root + "2"), /non concordant/);
});
test("Agent local : signature des deux sens, altération et clé d’inventaire refusées", () => {
  const body = { operation: "inspect", id: randomUUID(), root };
  const signed = signAgentPayload(body, settings.secret);
  assert.deepEqual(openAgentPayload(signed, settings.secret), body);
  assert.throws(() => openAgentPayload({ ...signed, payload: Buffer.from('{"operation":"update"}').toString("base64") }, settings.secret), /Signature/);
  assert.throws(() => openAgentPayload(signed, randomBytes(32).toString("hex")), /Signature/);
  assert.throws(() => agentDirectory("/home/fixture/../../public", "fixture"), /non autorisé/);
  assert.throws(() => agentDirectory("/home/other/site", "fixture"), /non autorisé/);
  assert.throws(() => agentDirectory("/home/fixture/.vigie-agent/site", "fixture"), /hors/);
});
test("Agent local : la fin de GitHub Actions ne suffit pas à clôturer une tâche locale encore en attente ou active", async () => {
  const run = randomUUID(), id = agentRequestId(run, "update"), data = new Map<string, string>();
  const files: AgentFiles = { read: async name => data.get(name) || null };
  data.set(`jobs/${id}.json`, "present");
  await assert.rejects(assertAgentRunStopped(files, settings, root, run), /attente/);
  const result = { id, runId: run, operation: "update", root, stage: "running", startedAt: Math.floor(Date.now()/1000) };
  data.set(`results/${id}.json`, JSON.stringify(signAgentPayload(result, settings.secret)));
  await assert.rejects(assertAgentRunStopped(files, settings, root, run), /verrou/);
  data.set(`results/${id}.json`, JSON.stringify(signAgentPayload({ ...result, stage: "failed" }, settings.secret)));
  await assertAgentRunStopped(files, settings, root, run);
});
