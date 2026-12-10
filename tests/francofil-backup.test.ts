import assert from "node:assert/strict";
import test from "node:test";
import { convexTarget } from "../src/lib/convex-monitor";
import { validateConvexManifest } from "../scripts/francofil-convex-backup";

test("Le manifeste Convex lie un export récent au déploiement, à son objet et au destinataire", () => {
  const runId = "30fae3c2-5077-4e00-b2d0-02d4cc3481d6";
  const prefix = "francofil/" + convexTarget.deployment + "/v1/";
  const key = prefix + "completed/" + runId + ".json";
  const now = Date.parse("2026-12-10T12:50:00Z");
  const manifest = { version: 1, runId, deployment: convexTarget.deployment, snapshotAt: "2026-12-10T12:47:00Z",
    completedAt: "2026-12-10T12:48:00Z", objectKey: prefix + "archives/" + runId + ".zip.age", encryptedBytes: 500,
    encryptedSha256: "a".repeat(64), archiveBytes: 310, archiveSha256: "b".repeat(64), recipient: "recipient",
    tableCount: 2, documentCount: 4, fileCount: 0 };
  assert.equal(validateConvexManifest(manifest, key, "recipient", now).runId, runId);
  for (const change of [{ deployment: "other" }, { recipient: "other" }, { objectKey: "other/archive.zip.age" },
    { snapshotAt: "2026-12-10T09:00:00Z" }, { completedAt: "2026-12-10T15:00:00Z" }, { encryptedSha256: "" }]) {
    assert.throws(() => validateConvexManifest({ ...manifest, ...change }, key, "recipient", now));
  }
  assert.throws(() => validateConvexManifest(manifest, prefix + "completed/other.json", "recipient", now));
});
