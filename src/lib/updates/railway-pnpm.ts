import { chmod, copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { satisfies, valid } from "semver";
import type { AutomaticControl } from "../automatic-control-state";
import { deploymentEvidence } from "../connectors/railway-evidence";
import { normalizeImageDigest } from "../image-reference";
import { readDockerNode, type DockerNodeProof } from "./docker-node";
import { qualifiedDependencies } from "./qualified-dependencies";
import { activeNpmReleaseSource } from "./npm-release-source";
import { providerPreflight, readRailwayInstance } from "./providers";
import { repositoryAllowed } from "./github";
import { fingerprint, hash, ProposalJournal } from "./npm-proposal";
import { publishNpmProposal } from "./npm-publication";
import { scanNodeSources } from "./security";
import { railwayPnpmError } from "./dependency-build-error";
import { runCommand } from "./process";
import { pnpmVersion } from "../../../scripts/pnpm-dependency-build";
import type { UpdateCheck, UpdateTarget } from "./types";

export function observedPnpmNode(instances: DockerNodeProof["instances"]) {
  const versions = new Set(instances.flatMap(instance => [instance.node, ...instance.running]));
  if (!instances.length || instances.some(instance => !instance.running.length) || versions.size !== 1)
    throw new Error("Les instances Railway ne confirment pas une version Node commune.");
  return instances[0].node;
}

export async function railwayPnpmPreflight(target: UpdateTarget, control?: AutomaticControl) {
  if (target.provider !== "railway" || target.mode !== "git" || target.builder !== "RAILPACK" ||
      !target.configured || !target.repository || !target.environmentId || !target.root.split("/").every(p => !p || /^[\w.-]+$/.test(p) && p !== "." && p !== ".."))
    throw new Error("Service Railway Railpack non qualifié.");
  const release = target.npmDeploymentId ? await activeNpmReleaseSource(target.id) : undefined;
  const source = release?.lockName === "pnpm-lock.yaml" ? { ...release, manager: "pnpm" } : qualifiedDependencies(target, control);
  if (!source || source.manager !== "pnpm") throw new Error("Verrou pnpm autonome absent de la production.");
  const data = await readRailwayInstance(target);
  const instance = data.serviceInstance, active = instance.activeDeployments;
  const deployedBuilder = active?.[0]?.meta?.serviceManifest?.build?.builder;
  if (deployedBuilder && deployedBuilder !== "RAILPACK")
    throw new Error("Le déploiement actif a été construit avec un autre constructeur que Railpack. Une migration du constructeur doit d’abord être qualifiée.");
  const evidence = deploymentEvidence(active?.[0]?.meta);
  if (active?.length !== 1 || active[0].status !== "SUCCESS" || active[0].id !== source.deploymentId ||
      (!release && (evidence?.commit !== source.commit || evidence.branch !== target.branch)))
    throw new Error("La production Railway a changé depuis la récolte.");
  let pinned = release?.node || evidence?.packages.find(p => p.name === "node")?.version;
  const digest = normalizeImageDigest(evidence?.imageDigest);
  if (!pinned && digest && !evidence?.staticSite) {
    const proof = await readDockerNode(target, source.deploymentId, digest);
    pinned = observedPnpmNode(proof.instances);
  }
  if (await providerPreflight(target, pinned ?? "", undefined, undefined, release?.deploymentId) !== source.deploymentId)
    throw new Error("Le déploiement Railway actif a changé.");
  return { commit: source.commit, deploymentId: source.deploymentId, node: pinned, pnpm: evidence?.packages.find(p => p.name === "pnpm")?.version, release };
}

export async function readRailwayPnpmArchive(target: UpdateTarget, commit: string, work: string) {
  if (!repositoryAllowed(target.repository!)) throw new Error("Dépôt absent du périmètre de lecture des sources.");
  const { downloadGitArchive, extractArchive } = await import("./executor");
  const archive = join(work, "source.zip"), source = join(work, "source");
  await downloadGitArchive(target.repository!, commit, archive);
  const names = await extractArchive(archive, source, true);
  const dir = join(source, target.root);
  const prefix = target.root ? target.root + "/" : "";
  if (!names.includes(prefix + "package.json") || !names.includes(prefix + "pnpm-lock.yaml") ||
      names.some(n => [".railwayignore", ".npmrc", "pnpm-workspace.yaml"].some(f => n === f || n === prefix + f) || n === prefix + "Dockerfile"))
    throw new Error("La copie des sources ne correspond pas au service pnpm Railpack qualifié.");
  const files = { manifest: await readFile(join(dir, "package.json"), "utf8"), lock: await readFile(join(dir, "pnpm-lock.yaml"), "utf8") };
  return { files, source, dir, prefix, names };
}

export async function updateRailwayPnpm(target: UpdateTarget, control?: AutomaticControl): Promise<{ status: string; deploymentId?: string; databaseChecks?: UpdateCheck[] }> {
  const base = await railwayPnpmPreflight(target, control);
  const work = await mkdtemp(join(tmpdir(), "vigie-railway-pnpm-"));
  try {
    const { files, source, dir, prefix, names } = await readRailwayPnpmArchive(target, base.commit, work);
    const initial = base.release?.files ?? files;
    const manifest = JSON.parse(initial.manifest);
    const manager = pnpmVersion(manifest, initial.lock, base.pnpm);
    const nodeRange = manifest.engines?.node ?? "*";
    const versionFile = [".node-version", ".nvmrc"].find(f => names.includes(prefix + f));
    const declaredNode = versionFile && (await readFile(join(dir, versionFile), "utf8")).trim();
    const requested = base.node || declaredNode || nodeRange;
    let node = valid(requested);
    if (!node) {
      const { maxSatisfying } = await import("semver");
      const response = await fetch("https://nodejs.org/dist/index.json", { signal: AbortSignal.timeout(20_000) });
      if (!response.ok) throw new Error("Catalogue Node indisponible.");
      const index = await response.json() as {version: string; lts: string | false}[];
      node = maxSatisfying(index.filter(v => v.lts && satisfies(v.version, nodeRange)).map(v => v.version.slice(1)), requested);
    }
    if (!node || !satisfies(node, nodeRange) || (declaredNode && !satisfies(node, declaredNode)))
      throw new Error("Runtime Node incompatible avec les sources pnpm.");
    await writeFile(join(dir, "package.json"), initial.manifest);
    await writeFile(join(dir, "pnpm-lock.yaml"), initial.lock);
    const baseline = await scanNodeSources(source, [target.root], names);
    const worker = join(work, "worker.cjs"), out = join(work, "validated");
    await mkdir(out);
    await writeFile(worker, gunzipSync(Buffer.from(await readFile(join(process.cwd(), "generated/vercel-pnpm-worker.b64"), "utf8"), "base64")));
    const mounts: string[] = [];
    for (const file of ["package.json", "pnpm-lock.yaml"]) {
      const path = join(out, file);
      await writeFile(path, ""); await chmod(path, 0o666);
      mounts.push("--mount", "type=bind,source=" + path + ",target=/out/" + file);
    }
    const candidateManifest = { ...manifest, packageManager: "pnpm@" + manager, engines: { ...manifest.engines, node } };
    const candidate = join(work, "candidate.json");
    await writeFile(candidate, JSON.stringify(candidateManifest));
    const validate = (keepCompiler: boolean) => runCommand("docker", ["run", "--rm", "--init", "--read-only", "--cap-drop=ALL", "--security-opt=no-new-privileges",
      "--pids-limit=512", "--cpus=2", "--memory=4g", "--user", "node", "--tmpfs", "/tmp:rw,exec,size=3g",
      "--mount", "type=bind,readonly,source=" + dir + ",target=/source", "--mount", "type=bind,readonly,source=" + worker + ",target=/worker.cjs",
      "--mount", "type=bind,readonly,source=" + candidate + ",target=/candidate.json", ...mounts,
      "-e", "HOME=/tmp", "-e", "CI=true", "-e", "VIGIE_BUILD_PROVIDER=railway", "-e", "VIGIE_SOURCE_SHA=" + base.commit,
      ...(keepCompiler ? ["-e", "VIGIE_KEEP_TYPESCRIPT_BRANCH=1"] : []),
      "node:" + node + "-bookworm", "sh", "-ec",
      "mkdir /tmp/app && cp -R /source/. /tmp/app && cd /tmp/app && cp /candidate.json package.json && node /worker.cjs && node /worker.cjs build && cat package.json > /out/package.json && cat pnpm-lock.yaml > /out/pnpm-lock.yaml"],
      { timeout: 45 * 60_000, failureDiagnostic: railwayPnpmError });
    const output = await validate(false).catch(error => {
      if (!(error instanceof Error) || !/^Échec du contrôle pnpm run typecheck \(TS510[127]\)\.$/.test(error.message)) throw error;
      return validate(true);
    });
    const best = { manifest: await readFile(join(out, "package.json"), "utf8"), lock: await readFile(join(out, "pnpm-lock.yaml"), "utf8") };
    const lines = output.split(/\r?\n/);
    if (!lines.includes("VIGIE_NPM_OK") || !lines.includes("VIGIE_NPM_LOCK " + hash(best.lock)))
      throw new Error("Le verrou ne correspond pas au build validé.");
    if (!lines.some(line => { const m = /^Vigie npm · \S+ · (\S+) → (\S+)$/.exec(line); return m && m[1] !== m[2]; }) && initial.lock === best.lock)
      return { status: "aucun changement", deploymentId: undefined };
    await copyFile(join(out, "package.json"), join(dir, "package.json"));
    await copyFile(join(out, "pnpm-lock.yaml"), join(dir, "pnpm-lock.yaml"));
    const findings = await scanNodeSources(source, [target.root], names);
    if (findings.some(f => !baseline.some(b => f.id === b.id && f.package === b.package && f.severity === b.severity)))
      throw new Error("Le verrou candidat introduit un nouvel avis OSV.");
    const journal = new ProposalJournal(":memory:", target.id);
    try {
      journal.save("build:" + fingerprint(best), { files: best });
      return await publishNpmProposal({ target, source, names, previousId: base.deploymentId, previousArchive: !!base.release,
        commit: base.commit, node, initial, best, journal, lockName: "pnpm-lock.yaml", pnpmVersion: manager });
    } finally { journal.close(); }
  } finally { await rm(work, { recursive: true, force: true }); }
}
