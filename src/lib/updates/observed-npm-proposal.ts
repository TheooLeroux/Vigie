import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { valid } from "semver";
import { hash } from "./npm-hash";
import { packageAdvisories, packageIdentity, type PackageIdentity } from "./advisories";
import { nodeCatalogState, unchangedNodeCatalogs, type NodeCatalogEntry } from "./node-catalog-state";
import { compatibleVersions, CompatibilitySelectionError } from "./versions";
import { withPlanningSession } from "./planning";
import type { PreviewRun } from "./preview-targets";
import { refusedVersion, type FailureEvidence } from "./npm-version-refusal";

export function receiptVersions(receipt: PreviewRun | undefined, deployments: unknown[][], commit: string) {
  if (
    !receipt ||
    receipt.environment !== "production" ||
    receipt.state !== "ready" ||
    receipt.commit !== commit ||
    !receipt.changes?.length ||
    receipt.changes.length > 250 ||
    deployments.length !== 1
  )
    return;
  const [id, sha, request, digest] = deployments[0];
  if (
    id !== receipt.deploymentId ||
    sha !== commit ||
    request !== receipt.requestId ||
    typeof digest !== "string" ||
    !/^[a-f0-9]{64}$/.test(digest) ||
    digest !== receipt.lockDigest
  )
    return;
  const versions: Record<string, string> = Object.create(null);
  for (const { name, to } of receipt.changes) {
    if (
      !/^(@[a-z0-9._-]+\/)?[a-z0-9._-]+$/i.test(name) ||
      Object.hasOwn(Object.prototype, name) ||
      Object.hasOwn(versions, name) ||
      !valid(to)
    )
      throw new Error("Liste des versions directes invalide dans le reçu.");
    versions[name] = to;
  }
  return Object.fromEntries(Object.entries(versions).sort(([a], [b]) => a.localeCompare(b)));
}

type Checked = Awaited<ReturnType<typeof packageAdvisories>>;
type Proof = {
  versions: Record<string, string>;
  warnings: string[];
  catalogs: NodeCatalogEntry[];
  checked: Checked;
};

export async function proposeObservedNpm(
  before: Record<string, string>,
  runtime: string,
  context: string,
  journal: string,
  transport: typeof fetch = fetch,
  failureEvidence: FailureEvidence[] = [],
  verifiedNodeTypesVersion?: string,
  limits: Record<string, string> = {}
) {
  const started = performance.now();
  const metrics = { npmRequests: 0, osvRequests: 0, solverCalls: 0, reusedDecisions: 0 };
  const counted: typeof fetch = (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.hostname === "registry.npmjs.org") metrics.npmRequests++;
    if (url.hostname === "api.osv.dev") metrics.osvRequests++;
    return transport(input, init);
  };
  mkdirSync(dirname(journal), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(journal);
  try {
    db.exec(
      "PRAGMA busy_timeout=10000; CREATE TABLE IF NOT EXISTS observed_npm_plans (context TEXT PRIMARY KEY, created INTEGER NOT NULL, proof TEXT NOT NULL)"
    );
    const cutoff = Date.now() - 24 * 60 * 60 * 1000;
    db.prepare("DELETE FROM observed_npm_plans WHERE created<=?").run(cutoff);
    const verifiedNodeTypesTarball = !!verifiedNodeTypesVersion && before["@types/node"] === verifiedNodeTypesVersion;
    const key = hash(JSON.stringify(["maintained-first-v1", context, runtime, before, failureEvidence, verifiedNodeTypesTarball, limits]));
    return await withPlanningSession(async () => {
      const seen = new Map<string, Checked[number]>();
      async function screen(items: PackageIdentity[]) {
        const missing = items.filter((item) => !seen.has(packageIdentity(item)));
        for (const row of await packageAdvisories(missing, counted))
          seen.set(packageIdentity(row), { ...row, ids: [...row.ids].sort() });
        return new Set(items.map(packageIdentity).filter((id) => !seen.get(id)!.ids.length));
      }
      function output(versions: Record<string, string>, warnings: string[]) {
        const currentAlerts = Object.entries(before).flatMap(([name, version]) =>
          seen.get(packageIdentity({ name, version }))!.ids.map((id) => ({ name, version, id }))
        );
        const proposedAlerts = Object.entries(versions).flatMap(([name, version]) =>
          seen.get(packageIdentity({ name, version }))!.ids.map((id) => ({ name, version, id }))
        );
        return {
          status: "proposition sur dépendances directes",
          before,
          proposed: versions,
          currentAlerts,
          proposedAlerts,
          failureEvidence,
          warnings,
          changed: Object.keys(before).filter((name) => before[name] !== versions[name]).length,
          metrics: { ...metrics, osvPairsChecked: seen.size, elapsedMs: Math.round(performance.now() - started) },
        };
      }
      const cached = db.prepare("SELECT proof FROM observed_npm_plans WHERE context=?").get(key);
      if (cached) {
        const prior: Proof = JSON.parse(String(cached.proof));
        if (await unchangedNodeCatalogs(prior.catalogs, counted)) {
          await screen(prior.checked);
          if (
            prior.checked.every(
              (item) => JSON.stringify(seen.get(packageIdentity(item))!.ids) === JSON.stringify(item.ids)
            )
          ) {
            metrics.reusedDecisions = Object.keys(prior.versions).length;
            return output(prior.versions, prior.warnings);
          }
        }
      }
      await screen(Object.entries(before).map(([name, version]) => ({ name, version })));
      const catalogs = nodeCatalogState(counted);
      const installed = new Set(Object.entries(before).map(([name, version]) => packageIdentity({ name, version })));
      function solve(allowResidual: boolean) {
        metrics.solverCalls++;
        return compatibleVersions(
          { dependencies: before },
          runtime,
          catalogs.transport,
          {},
          limits,
          {
            migrateNode: false,
            verifiedNodeTypesTarball,
            lockedVersions: before,
            recoverPrereleaseTag: true,
            retainLockedDeprecated: new Set(Object.keys(before)),
            platform: { os: "linux", cpu: "x64", libc: "glibc" },
            screen: async (items) => {
              const safe = await screen(items);
              if (allowResidual)
                for (const item of items) {
                  // Retaining types outside the runtime line requires a clean advisory check.
                  if (item.name === "@types/node" && item.version.split(".")[0] !== runtime.split(".")[0]) continue;
                  if (installed.has(packageIdentity(item))) safe.add(packageIdentity(item));
                }
              for (const item of items)
                if (refusedVersion(failureEvidence, item.name, item.version)) safe.delete(packageIdentity(item));
              return safe;
            },
          }
        );
      }
      let plan;
      try {
        plan = await solve(false);
      } catch (error) {
        if (!(error instanceof CompatibilitySelectionError)) throw error;
        plan = await solve(true);
      }
      const entries = await catalogs.snapshot();
      if (entries?.length) {
        const proof: Proof = {
          versions: plan.versions,
          warnings: plan.warnings,
          catalogs: entries,
          checked: [...seen.values()],
        };
        db.prepare("INSERT OR REPLACE INTO observed_npm_plans VALUES (?,?,?)").run(
          key,
          Date.now(),
          JSON.stringify(proof)
        );
      }
      return output(plan.versions, plan.warnings);
    });
  } finally {
    db.close();
  }
}
