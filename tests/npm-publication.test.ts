import "./auth-fixture";
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { fingerprint, hash, ProposalJournal } from "../src/lib/updates/npm-proposal";
import { publishNpmProposal } from "../src/lib/updates/npm-publication";
import { pinHostedManifest } from "../src/lib/updates/hosted-npm-plan";
import { projectDatabaseCheck } from "../src/lib/updates/database-check";
import { captureRailwayNpmBuild, railwayNpmBuildCommand, readRailwayBuildLog } from "../src/lib/updates/railway-build-inventory";
import type { UpdateTarget } from "../src/lib/updates/types";

process.env.VIGIE_CONNECTOR_ENCRYPTION_KEY = "a".repeat(64);

for (const [provider, manager, probe] of [["railway", "npm", true], ["railway", "npm", false], ["vercel", "npm", false], ["railway", "pnpm", false]] as const) {
  const lockName = manager === "pnpm" ? "pnpm-lock.yaml" : "package-lock.json";
  test(probe ? "NESAPP bloque avant envoi et reprend le contrôle BDD après publication sans renvoyer" : provider + " " + manager + " publie uniquement les octets validés et reprend la même publication", async () => {
    const source = await mkdtemp(join(tmpdir(), "vigie-envoi-"));
    const journal = new ProposalJournal(":memory:", "test");
    try {
      const target: UpdateTarget = {
        id: randomUUID(),
        provider,
        root: "app",
        mode: "git",
        projectId: "p",
        name: "test",
        connectionId: "c",
        remoteId: "s",
        environmentId: "production",
        repository: "client/app",
        branch: "main",
        builder: "RAILPACK",
        url: "https://example.test",
        configured: true,
        unavailable: null,
      };
      const initial = { manifest: '{"name":"test"}', lock: "{}" },
        best = { manifest: '{"name":"test","version":"2.0.0"}', lock: '{"packages":{}}' };
      const names = ["app/package.json", "app/" + lockName];
      await mkdir(join(source, "app"));
      await writeFile(join(source, names[0]), initial.manifest);
      await writeFile(join(source, names[1]), initial.lock);
      const input: Parameters<typeof publishNpmProposal>[0] = {
        target,
        source,
        names,
        previousId: "previous",
        node: "24.0.0",
        commit: "a".repeat(40),
        lockName,
        pnpmVersion: manager === "pnpm" ? "9.15.9" : undefined,
        initial,
        best,
        journal,
      };
      let sent = 0,
        checked = 0,
        current = "another";
      async function send() {
        assert.equal(await readFile(join(source, names[0]), "utf8"), best.manifest);
        assert.equal(await readFile(join(source, names[1]), "utf8"), best.lock);
        sent++;
        return "published";
      }
      const adapters = {
        remember: async () => {},
        find: async () => undefined,
        preflight: async () => current,
        recovery: async () => {},
        health: async () => {
          checked++;
        },
        wait: async () => "published",
        vercel: async (
          _target: UpdateTarget,
          _source: string,
          _files: string[],
          _node: string,
          _id: string,
          install?: string
        ) => {
          assert.equal(provider, "vercel");
          assert.ok(install?.includes(hash(best.lock)));
          return send();
        },
        railway: async (_target: UpdateTarget, _source: string, requestId: string) => {
          assert.equal(provider, "railway");
          const config = JSON.parse(await readFile(join(source, "app/railpack.json"), "utf8"));
          if (manager === "pnpm") assert.ok(config.steps.install.commands.some((c: unknown) => typeof c === "string" && c.includes("pnpm@9.15.9") && c.includes("--frozen-lockfile")));
          else {
            assert.match(config.steps.install.commands.at(-3), /^npm ci /);
            assert.match(config.steps.install.commands.at(-2), /^sha256sum -c /);
            assert.ok(config.steps.install.commands.at(-1).includes(requestId));
          }
          return send();
        },
      };
      await assert.rejects(publishNpmProposal(input, adapters), /contrôles/);
      journal.save("build:" + fingerprint(best), { files: best });
      await assert.rejects(publishNpmProposal(input, adapters), /changé/);
      assert.equal(sent, 0);
      current = "previous";
      if (probe) {
        const { createProject } = await import("../src/lib/db");
        const { createProjectSchema } = await import("../src/lib/validation");
        target.projectId = (await createProject("live", createProjectSchema.parse({name: "NESAPP test", url: "https://example.test"}))).id;
        const phases: string[] = [];
        let failing = "before";
        const check: typeof projectDatabaseCheck = (projectId, phase, id) => {
          phases.push(phase);
          assert.equal(projectId, target.projectId);
          return projectDatabaseCheck("f458d781-18cd-48d3-b65b-42372755dd04", phase, id, async () => Response.json({
            status: "healthy", success: true, db: failing === phase ? "down" : "up", timestamp: new Date().toISOString(),
          }));
        };
        await assert.rejects(publishNpmProposal(input, adapters, check), /BDD avant publication/);
        assert.equal(sent, 0);
        failing = "after";
        await assert.rejects(publishNpmProposal(input, adapters, check), /BDD après publication/);
        assert.equal(sent, 1);
        failing = "";
        const resumed = await publishNpmProposal(input, adapters, check);
        assert.equal(resumed.status, "publiée");
        assert.equal(sent, 1);
        assert.deepEqual(phases, ["before", "before", "after", "after"]);
        return;
      }
      const expected = { status: "publiée", deploymentId: "published", lockHash: hash(best.lock) };
      assert.deepEqual(await publishNpmProposal(input, adapters), expected);
      assert.deepEqual(await publishNpmProposal(input, adapters), expected);
      assert.equal(sent, 1);
      assert.equal(checked, 2);
    } finally {
      journal.close();
      await rm(source, { recursive: true, force: true });
    }
  });
}
test("Railway rattache les paquets réellement installés à un build et refuse un autre déploiement", { skip: process.platform === "win32" }, async () => {
  const folder = await mkdtemp(join(tmpdir(), "vigie-build-railway-"));
  const requestId = randomUUID(), deploymentId = randomUUID();
  const lock = JSON.stringify({ name: "fixture", version: "1.0.0", lockfileVersion: 3, packages: {
    "": { name: "fixture", version: "1.0.0", dependencies: { example: "1.0.0" } },
    "node_modules/example": { name: "example", version: "1.0.0" },
  } });
  try {
    await mkdir(join(folder, "node_modules/example"), { recursive: true });
    await writeFile(join(folder, "node_modules/example/package.json"), '{"name":"example","version":"1.0.0"}');
    await writeFile(join(folder, "package.json"), '{"name":"fixture","version":"1.0.0","dependencies":{"example":"1.0.0"}}');
    await writeFile(join(folder, "package-lock.json"), lock);
    const command = await railwayNpmBuildCommand(requestId, "package-lock.json");
    const options = { cwd: folder, encoding: "utf8" as const, timeout: 20_000 };
    const logEvents = (output: string) => output.split("\n").filter(line => line.startsWith("VIGIE_INSTALLED_V2"))
      .map(message => ({ message: "#12 0.123 " + message }));
    const events = logEvents(execFileSync(process.execPath, command.split(" ").slice(1), options));
    const manifest = readRailwayBuildLog(events, requestId, hash(lock));
    assert.deepEqual(manifest.packages, [{ name: "example", version: "1.0.0", instances: 1 }]);
    const dockerEvents = logEvents(execFileSync("sh", ["-c", command], options));
    assert.deepEqual(readRailwayBuildLog(dockerEvents, requestId, hash(lock)).packages, manifest.packages);
    assert.throws(() => readRailwayBuildLog(events, randomUUID(), hash(lock)), /cette publication/);
    assert.throws(() => readRailwayBuildLog(events, requestId, "0".repeat(64)), /cette publication/);
    let active = deploymentId, changeDuringRead = false;
    const readers = {
      instance: async () => ({ serviceInstance: { activeDeployments: [{ id: active, status: "SUCCESS", meta: {
        cliMessage: "vigie-update-" + requestId, imageDigest: "sha256:" + "d".repeat(64),
      } }] } }),
      logs: async (_target: UpdateTarget, _query: string, variables: unknown) => {
        assert.deepEqual(variables, { deploymentId, filter: "VIGIE_INSTALLED_V2" });
        if (changeDuringRead) active = randomUUID();
        return { buildLogs: events };
      },
    };
    const target = { provider: "railway" } as UpdateTarget;
    assert.equal((await captureRailwayNpmBuild(target, deploymentId, requestId, hash(lock), readers))?.deploymentId, deploymentId);
    changeDuringRead = true;
    assert.equal(await captureRailwayNpmBuild(target, deploymentId, requestId, hash(lock), readers), undefined);
  } finally { await rm(folder, { recursive: true, force: true }); }
});

test("Le build Vercel conserve les scripts et les catégories du vrai manifeste", () => {
  const manifest = { scripts: { build: "next build" }, dependencies: { react: "^18" }, devDependencies: { tsc: "^1" } };
  const plan = {
    commit: "a",
    productionId: "b",
    versions: { react: "19.0.0", tsc: "1.1.0" },
    overrides: {},
    allowances: [],
  };
  pinHostedManifest(manifest, plan);
  assert.deepEqual(manifest, {
    scripts: { build: "next build" },
    dependencies: { react: "19.0.0" },
    devDependencies: { tsc: "1.1.0" },
  });
  assert.throws(() => pinHostedManifest(manifest, { ...plan, versions: { react: "19.0.0" } }));
});
