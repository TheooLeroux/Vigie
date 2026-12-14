import { randomUUID } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { database } from "../storage";
import { fingerprint, hash, type Files, type ProposalJournal } from "./npm-proposal";
import {
  checkPublicSite,
  deployRailwayArchive,
  deployVercelArchive,
  DeploymentFailed,
  findSubmittedArchive,
  providerPreflight,
  requireRecoveryDeployment,
  waitForDeployment,
} from "./providers";
import type { UpdateTarget } from "./types";
import { collectNpmReleaseBuild, saveNpmReleaseSource } from "./npm-release-source";
import { railwayNpmBuildCommand } from "./railway-build-inventory";
import { DatabaseCheckError, projectDatabaseCheck } from "./database-check";
import type { UpdateCheck } from "./types";

type Publication = {
  target: UpdateTarget;
  source: string;
  names: string[];
  previousId: string;
  node: string;
  commit: string;
  previousArchive?: boolean;
  lockName: "package-lock.json" | "npm-shrinkwrap.json" | "pnpm-lock.yaml";
  pnpmVersion?: string;
  workspace?: import("./shared-lock").SharedLock;
  initial: Files;
  best: Files;
  journal: ProposalJournal;
};

const hosts = {
  preflight: providerPreflight,
  recovery: requireRecoveryDeployment,
  vercel: deployVercelArchive,
  railway: deployRailwayArchive,
  wait: waitForDeployment,
  health: checkPublicSite,
  find: findSubmittedArchive,
  remember: saveNpmReleaseSource,
  collectBuild: collectNpmReleaseBuild,
};
type PublicationProviders = Omit<typeof hosts, "collectBuild"> & Partial<Pick<typeof hosts, "collectBuild">>;

