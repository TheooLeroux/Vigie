import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import {
  CandidateRefused,
  ProposalJournal,
  improves,
  propose,
  versions,
  type Files,
  type Alert,
} from "../src/lib/updates/npm-proposal";
import { npmAlerts } from "../scripts/npm-proposal-runner";

function files(recharts: string, utility: string): Files {
  const dependencies = { recharts, utility };
  return {
    manifest: JSON.stringify({ dependencies }),
    lock: JSON.stringify({
      lockfileVersion: 3,
      packages: {
        "": { dependencies },
        "node_modules/recharts": { version: recharts },
        "node_modules/utility": { version: utility },
      },
    }),
  };
}
const original = files("3.7.0", "1.0.0");
test("Une amélioration de l’audit ne suffit pas à autoriser une rétrogradation ou une version obsolète", () => {
  const alert: Alert = { id: "fixture", name: "utility", usage: "production", severity: "high" };
  assert.equal(improves(original, [alert], files("3.6.0", "1.1.0"), []), false);
  const deprecated = files("3.8.0", "1.1.0");
  const lock = JSON.parse(deprecated.lock);
  lock.packages["node_modules/recharts"].deprecated = "private-text";
  deprecated.lock = JSON.stringify(lock);
  assert.equal(improves(original, [alert], deprecated, []), false);
  assert.equal(improves(original, [alert], files("3.8.0", "1.1.0"), []), true);
});
const broken = ["3.11.3", "3.11.2", "3.11.1", "3.11.0", "3.10.1", "3.10.0"];
const high: Alert = { id: "notice-1", name: "utility", usage: "production", severity: "high" };
const residual: Alert = { id: "notice-2", name: "indirect", usage: "development", severity: "moderate" };

async function exercise(path: string, revision: string, crash = false) {
  const journal = new ProposalJournal(path, revision),
    builds: string[] = [];
  try {
    const result = await propose(
      original,
      journal,
      {
        async audit(f) {
          return versions(f).utility === "1.0.0" ? [high, residual] : [residual];
        },
        async resolve(base, changes) {
          const old = versions(base);
          if (changes === "security") return files(old.recharts, "1.1.0");
          if (changes === "update" || Array.isArray(changes)) return base;
          if (crash && changes.recharts === "3.9.2") process.exit(83);
          return files(changes.recharts, old.utility);
        },
        async validate(f) {
          const version = versions(f).recharts;
          builds.push(version);
          if (broken.includes(version)) throw new CandidateRefused("TypeScript · " + version);
        },
        async targets() {
          return { recharts: broken[0], utility: "1.1.0" };
        },
        async alternatives() {
          return [...broken, "3.9.2"];
        },
      },
      { attempts: 40, until: Date.now() + 60_000 }
    );
    return { result, builds };
  } finally {
    journal.close();
  }
}
if (process.env.VIGIE_TEST_PROPOSAL_CRASH) {
  void exercise(process.env.VIGIE_TEST_PROPOSAL_CRASH, "first", true);
} else {
  test("Un parent bloqué laisse passer un correctif indirect compatible et une montée indépendante", async () => {
    const journal = new ProposalJournal(":memory:", "partial");
    const withIndirect = (base: Files, v: string) => {
      const lock = JSON.parse(base.lock);
      lock.packages["node_modules/utility"].dependencies = { leaf: "^1.0.0" };
      lock.packages["node_modules/leaf"] = { version: v };
      return { ...base, lock: JSON.stringify(lock) };
    };
    const start = withIndirect(original, "1.0.0");
    const leaf: Alert = { id: "GHSA-leaf", name: "leaf", severity: "high", usage: "production" };
    try {
      const result = await propose(
        start,
        journal,
        {
          async audit(f) {
            return JSON.parse(f.lock).packages["node_modules/leaf"].version === "1.0.0" ? [leaf] : [];
          },
          async resolve(f, request) {
            if (request === "security" || request === "update") return f;
            if (Array.isArray(request)) return withIndirect(f, "1.0.1");
            const v = versions(f);
            return withIndirect(files(request.recharts || v.recharts, request.utility || v.utility), "1.0.1");
          },
          async validate(f) {
            if (versions(f).recharts === "3.11.3") throw new CandidateRefused("TypeScript");
          },
          async targets() {
            return { recharts: "3.11.3", utility: "2.0.0" };
          },
          async alternatives() {
            return [];
          },
        },
        { attempts: 15, until: Date.now() + 60_000 }
      );
      assert.deepEqual(result.fixed, [leaf]);
      assert.deepEqual(result.after, { recharts: "3.7.0", utility: "2.0.0" });
      assert.ok(result.lockChanges.some((c) => c.path === "node_modules/leaf" && c.after === "1.0.1"));
    } finally {
      journal.close();
    }
  });
  test("Un arrêt brutal conserve le correctif et les six diagnostics Recharts du scénario 3dquote", async () => {
    const directory = mkdtempSync(join(tmpdir(), "vigie-proposal-test-")),
      path = join(directory, "journal.sqlite");
    try {
      const dead = spawnSync(process.execPath, ["--import", "tsx", __filename], {
        encoding: "utf8",
        timeout: 30_000,
        env: { ...process.env, VIGIE_TEST_PROPOSAL_CRASH: path },
      });
      assert.equal(dead.status, 83, dead.stderr);
      const { result, builds } = await exercise(path, "first");
      assert.deepEqual(builds, ["3.9.2"]);
      assert.deepEqual(result.after, { recharts: "3.9.2", utility: "1.1.0" });
      assert.deepEqual(result.fixed, [high]);
      assert.deepEqual(result.remaining, [residual]);
      assert.equal(result.status, "amélioration partielle validée");
      assert.equal(result.tested.filter((event) => event.reused && event.result.startsWith("TypeScript")).length, 6);
      assert.ok(result.reusedBuilds);
      const fresh = await exercise(path, "new-developer-revision");
      assert.ok(broken.every((version) => fresh.builds.includes(version)));
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
  test("Une nouvelle alerte en production annule le gain, une critique corrigée prime sur une modérée", () => {
    const critical: Alert = { ...high, id: "critical", severity: "critical" };
    assert.equal(
      improves(original, [high, critical], files("3.9.2", "1.0.0"), [{ ...residual, usage: "production" }]),
      false
    );
    assert.equal(improves(original, [critical], original, [residual], [critical, residual]), true);
    assert.equal(improves(original, [high], original, [{ ...high, usage: "development" }]), true);
  });
  test("L’audit npm rattache chaque avis au paquet et à la version réellement exposée", () => {
    const report = {
      auditReportVersion: 2,
      metadata: { vulnerabilities: { total: 1 } },
      vulnerabilities: {
        example: {
          nodes: ["node_modules/example", "node_modules/app/node_modules/example"],
          via: [
            {
              source: 123,
              url: "https://github.com/advisories/GHSA-test",
              severity: "high",
              dependency: "example",
              range: "<2",
            },
          ],
        },
      },
    };
    const lock = JSON.stringify({
      packages: {
        "node_modules/example": { version: "2.0.0" },
        "node_modules/app/node_modules/example": { version: "1.0.0", dev: true },
      },
    });
    assert.deepEqual(npmAlerts(report, lock), [
      { id: "GHSA-test", name: "example", severity: "high", usage: "development", affectedVersions: ["1.0.0"] },
    ]);
    assert.throws(() => npmAlerts({ ...report, auditReportVersion: 1 }, lock));
  });
}
