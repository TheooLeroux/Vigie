import { existsSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { parseArgs } from "node:util";
import { z } from "zod";
import { satisfies } from "semver";
import { providerPreflight, readRailwayInstance, verifyRailwayBuilder } from "../src/lib/updates/providers";
import { deploymentEvidence } from "../src/lib/connectors/railway-evidence";
import { database } from "../src/lib/storage";
import { proposeObservedNpm, receiptVersions } from "../src/lib/updates/observed-npm-proposal";
import type { PreviewRun } from "../src/lib/updates/preview-targets";
import { FailureMemory, failureScope, readBuildFailures } from "../src/lib/updates/npm-failure-memory";
import { withPlanningSession } from "../src/lib/updates/planning";
import { nodePolicyHash } from "../src/lib/updates/node-current";
import { hash, ProposalJournal, propose } from "../src/lib/updates/npm-proposal";
import { command, inspectFiles, npmActions } from "./npm-proposal-runner";
import { publishNpmProposal } from "../src/lib/updates/npm-publication";
import { DatabaseCheckError } from "../src/lib/updates/database-check";
import { DeploymentFailed } from "../src/lib/updates/providers";
import { activeNpmReleaseSource } from "../src/lib/updates/npm-release-source";
import { randomUUID } from "node:crypto";
import { awaitProductionUpdate, startProductionUpdate } from "../src/lib/updates/preview-service";
import { observedProjectDetail } from "../src/lib/project-observations";
import { controlSource } from "../src/lib/automatic-control-state";
import { prepareUpdateTargets } from "../src/lib/updates/targets";
import { productionTargetHeld } from "../src/lib/production-observation";
import { downloadGitArchive } from "../src/lib/updates/executor";
import { repositoryAllowed } from "../src/lib/updates/github";
import { nodeTestEnvironment } from "../src/lib/updates/node-test-profile";
import type { AutomaticControl } from "../src/lib/automatic-control-state";

const repoName = z.string().regex(/^[\w.-]+\/[\w.-]+$/),
  sha = z.string().regex(/^[0-9a-f]{40}$/);
const directory = resolve(__dirname, "..");
const within = (base: string, path: string) => {
  const part = relative(base, path);
  return part === "" || (!isAbsolute(part) && !part.split(/[\\/]/).includes(".."));
};
function observedSource(control: AutomaticControl) {
  const identity = z
    .tuple([z.string(), z.string(), z.string(), repoName, z.string(), z.array(z.array(z.unknown())).min(1)])
    .parse(JSON.parse(control.identity));
  const [target, projectId, connectionId, repository, root, deployments] = identity;
  const commit = sha.parse(deployments[0][1]),
    qualified = control.sourceQualification;
  if (
    target !== control.targetId ||
    deployments.some((d) => typeof d[0] !== "string" || d[1] !== commit) ||
    (qualified &&
      (qualified.commit !== commit ||
        qualified.repository !== repository ||
        qualified.root !== root ||
        qualified.sharedLock ||
        qualified.family !== "node"))
  )
    throw new Error("Sources Node/npm autonomes à confirmer pour cette récolte.");
  if (root && !root.split("/").every((p) => /^[\w.@ -]+$/.test(p) && p !== "." && p !== ".."))
    throw new Error("Racine de service invalide.");
  return { projectId, connectionId, repository, root, commit, deployments };
}
async function main() {
  const { values } = parseArgs({
    options: {
      control: { type: "string" },
      receipt: { type: "string" },
      target: { type: "string" },
      repo: { type: "string" },
      deploy: { type: "boolean", default: false },
      node: { type: "string" },
      journal: { type: "string" },
      "failure-log": { type: "string" },
      attempts: { type: "string", default: "40" },
      minutes: { type: "string", default: "20" },
    },
  });
  if (!!values.control === !!values.target || (values.node && !/^\d+\.\d+\.\d+$/.test(values.node)))
    throw new Error(
      "Indiquer --target ID ou --control rapport.json, et --node X.Y.Z. Options : --repo CHEMIN --journal FICHIER --minutes N --attempts N."
    );
  const attempts = Number(values.attempts),
    minutes = Number(values.minutes);
  if (!Number.isSafeInteger(attempts) || attempts < 1 || !Number.isSafeInteger(minutes) || minutes < 1)
    throw new Error("Budget positif requis.");
  if (values.deploy && (!values.target || process.env.VIGIE_UPDATES_ENABLED !== "1"))
    throw new Error("La publication nécessite une cible enregistrée et les mises à jour activées dans Vigie.");
  if (values.receipt && !values.control) throw new Error("--receipt accompagne un fichier --control.");
  const row = values.target
    ? ((await database()
        .prepare(
          `SELECT c.data AS control, v.data AS receipt
    FROM wordpress_catalog c LEFT JOIN vercel_preview_runs v
    ON ('vercel:' || v.connection_id || ':' || v.remote_id)=?
    WHERE c.cache_key=?`
        )
        .get(values.target, "control:report:1:" + values.target)) as
        | { control: string; receipt: string | null }
        | undefined)
    : undefined;
  const control: AutomaticControl | null = values.control
    ? JSON.parse(readFileSync(values.control, "utf8"))
    : row && JSON.parse(row.control);
  let receipt: PreviewRun | undefined = values.receipt
    ? JSON.parse(readFileSync(values.receipt, "utf8"))
    : row?.receipt && JSON.parse(row.receipt);
  if (!control || !control.identity || (values.target && control.targetId !== values.target))
    throw new Error("Récolte introuvable.");
  const release = values.target ? await activeNpmReleaseSource(values.target) : undefined;
  const summary = {
    target: control.targetId,
    source: release ? "reçu du déploiement actif" : "récolte",
    observedAt: control.checkedAt,
    coverage: control.coverage || (control.error ? "partial" : "reported"),
    warnings: control.warnings,
    inventorySuggestions: control.updates,
    observations: control.checks.flatMap((c) => c.findings),
  };
  const incomplete = (reason: string) => {
    if (values.deploy) throw new Error(reason);
    console.log(JSON.stringify({ ...summary, status: "à qualifier", reason }, null, 2));
  };
  if (!release && (control.error || !control.checkedAt || control.identity === "unavailable"))
    return incomplete(control.error || "Identité de production manquante");
  let observed: ReturnType<typeof observedSource>;
  try {
    observed = release ? { ...release, deployments: [[release.deploymentId, release.commit]] } : observedSource(control);
  } catch (error) {
    return incomplete(
      error instanceof z.ZodError || error instanceof SyntaxError
        ? "La récolte ne relie pas le service à un dépôt et à un commit de production."
        : String(error)
    );
  }
  const { repository, root, commit, deployments } = observed;
  async function productionTarget() {
    const detail = await observedProjectDetail(observed.projectId, "live");
    const target = (await prepareUpdateTargets(detail)).targets.find(t => t.id === values.target);
    if (!target || target.connectionId !== observed.connectionId || target.repository !== repository || target.root !== root ||
        detail.project.lifecycle !== "active" || target.unavailable || !target.configured || target.mode !== "git" ||
        productionTargetHeld(detail, target.provider, target.remoteId) || deployments.length !== 1 ||
        (!release && controlSource(target, detail)?.identity !== control!.identity))
      throw new Error("La cible de production ne correspond plus à la récolte. " + (target?.unavailable || ""));
    return target;
  }
  const observedNodes = new Set(
    control.checks.flatMap((c) => {
      const proof = c.nodeEvidence;
      return proof?.usage === "runtime" &&
        c.status === "passed" &&
        deployments.some((d) => d[0] === proof.deploymentId) &&
        /^\d+\.\d+\.\d+$/.test(proof.version)
        ? [proof.version]
        : [];
    })
  );
  let requestedNode = values.node || release?.node || [...observedNodes][0];
  if ((!requestedNode && !values.deploy) || observedNodes.size > 1 || (observedNodes.size && !observedNodes.has(requestedNode)))
    throw new Error(
      "Runtime Node à confirmer pour le déploiement. Fournir --node X.Y.Z si la récolte ne contient aucune version exacte."
    );
  const state = resolve(values.journal || join(homedir(), ".vigie", "npm-proposals.sqlite"));
  function openMemory(cpu: string) {
    const memory = new FailureMemory(
      state,
      failureScope(control!.targetId, commit, root, deployments, requestedNode!, "linux-" + cpu + "-glibc")
    );
    try {
      if (values["failure-log"]) {
        const direct = receiptVersions(receipt, deployments, commit);
        if (!direct) throw new Error("Un reçu de production concordant est nécessaire pour importer des diagnostics.");
        const raw = JSON.parse(readFileSync(values["failure-log"], "utf8"));
        memory.save(readBuildFailures(raw, control!.targetId, commit, deployments[0], direct));
      }
      return memory;
    } catch (error) {
      memory.close();
      throw error;
    }
  }
  if (!values.repo && !release && (!values.deploy || values.target?.startsWith("vercel:"))) {
    if (!requestedNode) throw new Error("Fournir --node X.Y.Z pour la sélection Vercel sur reçu.");
    const requestId = deployments[0][2];
    if (
      values.target &&
      typeof requestId === "string" &&
      receipt?.requestId !== requestId &&
      values.target.startsWith("vercel:")
    ) {
      const [, projectId] = JSON.parse(control.identity);
      const receiptKey =
        "vercel:receipt:dependency-build:" + values.target.slice("vercel:".length) + ":" + projectId + ":" + requestId;
      const archived = (await database()
        .prepare("SELECT data FROM wordpress_catalog WHERE cache_key=?")
        .get(receiptKey)) as { data: string } | undefined;
      receipt = archived && JSON.parse(archived.data);
    }
    const direct = receiptVersions(receipt, deployments, commit);
    if (!direct) return incomplete("Aucun reçu de versions directes vérifié pour ce déploiement.");
    const policy = await nodePolicyHash(directory);
    const context = JSON.stringify([control.identity, control.checkedAt, policy]);
    const memory = openMemory("x64");
    let history;
    try {
      history = memory.active();
    } finally {
      memory.close();
    }
    const proposal = await proposeObservedNpm(direct, requestedNode, context, state, fetch, history);
    if (values.deploy) {
      const target = await productionTarget();
      const key = { projectId: target.projectId, connectionId: target.connectionId, remoteId: target.remoteId };
      const requestId = randomUUID();
      const { dependencyBundle } = await import("./vercel-dependency-bundle");
      mkdirSync(join(directory, "generated"), {recursive: true});
      writeFileSync(join(directory, "generated", "vercel-worker.b64"), await dependencyBundle());
      const run = await startProductionUpdate(key, requestId, {
        productionId: String(deployments[0][0]), commit, versions: proposal.proposed, overrides: {},
        allowances: summary.observations.map(f => ({ name: f.package, id: f.id, severity: f.severity, usage: f.usage === "runtime" ? "production" : "development" })),
      });
      if (run?.requestId !== requestId) throw new Error("Une autre mise à jour est en cours.");
      const published = await awaitProductionUpdate(key, requestId);
      console.log(JSON.stringify({ ...summary, ...proposal, publication: published }));
      return;
    }
    console.log(
      JSON.stringify(
        {
          ...summary,
          repository,
          commit,
          root,
          deployments,
          node: requestedNode,
          runtimeSource: observedNodes.size ? "collecte" : "paramètre manuel",
          ...proposal,
          scope:
            "Versions directes, pairs déclarés par les paquets et avis OSV. Arbre installé et tests applicatifs à valider.",
        },
        null,
        2
      )
    );
    return;
  }
  const local = values.repo && realpathSync(values.repo);
  // Resolve the nearest existing parent before creating anything inside a checkout.
  let parent = dirname(state);
  while (!existsSync(parent)) parent = dirname(parent);
  const canonical = existsSync(state) ? realpathSync(state) : resolve(realpathSync(parent), relative(parent, state));
  if (local && within(local, canonical)) throw new Error("Le journal doit être extérieur au dépôt applicatif.");
  const work = mkdtempSync(join(tmpdir(), "vigie-proposal-"));
  try {
    const zip = join(work, "source.zip"),
      source = join(work, "source"),
      scratch = join(work, "candidate");
    if (local) command("git", ["-C", local, "archive", "--format=zip", "--output=" + zip, commit]);
    else {
      await productionTarget();
      if (!repositoryAllowed(repository)) throw new Error("Dépôt absent du périmètre de lecture des sources.");
      await downloadGitArchive(repository, commit, zip);
    }
    const names: string[] = JSON.parse(command(process.platform === "win32" ? "python" : "python3", [
      join(directory, "scripts", "update-archive.py"),
      local ? "extract" : "extract-github",
      zip,
      source,
    ]).stdout);
    const folder = join(source, root);
    const locks = [
      "package-lock.json",
      "npm-shrinkwrap.json",
      "pnpm-lock.yaml",
      "yarn.lock",
      "bun.lock",
      "bun.lockb",
    ].filter((f) => existsSync(join(folder, f)));
    if (
      locks.length !== 1 ||
      !["package-lock.json", "npm-shrinkwrap.json"].includes(locks[0]) ||
      existsSync(join(folder, ".npmrc"))
    )
      return incomplete(
        "Le service requiert une qualification dédiée (verrou npm unique et configuration de registre publique)."
      );
    const lockName = locks[0],
      files = release?.files ?? {
        manifest: readFileSync(join(folder, "package.json"), "utf8"),
        lock: readFileSync(join(folder, lockName), "utf8"),
      };
    inspectFiles(files);
    if (release) {
      if (release.lockName !== lockName) throw new Error("Le gestionnaire a changé depuis le déploiement.");
      writeFileSync(join(folder, "package.json"), files.manifest);
      writeFileSync(join(folder, lockName), files.lock);
    }
    if (values.deploy && values.target?.startsWith("railway:")) {
      const target = await productionTarget();
      const {serviceInstance} = await readRailwayInstance(target);
      const active = serviceInstance.activeDeployments;
      if (active?.length !== 1 || active[0].id !== deployments[0][0] || active[0].status !== "SUCCESS")
        throw new Error("Hébergement · Production Railway différente du relevé. Actualisez la fiche avant les tests npm.");
      verifyRailwayBuilder(serviceInstance.builder,active[0].meta?.serviceManifest?.build?.builder,existsSync(join(folder,"Dockerfile")));
      const runtime = deploymentEvidence(active[0].meta)?.packages.find(p => p.name === "node")?.version;
      if (runtime && requestedNode && runtime !== requestedNode)
        throw new Error("Hébergement · Node diffère entre la production Railway et le candidat npm.");
      if (!requestedNode && runtime) requestedNode = runtime;
      if (!requestedNode || (!runtime && !release?.node && !observedNodes.has(requestedNode)))
        throw new Error("Hébergement · Version exacte de Node absente de la production Railway.");
      if (await providerPreflight(target,requestedNode,undefined,undefined,release?.deploymentId) !== active[0].id)
        throw new Error("Hébergement · Production Railway différente du relevé. Actualisez la fiche avant les tests npm.");
    }
    if (!requestedNode) {
      const pinned = JSON.parse(files.manifest).engines?.node;
      if (typeof pinned !== "string" || !/^\d+\.\d+\.\d+$/.test(pinned)) throw new Error("Version de Node absente de la récolte et du manifeste. Fournir --node X.Y.Z.");
      requestedNode = pinned;
    }
    if (deployments.some((d) => d.length >= 4 && (!d[3] || d[3] !== hash(files.lock))))
      return incomplete("Le verrou publié par Vigie diffère du commit. Le verrou de production exact est nécessaire.");
    if (!satisfies(requestedNode, JSON.parse(files.manifest).engines?.node || "*"))
      throw new Error("La version de Node indiquée ne respecte pas le manifeste.");
    const tag = "node:" + requestedNode + "-bookworm";
    if (command("docker", ["image", "inspect", "--format", "{{.Id}}", tag], [0, 1]).status !== 0)
      command("docker", ["pull", tag]);
    const image = command("docker", ["image", "inspect", "--format", "{{.Id}}", tag]).stdout.trim();
    const [node, cpu] = command("docker", [
      "run",
      "--rm",
      "--network=none",
      image,
      "node",
      "-p",
      "process.versions.node+' '+process.arch",
    ])
      .stdout.trim()
      .split(" ");
    if (node !== requestedNode) throw new Error("La version de l’image ne correspond pas au runtime demandé.");
    mkdirSync(scratch);
    mkdirSync(dirname(state), { recursive: true, mode: 0o700 });
    const policy = await nodePolicyHash(directory);
    const scripts = ["propose-node.ts", "npm-proposal-runner.ts", "vercel-dependency-lock.ts"].map((f) =>
      hash(readFileSync(join(directory, "scripts", f), "utf8"))
    );
    const memory = openMemory(cpu);
    try {
      const journal = new ProposalJournal(
        state,
        hash(
          JSON.stringify([
            control.identity,
            hash(files.manifest),
            hash(files.lock),
            image,
            policy,
            scripts,
            memory.active(),
          ])
        )
      );
      try {
        const testEnv: Record<string, string> = nodeTestEnvironment(JSON.parse(files.manifest));
        if (repository.toLowerCase() === "theooleroux/nesappli" && root === "backend") {
          const dummy = "vigie-test-uniquement-sans-acces-externe";
          Object.assign(testEnv, { NODE_ENV: "test", SUPABASE_URL: "http://127.0.0.1:9", SMTP_HOST: "127.0.0.1", SMTP_PORT: "9",
            SMTP_USER: "test@example.invalid", SMTP_FROM: "test@example.invalid", SMTP_PASS: dummy, SUPABASE_ANON_KEY: dummy,
            SUPABASE_SERVICE_ROLE_KEY: dummy, SUPABASE_JWT_SECRET: dummy, JWT_SECRET: dummy, JWT_REFRESH_SECRET: dummy,
            ADMIN_BOOTSTRAP_SECRET: dummy, PI_API_SECRET: dummy });
        }
        const actions = npmActions(folder, scratch, lockName, image, node, cpu, summary.observations, memory, testEnv);
        const { files: best, ...report } = await withPlanningSession(() =>
          propose(files, journal, actions, {
            attempts,
            until: Date.now() + minutes * 60_000,
            observation: control.checkedAt,
          })
        );
          const publication = values.deploy ? await publishNpmProposal({
            target: await productionTarget(), source, names, previousId: String(deployments[0][0]),
            node, commit, previousArchive: !!release, lockName: lockName as "package-lock.json" | "npm-shrinkwrap.json", initial: files, best, journal,
          }) : undefined;
          console.log(
          JSON.stringify(
            {
              ...summary,
              repository,
              commit,
              root,
              node,
              runtimeSource: observedNodes.size ? "collecte" : values.node ? "paramètre manuel" : "manifeste",
              deployments,
              ...report,
              failureEvidence: memory.active(),
              lockHash: hash(best.lock),
              publication,
              packagesBefore: Object.keys(JSON.parse(files.lock).packages).length - 1,
              packagesAfter: Object.keys(JSON.parse(best.lock).packages).length - 1,
              journal: state,
            },
            null,
            2
          )
        );
      } finally {
        journal.close();
      }
    } finally {
      memory.close();
    }
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}
main().catch((error) => {
  if (error instanceof DatabaseCheckError) {
    console.log(JSON.stringify({ blockedDatabaseCheck: error.check }));
    process.exitCode = 2;
    return;
  }
  if (error instanceof DeploymentFailed) {
    console.log(JSON.stringify({ publicationFailed: true }));
    process.exitCode = 2;
    return;
  }
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