// source is the private directory extracted by update-archive.py. The app checkout is never writable here.
export async function publishNpmProposal(input: Publication, provider: PublicationProviders = hosts, checkDatabase = projectDatabaseCheck) {
  const { target, previousId, source, node, best, initial, lockName, journal } = input;
  if (target.provider !== "vercel" && target.provider !== "railway")
    throw new Error("Cette cible ne déploie pas de service npm.");
  if (!previousId || !["package-lock.json", "npm-shrinkwrap.json", "pnpm-lock.yaml"].includes(lockName))
    throw new Error("Source de déploiement incomplète.");
  const candidate = fingerprint(best);
  if (candidate === fingerprint(initial)) return { status: "aucun changement" };
  const proof = journal.read("build:" + candidate)?.files;
  if (!proof || fingerprint(proof) !== candidate)
    throw new Error("La combinaison doit avoir passé les contrôles du projet.");
  const workspace = input.workspace;
  const captureBuild = target.provider === "railway" && !workspace && lockName !== "pnpm-lock.yaml";
  const folder = workspace ? source : join(source, target.root);
  const prefix = !workspace && target.root ? target.root + "/" : "";
  const manifestPath = workspace ? workspace.member + "/package.json" : "package.json";
  const names = new Set(input.names);
  if (!names.has(prefix + lockName) || !names.has(prefix + manifestPath))
    throw new Error("Verrou absent des sources à publier.");
  const db = database();
  await db.initialize(
    "CREATE TABLE IF NOT EXISTS npm_publications(target_id TEXT NOT NULL,baseline TEXT NOT NULL,candidate TEXT NOT NULL,request_id TEXT NOT NULL,deployment_id TEXT,PRIMARY KEY(target_id,baseline))"
  );
  const receipt = () =>
    db
      .prepare("SELECT candidate,request_id,deployment_id FROM npm_publications WHERE target_id=? AND baseline=?")
      .get(target.id, previousId) as Promise<
      { candidate: string; request_id: string; deployment_id: string | null } | undefined
    >;
  const databaseChecks: UpdateCheck[] = [];
  async function databaseGate(phase: "before" | "after", id: string) {
    const check = await checkDatabase(target.projectId, phase, id);
    if (!check) return;
    databaseChecks.push(check);
    await (await import("../db")).log("live", "updates.database." + phase, check.message + " Déploiement " + id, target.projectId);
    if (check.status === "blocked") throw new DatabaseCheckError(check, id);
  }
  async function confirm(id: string, requestId: string) {
    const active = await provider.wait(
      target,
      { deploymentId: id, previousDeploymentId: previousId, runId: requestId },
      async () => {}
    );
    if (active !== id) throw new Error("Le déploiement actif diffère du déploiement envoyé.");
    await databaseGate("after", id);
    if (target.url) await provider.health(target.url);
    await provider.remember(target, id, input.commit, lockName, node, best, captureBuild ? requestId : undefined);
    const inventory = captureBuild ? await provider.collectBuild?.(target, id).catch(() => undefined) : undefined;
    if (workspace) await (await import("./shared-lock")).saveSharedLock(target.id, { ...workspace, deployment: id, lockHash: hash(best.lock) });
    return { status: "publiée", deploymentId: id, lockHash: hash(best.lock),
      ...(inventory && { npmBuild: { versions: inventory.manifest.packages.length, installedCount: inventory.manifest.installedCount, nodeVersion: inventory.manifest.nodeVersion } }),
      ...(databaseChecks.length ? { databaseChecks } : {}) };
  }
  const existing = await receipt();
  if (existing) {
    if (existing.candidate !== candidate)
      throw new Error("Une autre combinaison a déjà été envoyée pour cette production.");
    if (!existing.deployment_id) {
      const submitted = await provider.find(target, existing.request_id);
      if (!submitted || submitted === previousId)
        throw new Error("Envoi en cours ou résultat indéterminé chez l’hébergeur. Référence " + existing.request_id);
      await db
        .prepare(
          "UPDATE npm_publications SET deployment_id=? WHERE target_id=? AND baseline=? AND request_id=? AND deployment_id IS NULL"
        )
        .run(submitted, target.id, previousId, existing.request_id);
      existing.deployment_id = submitted;
    }
    try {
      return await confirm(existing.deployment_id, existing.request_id);
    } catch (error) {
      if (!(error instanceof DeploymentFailed)) throw error;
    }
  }

  const requestId = randomUUID();
  const check = `printf '%s\\n' '${hash(best.manifest)}  ${manifestPath}' '${hash(best.lock)}  ${lockName}' | sha256sum -c -`;
  const pnpm = lockName === "pnpm-lock.yaml";
  if (pnpm && (target.provider !== "railway" || !/^\d+\.\d+\.\d+$/.test(input.pnpmVersion ?? "")))
    throw new Error("Gestionnaire pnpm non confirmé pour la publication.");
  const installCommand = pnpm
    ? `npx --yes --package=pnpm@${input.pnpmVersion} -- pnpm install --prod=false --frozen-lockfile --strict-peer-dependencies`
    : "npm ci --strict-peer-deps --legacy-peer-deps=false --engine-strict --include=dev --include=optional --include=peer --no-audit --no-fund";
  const cd = workspace && target.provider === "vercel" ? "cd " + workspace.member.split("/").map(() => "..").join("/") + " && " : "";
  if (workspace && !/^\d+\.\d+\.\d+$/.test(node)) throw new Error("La version Node du workspace doit être exacte.");
  const verifyNode = workspace && target.provider === "vercel" ? `node -e 'if (process.versions.node !== "${node}") process.exit(1)' && ` : "";
  const install = verifyNode + cd + check + " && " + installCommand + " && " + check;
  await writeFile(join(folder, manifestPath), best.manifest);
  await writeFile(join(folder, lockName), best.lock);
  if (target.provider === "railway" && !workspace) {
    if (!target.environmentId || names.has(".railwayignore") || names.has(prefix + ".railwayignore"))
      throw new Error("Le périmètre de l’envoi Railway doit être confirmé.");
    if (names.has(prefix + "Dockerfile")) {
      if (pnpm) throw new Error("Le parcours pnpm requiert Railpack.");
      const path = join(folder, "Dockerfile");
      const original = await readFile(path, "utf8");
      const directCi = /^([ \t]*RUN[ \t]+)npm ci(?:[ \t]+--(?:no-audit|no-fund))*[ \t]*\r?$/gim;
      const installs = [...original.matchAll(directCi)].length;
      if (!installs) throw new Error("Le Dockerfile doit installer les versions du verrou avec npm ci.");
      const observe = captureBuild && installs === 1 ? " && " + await railwayNpmBuildCommand(requestId, lockName) : "";
      await writeFile(
        path,
        original.replace(directCi, (_line, run) => run + install + observe)
      );
    } else {
      if (target.builder !== "RAILPACK") throw new Error("Configuration de construction Railway inconnue.");
      const path = join(folder, "railpack.json");
      const config = names.has(prefix + "railpack.json") ? JSON.parse(await readFile(path, "utf8")) : {};
      config.steps ??= {};
      if (config.steps.install) throw new Error("Étape d’installation Railpack personnalisée à qualifier.");
      const checksumFile = ".vigie-npm.sha256";
      if (names.has(prefix + checksumFile)) throw new Error("Fichier de contrôle Railway déjà présent.");
      await writeFile(
        join(folder, checksumFile),
        hash(best.manifest) + "  package.json\n" + hash(best.lock) + "  " + lockName + "\n"
      );
      names.add(prefix + checksumFile);
      config.steps.install = {
        commands: [
          { path: "/app/node_modules/.bin" },
          { src: "package.json", dest: "package.json" },
          { src: lockName, dest: lockName },
          { src: checksumFile, dest: checksumFile },
          "sha256sum -c " + checksumFile,
          installCommand,
          "sha256sum -c " + checksumFile,
          ...(captureBuild ? [await railwayNpmBuildCommand(requestId, lockName)] : []),
        ],
      };
      await writeFile(path, JSON.stringify(config));
      names.add(prefix + "railpack.json");
    }
  }
  const currentId = workspace ? (await (await import("./shared-lock-preflight")).sharedLockHost(target, input.commit, input.previousArchive ? previousId : undefined)).deployment
    : await provider.preflight(target, node, undefined, undefined, input.previousArchive ? previousId : undefined);
  if (currentId !== previousId)
    throw new Error("La production a changé depuis la récolte.");
  await databaseGate("before", previousId);
  await provider.recovery(target,previousId);
  const claim = existing
    ? await db
        .prepare(
          "UPDATE npm_publications SET deployment_id=NULL,request_id=? WHERE target_id=? AND baseline=? AND deployment_id=? AND candidate=?"
        )
        .run(requestId, target.id, previousId, existing.deployment_id, candidate)
    : await db
        .prepare(
          "INSERT INTO npm_publications(target_id,baseline,candidate,request_id) VALUES(?,?,?,?) ON CONFLICT(target_id,baseline) DO NOTHING"
        )
        .run(target.id, previousId, candidate, requestId);
  if (!claim.changes) throw new Error("Une publication a déjà démarré pour cette production.");
  const id =
    target.provider === "vercel"
      ? await provider.vercel(target, source, [...names], node, requestId, install)
      : await provider.railway(target, source, requestId);
  if (!id || id === previousId) throw new Error("L’hébergeur n’a pas confirmé la création du déploiement " + requestId);
  await db
    .prepare("UPDATE npm_publications SET deployment_id=? WHERE target_id=? AND baseline=? AND request_id=?")
    .run(id, target.id, previousId, requestId);
  return confirm(id, requestId);
}
