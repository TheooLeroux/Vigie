import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  FailureMemory,
  failureScope,
  isolatedUpgrade,
  memoryLifetime,
  readBuildFailures,
  refusedVersion,
} from "../src/lib/updates/npm-failure-memory";

const now = Date.now(),
  digest = "a".repeat(64),
  commit = "b".repeat(40),
  deployment = ["active", commit, "request", digest];
const direct = { library: "1.0.0", lint: "4.0.0" };
const raw = {
  target: "service",
  commit,
  deploymentId: "active",
  lockDigest: digest,
  selected: [
    "Vigie conflit confirmé plugin 2.0.0 lint ^4",
    "src/chart.tsx(3,5): error TS2769: No overload matches this call.",
    "Vigie TypeScript du verrou initial confirmé",
    "Vigie essai isolé refusé library 2.0.0",
    "VIGIE_NPM_LOCK " + digest,
    "VIGIE_NPM_OK",
  ].map((line) => ({ time: now, line })),
};
test("La mémoire d’un build est persistante, attribuée, bornée et rouverte dès un changement de contexte", () => {
  const dir = mkdtempSync(join(tmpdir(), "vigie-memory-")),
    db = join(dir, "journal.sqlite");
  const scope = (sha = commit, lock = digest, node = "24.21.0", target = "service") =>
    failureScope(target, sha, "", [["active", sha, "request", lock]], node, "linux-x64-glibc");
  try {
    const entries = readBuildFailures(raw, "service", commit, deployment, direct);
    const cold = new FailureMemory(db, scope());
    cold.save(entries, now);
    cold.close();
    const warm = new FailureMemory(db, scope());
    try {
      assert.match(refusedVersion(warm.active(now), "library", "2.0.0")!.reason, /chart.tsx.*TS2769/);
      assert.equal(refusedVersion(warm.active(now), "library", "2.0.1"), undefined);
      assert.match(refusedVersion(warm.active(now), "lint", "5.0.0")!.reason, /plugin@2.0.0/);
      warm.save(entries, now + memoryLifetime - 1);
      assert.equal(warm.active(now + memoryLifetime).length, 0);
    } finally {
      warm.close();
    }
    for (const changed of [
      scope("new-commit"),
      scope(commit, "new-lock"),
      scope(commit, digest, "25.0.0"),
      scope(commit, digest, "24.21.0", "other"),
    ]) {
      const fresh = new FailureMemory(db, changed);
      try {
        assert.deepEqual(fresh.active(now), []);
      } finally {
        fresh.close();
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
test("Un log d’un autre déploiement, un verrou ambigu ou une erreur non isolée ne crée pas de refus de version", () => {
  assert.throws(() => readBuildFailures({ ...raw, deploymentId: "other" }, "service", commit, deployment, direct));
  assert.throws(() =>
    readBuildFailures(
      { ...raw, selected: [...raw.selected, { time: now, line: "VIGIE_NPM_LOCK " + "c".repeat(64) }] },
      "service",
      commit,
      deployment,
      direct
    )
  );
  assert.equal(
    readBuildFailures(
      { ...raw, selected: raw.selected.filter((e) => !e.line.includes("initial confirmé")) },
      "service",
      commit,
      deployment,
      direct
    ).filter((e) => e.kind === "version").length,
    0
  );
});
test("Attribution locale TypeScript limitée à une seule modification isolée", () => {
  const files = (lib: string, indirect: string, build = "tsc") => ({
    manifest: JSON.stringify({ scripts: { build }, dependencies: { lib } }),
    lock: JSON.stringify({
      packages: {
        "": { dependencies: { lib } },
        "node_modules/lib": { version: lib },
        "node_modules/nested": { version: indirect },
      },
    }),
  });
  const base = files("1.0.0", "1.0.0");
  assert.deepEqual(isolatedUpgrade(base, files("2.0.0", "1.0.0")), { name: "lib", version: "2.0.0" });
  assert.equal(isolatedUpgrade(base, files("2.0.0", "1.0.1")), undefined);
  assert.equal(isolatedUpgrade(base, files("2.0.0", "1.0.0", "other")), undefined);
});
