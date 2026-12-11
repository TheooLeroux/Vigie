import { ApiError } from "../api-error";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { satisfies, valid } from "semver";
import { deploymentEvidence } from "../connectors/railway-evidence";
import type { UpdateTarget } from "./types";
import { providerPreflight, readRailwayInstance, verifyRailwayBuilder, vercelUpdateRequest } from "./providers";
import { readInstalledBuildLog } from "./vercel-installed-build-log";
import { repositoryAllowed } from "./github";
import { activeNpmReleaseSource } from "./npm-release-source";
import { inspectSharedLock, lockNameFor, workspacePath, type SharedLock } from "./shared-lock";

export function workspaceBuildNode(events: unknown, projectId: string, deploymentId: string, commit: string, line: string, archiveInstallCommand?: string) {
  let node: string | undefined;
  try {
    node = readInstalledBuildLog(events, { projectId, deploymentId, commit }, "production").manifest.nodeVersion;
  } catch {
    // Archives created by Vigie record the exact build runtime in the install command.
    const expected = /^node -e 'if \(process\.versions\.node !== "(\d+\.\d+\.\d+)"\) process\.exit\(1\)' && /.exec(archiveInstallCommand || "");
    if (expected) node = expected[1];
  }
  if (!node || !valid(node) || !satisfies(node, line))
    throw new ApiError("Hébergement · Version exacte de Node absente du build Vercel actif. Vérifiez son inventaire avant les tests du workspace.",409);
  return node;
}

export async function sharedLockHost(target: UpdateTarget, commit: string, previousArchive?: string) {
  if (!target.configured || !target.repository || !repositoryAllowed(target.repository) || !/^[a-f0-9]{40}$/.test(commit))
    throw new Error("Source du workspace non autorisée ou révision indéterminée.");
  if (target.provider === "railway") {
    const { serviceInstance: instance } = await readRailwayInstance(target);
    const [active] = instance.activeDeployments || [];
    const recipe = active?.meta?.serviceManifest;
    const evidence = deploymentEvidence(active?.meta);
    const name = /^pnpm install --frozen-lockfile && pnpm --filter ([\w@./-]+) build$/.exec(recipe?.build?.buildCommand || "")?.[1];
    if (!name || recipe.deploy?.startCommand !== "pnpm --filter " + name + " start" || recipe.deploy?.preDeployCommand?.length ||
        target.root || instance.builder !== "RAILPACK" || instance.activeDeployments.length !== 1 || active.status !== "SUCCESS" ||
        (previousArchive ? active.id !== previousArchive : evidence?.commit !== commit))
      throw new Error("Le service Railway et ses commandes ne confirment pas le membre pnpm déployé.");
    verifyRailwayBuilder(instance.builder,active.meta?.serviceManifest?.build?.builder,false);
    const node = evidence?.packages.find(p => p.name === "node")?.version;
    if (await providerPreflight(target, node ?? "", undefined, undefined, previousArchive) !== active.id) throw new Error("Production Railway modifiée.");
    if (!valid(node)) throw new ApiError("Hébergement · Version exacte de Node absente du déploiement Railway. Actualisez le relevé du workspace avant les tests.",409);
    return { manager: "pnpm" as const, selector: name, node: valid(node)!, deployment: String(active.id) };
  }
  if (target.provider !== "vercel" || !workspacePath(target.root)) throw new Error("Racine Vercel du membre npm non reconnue.");
  const project = await vercelUpdateRequest(target, "/v9/projects/" + target.remoteId);
  const production = project.targets?.production?.id;
  if (!production || !/^dpl_[\w-]+$/.test(production)) throw new Error("Production Vercel absente.");
  const base = await vercelUpdateRequest(target, "/v13/deployments/" + production);
  const prefix = target.root.split("/").map(() => "..").join("/");
  const install = "npm ci --prefix " + prefix;
  if (project.id !== target.remoteId || base.id !== production || base.projectId !== project.id || base.readyState !== "READY" || base.target !== "production" ||
      project.link?.type !== "github" || (project.link.org + "/" + project.link.repo).toLowerCase() !== target.repository.toLowerCase() ||
      (previousArchive ? previousArchive !== production || !base.meta?.vigieUpdate : String(base.gitSource?.repoId) !== String(project.link.repoId) || base.gitSource?.sha !== commit || base.meta?.githubCommitSha !== commit) ||
      project.rootDirectory !== target.root || project.framework !== "fastify" || project.sourceFilesOutsideRootDirectory !== true ||
      project.installCommand !== install || (!previousArchive && base.projectSettings?.installCommand !== install) ||
      project.buildCommand || base.projectSettings?.buildCommand || project.outputDirectory || project.commandForIgnoringBuildStep ||
      project.latestDeployments?.some((d: any) => d.target === "production" && ["INITIALIZING","BUILDING","QUEUED"].includes(d.readyState)))
    throw new Error("La source, la racine ou la commande npm de la production Vercel a changé.");
  const events = await vercelUpdateRequest(target, "/v3/deployments/" + production + "/events?limit=1000&direction=backward");
  const archiveCommand = previousArchive && base.meta?.vigieUpdate ? base.projectSettings?.installCommand : undefined;
  const node = workspaceBuildNode(events, target.remoteId, production, commit, project.nodeVersion || "", archiveCommand);
  return { manager: "npm" as const, selector: target.root, node, deployment: String(production) };
}

export async function readSharedSource(target: UpdateTarget, commit: string, work: string) {
  const release = await activeNpmReleaseSource(target.id);
  if (release && (release.commit !== commit || release.repository !== target.repository || release.root !== target.root)) throw new Error("Reçu de production d’une autre source.");
  const host = await sharedLockHost(target, commit, release?.deploymentId);
  const { downloadGitArchive, extractArchive } = await import("./executor");
  const source = join(work, "source"), zip = join(work,"source.zip");
  await downloadGitArchive(target.repository!, commit, zip);
  const names = await extractArchive(zip, source, true);
  if (host.manager === "pnpm" && names.some(n => [".railwayignore","railpack.json","Dockerfile"].includes(n)))
    throw new Error("Le périmètre de construction du workspace Railway a changé.");
  const original = await inspectSharedLock(source, names, host.manager, host.selector, host.manager === "pnpm");
  const lockName = lockNameFor(host.manager);
  const manifestPath = join(source,original.member,"package.json");
  const root = JSON.parse(await readFile(join(source,"package.json"),"utf8"));
  if (root.engines?.node && !satisfies(host.node, root.engines.node)) throw new Error("Le runtime et les contraintes Node du workspace divergent.");
  const initial = release?.files ?? { manifest: await readFile(manifestPath,"utf8"), lock: await readFile(join(source,lockName),"utf8") };
  if (release) {
    if (release.lockName !== lockName || JSON.parse(initial.manifest).name !== original.name) throw new Error("Le reçu ne couvre pas ce membre du workspace.");
    const { writeFile } = await import("node:fs/promises");
    await writeFile(manifestPath, initial.manifest);
    await writeFile(join(source,lockName), initial.lock);
  }
  const profile: SharedLock = { ...(release ? await inspectSharedLock(source,names,host.manager,host.selector,host.manager === "pnpm") : original),
    deployment: host.deployment, commit, repository: target.repository!, serviceRoot: target.root, node: host.node };
  return { profile, source, names, initial, release };
}
