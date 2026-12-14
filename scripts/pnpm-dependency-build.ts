import { spawnSync } from "node:child_process";
import { collectInstalledBuildLog } from "./collect-installed-build-log.mjs";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { satisfies, valid, validRange } from "semver";
import { compatibleVersions } from "../src/lib/updates/versions";
import { checkPackageVersions } from "../src/lib/updates/advisories";
import { withPlanningSession } from "../src/lib/updates/planning";
import { hostedTestEnvironment } from "./hosted-test-environment";
import { pinHostedManifest } from "../src/lib/updates/hosted-npm-plan";

const lock = "pnpm-lock.yaml";
const read = (file: string) => readFileSync(file, "utf8");
const digest = (content: string) => createHash("sha256").update(content).digest("hex");
type Versions = Record<string, string>;

export function pnpmVersion(manifest: Record<string, any>, raw: string, observed?: string) {
  const format = /^lockfileVersion:\s*['"]?([\d.]+)['"]?\s*$/m.exec(raw)?.[1];
  const declared = manifest.packageManager?.split("+")[0];
  const version = declared ? /^pnpm@(\d+\.\d+\.\d+)$/.exec(declared)?.[1] :
    observed ?? (format === "9.0" ? "9.15.9" : format === "6.0" ? "8.15.9" : undefined);
  if (!["6.0", "9.0"].includes(format ?? "") || !version || !valid(version) || manifest.workspaces) throw new Error("Gestionnaire pnpm ou verrou autonome à confirmer.");
  return version;
}

export function lockedPeerFailure(output: string, locked: Versions) {
  for (const match of output.matchAll(/unmet peer ((?:@[\w.-]+\/)?[\w.-]+)@"?([0-9xXvV.*^~<>=| +\-]{1,150})"?: found (\d+\.\d+\.\d+)\b/g)) {
    const [, name, range, version] = match;
    if (locked[name] === version && validRange(range) && !satisfies(version, range))
      return "Mise à jour bloquée. Le verrou du projet fixe " + name + " " + version + ", incompatible avec la contrainte " + range + ".";
  }
}
function pnpm(version: string, args: string[], json = false, audit = false, locked?: Versions) {
  const step = args[0] === "run" ? args.slice(0, 2).join(" ") : args[0];
  if (process.env.VIGIE_BUILD_PROVIDER === "railway") console.log("VIGIE_PNPM_STEP " + step);
  const env = args[0] === "run" && ["test", "test:e2e", "test:integration"].includes(args[1]) && process.env.VIGIE_BUILD_PROVIDER !== "railway"
    ? hostedTestEnvironment(process.env) : process.env;
  const result = spawnSync("npx", ["--yes", "--package=pnpm@" + version, "--", "pnpm", ...args], {
    stdio: locked ? ["ignore", "pipe", "pipe"] : json ? ["ignore", "pipe", "inherit"] : "inherit", encoding: "utf8", timeout: 420_000, maxBuffer: 25_000_000,
    env: { ...env, ...(args[0] === "run" && args[1] === "test" && { NODE_ENV: "test" }), CI: "true", npm_config_engine_strict: "true", npm_config_manage_package_manager_versions: "false" },
  });
  if (locked && !result.error && !result.signal && result.status === 1) {
    const output = (result.stdout + "\n" + result.stderr).replace(/\u001b\[[0-9;]*m/g, "");
    const reason = output.includes("ERR_PNPM_PEER_DEP_ISSUES") && lockedPeerFailure(output, locked);
    if (reason) throw new Error(reason);
  }
  if (result.error || result.signal || result.status !== 0 && !(audit && result.status === 1))
    throw new Error("Échec du contrôle pnpm " + step);
  return json ? JSON.parse(result.stdout) : undefined;
}

function inventory(version: string, manifest: Record<string, any>): Versions {
  const [tree] = pnpm(version, ["list", "--json", "--depth", "0"], true);
  const versions: Versions = Object.create(null);
  for (const section of ["dependencies", "devDependencies", "optionalDependencies"])
    for (const name of Object.keys(manifest[section] || {})) {
      const current = tree[section]?.[name]?.version;
      if (!valid(current)) throw new Error("Version pnpm non confirmée pour " + name);
      versions[name] = current;
    }
  return versions;
}
function auditIds(version: string) {
  const ids = new Set<string>();
  for (const scope of ["all", "production"]) {
    const report = pnpm(version, ["audit", "--json", ...(scope === "production" ? ["--prod"] : [])], true, true);
    if (report.error || !report.advisories || typeof report.advisories !== "object" || !report.metadata?.vulnerabilities)
      throw new Error("Rapport d’audit pnpm incomplet.");
    for (const [id, advisory] of Object.entries(report.advisories) as [string, any][])
      ids.add([scope, id, advisory.module_name, advisory.severity].join("/"));
  }
  return ids;
}

type PreparedBuild = { sha: string; version: string; manifestHash: string; lockHash: string; originalLockHash: string; starting: Versions; versions: Versions };

async function finishBuild(prepared: PreparedBuild, sha: string, version: string) {
  const { manifestHash, lockHash, starting, versions } = prepared;
  const checkWorkspace = preserveWorkspaceSettings("pnpm-workspace.yaml");
  function verify() {
    checkWorkspace();
    if (prepared.sha !== sha || prepared.version !== version || digest(read("package.json")) !== manifestHash || digest(read(lock)) !== lockHash)
      throw new Error("Sources pnpm modifiées pendant les contrôles.");
  }
  verify();
  const manifest = JSON.parse(read("package.json"));
  const actual = inventory(version, manifest);
  for (const [name, expected] of Object.entries(versions)) if (actual[name] !== expected) throw new Error("Version installée différente pour " + name);
  if (!manifest.scripts?.build) throw new Error("Script de build absent.");
  for (const script of ["typecheck", "test", "build", "test:integration", "test:e2e"])
    if (manifest.scripts[script]) pnpm(version, ["run", script]);
  verify();
  for (const [name, next] of Object.entries(versions)) console.log(`Vigie npm · ${name} · ${starting[name]} → ${next}`);
  console.log("VIGIE_BASE_LOCK " + prepared.originalLockHash);
  console.log("VIGIE_NPM_LOCK " + lockHash);
  console.log("VIGIE_NPM_OK");
  if (process.env.VIGIE_BUILD_PROVIDER !== "railway")
    await collectInstalledBuildLog().catch(() => console.warn("Vigie · relevé des paquets du build incomplet."));
}

// pnpm may add release-age exceptions while solving a candidate. Discard that
// candidate and restore the original settings before testing another version.
export function preserveWorkspaceSettings(file: string) {
  const snapshot = () => existsSync(file) ? read(file) : undefined;
  const original = snapshot();
  return () => {
    if (snapshot() === original) return;
    if (original === undefined) rmSync(file);
    else writeFileSync(file, original);
    throw new Error("La résolution pnpm modifie les règles du projet.");
  };
}

async function main() {
  const sha = process.env.VIGIE_SOURCE_SHA;
  if (!sha || !/^[a-f0-9]{40}$/.test(sha) || (process.env.VIGIE_BUILD_PROVIDER !== "railway" && (process.env.VERCEL_ENV !== "production" || sha !== process.env.VERCEL_GIT_COMMIT_SHA)))
    throw new Error("Identité du build pnpm non confirmée.");
  if ((existsSync("pnpm-workspace.yaml") ? digest(read("pnpm-workspace.yaml")) : undefined) !== process.env.VIGIE_PNPM_WORKSPACE_HASH || ["package-lock.json", "npm-shrinkwrap.json", "yarn.lock", "bun.lock", "bun.lockb"].some(existsSync))
    throw new Error("Verrou pnpm autonome requis.");
  const original = read("package.json"), raw = read(lock), manifest = JSON.parse(original);
  if (!manifest.packageManager && existsSync("pnpm-workspace.yaml") && !process.env.VIGIE_PRODUCTION_PNPM)
    throw new Error("Version de pnpm utilisée en production non confirmée pour cette configuration.");
  const version = pnpmVersion(manifest, raw, process.env.VIGIE_PRODUCTION_PNPM);
  const checkWorkspace = preserveWorkspaceSettings("pnpm-workspace.yaml");
  const frozen = () => {
    try { pnpm(version, ["install", "--prod=false", "--frozen-lockfile", "--strict-peer-dependencies"]); }
    finally { checkWorkspace(); }
  };
  const hosted = process.env.VIGIE_BUILD_PROVIDER !== "railway";
  const buildPhase = process.argv[2] === "build";
  const receipt = "/tmp/vigie-pnpm-prepared.json";
  if (hosted && buildPhase) return finishBuild(JSON.parse(read(receipt)), sha, version);
  if (!buildPhase) {
    frozen();
    if (!hosted) return;
  }
  const starting = inventory(version, manifest);
  let baselineAlerts = auditIds(version);
  const baseline = process.env.VIGIE_NPM_BASELINE ? JSON.parse(process.env.VIGIE_NPM_BASELINE) : undefined;
  if (baseline && baseline.commit !== sha) throw new Error("Reçu pnpm d’une autre révision.");
  const floor = baseline?.versions ?? starting;
  const limits: Record<string, string> = {};
  if (process.env.VIGIE_BUILD_PROVIDER === "railway" && process.env.VIGIE_KEEP_TYPESCRIPT_BRANCH === "1") {
    if (!valid(floor.typescript)) throw new Error("Version TypeScript initiale non confirmée.");
    limits.typescript = "^" + floor.typescript;
  }
  const plan = await compatibleVersions(manifest, process.versions.node, fetch, {}, limits, {
    migrateNode: false, lockedVersions: floor, screen: items => checkPackageVersions(items),
    retainLockedDeprecated: new Set(Object.keys(floor)), recoverPrereleaseTag: true,
    platform: { os: process.platform, cpu: process.arch, libc: "glibc" },
  });
  function resolve(selection: Versions, verifyFloor = false) {
    const candidate = JSON.parse(original);
    pinHostedManifest(candidate, { versions: selection, overrides: {}, allowances: [], commit: sha!, productionId: "" });
    writeFileSync("package.json", JSON.stringify(candidate, null, 2) + "\n");
    writeFileSync(lock, raw);
    try { pnpm(version, ["install", "--prod=false", "--lockfile-only", "--ignore-scripts", "--strict-peer-dependencies"], false, false, verifyFloor ? selection : undefined); }
    finally { checkWorkspace(); }
    return read(lock);
  }
  const sourceIsBaseline = !baseline || baseline.lockDigest === digest(raw);
  if (!sourceIsBaseline) {
    const reproduced = resolve(baseline.versions);
    if (!baseline.lockDigest || digest(reproduced) !== baseline.lockDigest)
      throw new Error("Le verrou de la production pnpm ne peut plus être reproduit.");
    baselineAlerts = auditIds(version);
  }
  let versions = plan.versions;
  let candidateLock: string;
  try { candidateLock = resolve(versions); }
  catch {
    versions = { ...floor };
    candidateLock = resolve(versions, sourceIsBaseline);
    for (const [name, next] of Object.entries(plan.versions)) {
      if (next === versions[name]) continue;
      const attempt = { ...versions, [name]: next };
      try { candidateLock = resolve(attempt); versions = attempt; }
      catch { console.warn("Combinaison pnpm refusée pour", name, next); }
    }
    candidateLock = resolve(versions);
  }
  if (sourceIsBaseline && Object.entries(versions).every(([name, value]) => starting[name] === value)) {
    const candidateAlerts = auditIds(version);
    if (candidateAlerts.size >= baselineAlerts.size || [...candidateAlerts].some(id => !baselineAlerts.has(id))) {
      writeFileSync("package.json", original);
      writeFileSync(lock, raw);
      candidateLock = raw;
    }
  }
  const manifestHash = digest(read("package.json"));
  const lockHash = digest(candidateLock);
  frozen();
  if ([...auditIds(version)].some(id => !baselineAlerts.has(id))) throw new Error("Nouvelle alerte sur le verrou pnpm candidat.");
  const prepared = { sha, version, manifestHash, lockHash, originalLockHash: digest(raw), starting, versions };
  if (hosted) writeFileSync(receipt, JSON.stringify(prepared), { mode: 0o600 });
  else await finishBuild(prepared, sha, version);
}
if (require.main === module) withPlanningSession(main).catch(error => { console.error(error.message); process.exitCode = 1; });
