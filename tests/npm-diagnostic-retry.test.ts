import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { affectedPackages, npmConflictPackages } from "../src/lib/updates/process";
import {
  CandidateRefused,
  ProposalJournal,
  propose,
  versions,
  type Files,
  type Request,
} from "../src/lib/updates/npm-proposal";

test("Les diagnostics npm et TypeScript désignent seulement des paquets du lot", () => {
  const npm = [
    "npm error code ERESOLVE",
    'npm error   dev @scope/plugin@"2.0.0" from the root project',
    'npm error     dev toolchain@"2.0.0" from the root project',
    'npm error   peer @scope/parser@"^2.0.0" from @scope/plugin@2.0.0',
    'npm error     dev unchanged@"3.0.0" from the root project',
  ].join("\r\n");
  const allowed = ["@scope/plugin", "@scope/parser", "toolchain", "unrelated"];
  assert.deepEqual(npmConflictPackages(npm, allowed), allowed.slice(0, 3));
  assert.deepEqual(npmConflictPackages(npm.replace("ERESOLVE", "ECONNRESET"), allowed), []);
  assert.deepEqual(
    affectedPackages(
      `src/page.tsx(3,5): error TS2614: Module '"react-grid-layout"' has no exported member 'WidthProvider'.`,
      ["react", "react-grid-layout"]
    ),
    ["react-grid-layout"]
  );
  assert.deepEqual(
    affectedPackages("error TS5107: Option 'moduleResolution=node10' is deprecated", ["typescript", "app"]),
    ["typescript"]
  );
});

function snapshot(dependencies: Record<string, string>): Files {
  return {
    manifest: JSON.stringify({ dependencies }),
    lock: JSON.stringify({
      lockfileVersion: 3,
      packages: {
        "": { dependencies },
        ...Object.fromEntries(
          Object.entries(dependencies).map(([name, version]) => ["node_modules/" + name, { version }])
        ),
      },
    }),
  };
}

test("Un pair accepté plus tard rouvre une version refusée pendant le même passage", async () => {
  const start = snapshot({ app: "1.0.0", plugin: "1.0.0", runtime: "1.0.0" });
  const targets = { app: "2.0.0", plugin: "2.0.0", runtime: "2.0.0" };
  const journal = new ProposalJournal(":memory:", "peers");
  try {
    const result = await propose(
      start,
      journal,
      {
        async audit() {
          return [];
        },
        async resolve(files, request) {
          if (typeof request === "string" || Array.isArray(request)) return files;
          if (request.app) throw new CandidateRefused("API supprimée", ["app"]);
          if (request.plugin && versions(files).runtime !== "2.0.0") {
            throw new CandidateRefused("Le verrou contient encore l’ancien runtime", ["plugin", "runtime"]);
          }
          return snapshot({ ...versions(files), ...request });
        },
        async targets() {
          return targets;
        },
        async validate() {},
        async alternatives() {
          return [];
        },
      },
      { attempts: 32, until: Date.now() + 60_000 }
    );
    assert.deepEqual(result.after, { ...targets, app: "1.0.0" });
    assert.equal(result.limited, false);
    assert.ok(result.tested.some((e) => e.step === "plugin@2.0.0" && e.result.includes("ancien runtime")));
    assert.ok(result.tested.some((e) => e.step === "plugin@2.0.0" && e.result === "Validée"));
  } finally {
    journal.close();
  }
});

for (const stage of ["resolve", "build"]) {
  test(`Un refus en ${stage} guide la reprise du lot et un suspect compatible reste admissible`, async () => {
    const start = snapshot({ alpha: "1.0.0", bravo: "1.0.0", charlie: "1.0.0", delta: "1.0.0" });
    const targets = Object.fromEntries(Object.keys(versions(start)).map((name) => [name, "2.0.0"]));
    const temporary = mkdtempSync(join(tmpdir(), "vigie-diagnostic-"));
    const path = join(temporary, "proof.sqlite");
    const requested: string[][] = [];
    const audited: Record<string, string>[] = [];
    function reject(changes: Record<string, string>) {
      if (changes.bravo === "2.0.0") throw new CandidateRefused("Diagnostic du lot", ["bravo", "charlie", "absent"]);
    }
    const actions = {
      async audit(files: Files) {
        audited.push(versions(files));
        return [];
      },
      async targets() {
        return targets;
      },
      async alternatives() {
        return [];
      },
      async resolve(base: Files, req: Request) {
        if (typeof req === "string" || Array.isArray(req)) return base;
        if (stage === "resolve") reject(req);
        requested.push(Object.keys(req).sort());
        return snapshot({ ...versions(base), ...req });
      },
      async validate(files: Files) {
        if (stage === "build") reject(versions(files));
      },
    };
    async function run(attempts: number) {
      const journal = new ProposalJournal(path, "same-project");
      try {
        return await propose(start, journal, actions, { attempts, until: Date.now() + 60_000 });
      } finally {
        journal.close();
      }
    }
    try {
      assert.equal((await run(2)).limited, true);
      requested.length = 0;
      audited.length = 0;
      const resumed = await run(16);
      assert.ok(
        resumed.tested.some((e) => e.result === "Diagnostic du lot" && e.reused && e.suspects?.includes("bravo"))
      );
      assert.deepEqual(requested[0], ["alpha", "delta"]);
      assert.ok(!audited.some((packages) => Object.keys(targets).every((name) => packages[name] === targets[name])));
      assert.deepEqual(resumed.after, { ...targets, bravo: "1.0.0" });
    } finally {
      rmSync(temporary, { recursive: true, force: true });
    }
  });
}
