import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { satisfies, validRange } from "semver";
import { packageCatalog, originalPeerCandidates, CompatibilitySelectionError, compatibleVersions, previousConsumerLines, verifiedPeerConflicts } from "../src/lib/updates/versions";
import type { PeerConflict } from "../src/lib/updates/process";
import { matchesBrowserProof, type BrowserTestProof } from "../src/lib/updates/browser-test-proof";
import { withPlanningSession } from "../src/lib/updates/planning";
import { hostedTestEnvironment, invokesPlaywright, coversTestScript } from "./hosted-test-environment";
import { checkPackageVersions, packageAdvisories } from "../src/lib/updates/advisories";
import { proposeObservedNpm } from "../src/lib/updates/observed-npm-proposal";
import { npmAlerts } from "../src/lib/updates/npm-alerts";
import { verifyReduction } from "../src/lib/updates/catalog-reduction";
import { catalogApp, catalogInput, pinHostedManifest, type HostedNpmPlan } from "../src/lib/updates/hosted-npm-plan";
import { buildSuspect, compilerBranchAfterError, generatesPrismaClient, hasMultipleTypeFailures, needsTailwind3 } from "./vercel-dependency-diagnostic";
import { checkHostedLockSources, freshLock, npm, originalNpmProblem, selectLock, strict, verifyRecoveryAudit, verifyInstalledTree } from "./vercel-dependency-lock";
import { improveSecurity } from "./vercel-dependency-security";
import { collectInstalledBuildLog } from "./collect-installed-build-log.mjs";

const saved = "/tmp/vigie-dependency-state.json";
const digest = (s: string) => createHash("sha256").update(s).digest("hex");
type Candidate = { versions: Record<string, string>; manifestHash: string; lockHash: string };
type State = {
  sha: string;
  manifest: Record<string, any>;
  originalLock: string;
  originalManifest: string;
  file: string;
  locked: Record<string, string>;
  limits: Record<string, string[]>;
  held: string[];
  lastConflict?: PeerConflict;
  verifiedNodeTypesTarball?: boolean;
  preferredRanges?: Record<string, string>;
  attempts: string[];
  pinned?: HostedNpmPlan;
  baseline?: HostedNpmPlan;
  candidate?: Candidate;
};

async function prepare(state: State) {
  const { manifest, locked, limits } = state;
  let peers: PeerConflict[] = [];
  while (state.attempts.length < 16) {
    let plan: Awaited<ReturnType<typeof compatibleVersions>>;
    try {
      plan = await compatibleVersions(manifest, process.versions.node, fetch, {}, limits, {
        migrateNode: false,
        lockedVersions: locked,
        preferredRanges: state.preferredRanges,
        platform: { os: process.platform, cpu: process.arch, libc: "glibc" },
        screen: (items) => checkPackageVersions(items),
        recoverPrereleaseTag: true,
        retainLockedDeprecated: new Set(state.preferredRanges ? Object.keys(locked) : state.held),
        verifiedNodeTypesTarball: state.verifiedNodeTypesTarball,
      });
    } catch (error) {
      if (!(error instanceof CompatibilitySelectionError)) throw error;
      const eligible = [...new Set(peers.map((c) => c.peer))].filter(
        (name) =>
          !state.held.includes(name) &&
          Object.hasOwn(locked, name) &&
          limits[name].every((range) => satisfies(locked[name], range)),
      );
      if (eligible.length !== 1) throw error;
      const name = eligible[0];
      state.held.push(name);
      limits[name].push(locked[name]);
      console.log("Vigie conservation après conflit de pairs", name, locked[name]);
      continue;
    }
    const key = JSON.stringify(Object.entries(plan.versions).sort());
    if (state.attempts.includes(key)) throw new Error("Cette combinaison a déjà été essayée.");
    state.attempts.push(key);
    const content = JSON.stringify(plan.manifest, null, 2) + "\n";
    writeFileSync("package.json", content);
    const result = selectLock(state.file, state.originalLock, plan.versions);
    let regenerated: string | undefined;
    if (!result.winner) regenerated = freshLock(state.file, state.originalManifest, state.originalLock, plan.versions);
    if (!result.winner && !regenerated && result.conflicts.length) {
      let retryDirect = false;
      const initial = JSON.parse(state.originalLock).packages;
      for (const edge of result.conflicts.slice(0, 3)) {
        if (plan.versions[edge.consumer] !== edge.version) continue;
        const entry = (await packageCatalog(edge.consumer)).find(item => item.version === edge.version);
        if (entry?.peerDependencies?.[edge.peer] !== edge.range) continue;
        state.lastConflict = edge;
        const { hints, direct } = originalPeerCandidates(entry, initial, plan.versions, manifest.peerDependencies);
        if (Object.keys(hints).length && Object.keys(hints).length <= 6) {
          const items = Object.entries(hints).map(([name, version]) => ({ name, version }));
          if ((await checkPackageVersions(items)).size === items.length)
            regenerated = freshLock(state.file, state.originalManifest, state.originalLock, plan.versions, hints);
          if (regenerated) break;
        }
        // A selected newer direct peer can satisfy this package yet break another
        // transitive consumer. Try its original, independently screened root line.
        const pinned = Object.entries(direct).filter(([name]) => !state.held.includes(name));
        if (pinned.length && pinned.every(([name]) => (limits[name] || []).every(range => satisfies(locked[name], range)))) {
          const items = pinned.map(([name]) => ({name, version:locked[name]}));
          if ((await checkPackageVersions(items)).size === items.length) {
            for (const [name] of pinned) {
              (limits[name] ??= []).push(locked[name]);
              state.held.push(name);
            }
            retryDirect = true;
            break;
          }
        }
      }
      if (retryDirect) continue;
    }
    if (!result.winner && !regenerated) {
      peers = await verifiedPeerConflicts(result.conflicts, plan.versions);
      if (!peers.length) {
        const recovery = await previousConsumerLines(result.conflicts, plan.versions, locked);
        if (Object.keys(recovery).length) {
          for (const [name, range] of Object.entries(recovery)) {
            const edge = result.conflicts.find(p => p.consumer === name);
            if (edge) console.log("Vigie conflit indirect", name, edge.version, edge.peer, edge.range, "repli", range);
            (limits[name] ??= []).push(range);
          }
          continue;
        }
        const observed = result.conflicts.map(c => c.consumer + "@" + c.version + " requiert " + c.peer);
        throw new Error("Conflit npm sans contrainte de pair directe vérifiable" + (observed.length ? " : " + observed.slice(0, 4).join(", ") : "") + ".");
      }
      for (const p of peers) {
        console.log("Vigie conflit confirmé", p.consumer, p.version, p.peer, p.range);
        (limits[p.peer] ??= []).push(p.range);
      }
      continue;
    }
    let installed: string | undefined;
    let treeError: unknown;
    for (const choice of result.winner ? [result.winner, ...result.alternatives] : []) {
      checkHostedLockSources(JSON.parse(choice.lock).packages);
      writeFileSync(state.file, choice.lock);
      npm(["ci", "--no-audit", ...strict]);
      try {
        verifyInstalledTree();
        installed = choice.lock;
        break;
      } catch (error) {
        treeError = error;
        console.warn("Arbre installé refusé pour la stratégie", choice.strategy);
      }
    }
    if (!installed) {
      regenerated ??= freshLock(state.file, state.originalManifest, state.originalLock, plan.versions);
      if (!regenerated) throw treeError || new Error("Aucun arbre npm installé valide.");
      writeFileSync(state.file, regenerated);
      npm(["ci", "--no-audit", ...strict]);
      verifyInstalledTree();
      installed = regenerated;
      console.log("Verrou npm recalculé et arbre installé vérifié.");
    }
    const candidate = { versions: plan.versions, manifestHash: digest(content), lockHash: digest(installed) };
    verifyFiles(state.file, candidate);
    for (const warning of plan.warnings) console.log(warning);
    return candidate;
  }
  throw new Error("Budget de 16 combinaisons atteint. La qualification est incomplète.");
}

function verifyFiles(file: string, c: Candidate) {
  if (
    digest(readFileSync(file, "utf8")) !== c.lockHash ||
    digest(readFileSync("package.json", "utf8")) !== c.manifestHash
  ) {
    throw new Error("Le manifeste ou le verrou a changé pendant la qualification.");
  }
}

function externallyTested(file: string, cwd: string) {
  const proof: BrowserTestProof | undefined = process.env.VIGIE_BROWSER_TEST_PROOF ? JSON.parse(process.env.VIGIE_BROWSER_TEST_PROOF) : undefined;
  if (!proof && !existsSync(join(cwd,"node_modules/playwright/cli.js"))) return false;
  const inputs = {commit:process.env.VERCEL_GIT_COMMIT_SHA || "",production:process.env.VIGIE_PRODUCTION_BASE || "",
    node:process.versions.node, manifest:digest(readFileSync(join(cwd,"package.json"),"utf8")), lock:digest(readFileSync(join(cwd,file),"utf8"))};
  const verified = matchesBrowserProof(proof, inputs);
  console.log("VIGIE_BROWSER_INPUT", inputs.node, inputs.manifest, inputs.lock, verified ? "verified" : proof ? "different" : "untested");
  return verified;
}

function applicationBuild(manifest: State["manifest"], cwd: string, file: string) {
  const alreadyTested = externallyTested(file,cwd);
  if (!alreadyTested && process.env.VIGIE_BROWSER_TEST_PROOF && invokesPlaywright(manifest.scripts || {}))
    throw new Error("Ce candidat diffère de la version validée par les tests navigateur isolés.");
  if (process.env.VIGIE_BUILD_SCRIPT && !manifest.scripts?.[process.env.VIGIE_BUILD_SCRIPT]) throw new Error("Script de production absent du manifeste.");
  if (!alreadyTested && invokesPlaywright(manifest.scripts || {}) && existsSync(join(cwd, "node_modules/playwright/cli.js"))) {
    const install = spawnSync(process.execPath, ["node_modules/playwright/cli.js", "install"], {
      cwd, env: hostedTestEnvironment(process.env), encoding: "utf8", timeout: 240_000, maxBuffer: 8_000_000,
    });
    if (install.error || install.status !== 0) throw new Error("Installation des navigateurs Playwright impossible sur le constructeur.");
  }
  const commands = ["typecheck", "test"].filter((k) => manifest.scripts?.[k] && (k !== "test" || !alreadyTested)).map(k =>
    k === "test" && manifest.scripts[k].trim() === "react-scripts test"
      ? ["npm", "run", k, "--", "--watch=false", "--passWithNoTests"] : ["npm", "run", k]);
  commands.push(
    manifest.scripts?.[process.env.VIGIE_BUILD_SCRIPT || "build"] ? ["npm", "run", process.env.VIGIE_BUILD_SCRIPT || "build"] : [process.execPath, "node_modules/next/dist/bin/next", "build"],
  );
  for (const [command, ...args] of commands) {
    const env = args[0] === "run" && args[1] === "test" ? hostedTestEnvironment(process.env) : process.env;
    const testing = args[0] === "run" && args[1] === "test";
    const typecheck = args[0] === "run" && args[1] === "typecheck";
    console.log("VIGIE_STEP", typecheck ? "typecheck" : testing ? "tests" : "compilation");
    const r = spawnSync(command, args, { cwd, env, encoding: "utf8", timeout: typecheck || testing ? 600_000 : 300_000, maxBuffer: 16_000_000 });
    if (typecheck && (r.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT")
      throw new Error("Le contrôle TypeScript a dépassé le délai de dix minutes.");
    if ((r.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT") {
      const output = String(r.stdout ?? "") + "\n" + String(r.stderr ?? "");
      const waiting = /waiting for file changes|watch usage:|press .* to quit.*watch/i.test(output);
      throw new Error(testing
        ? "La commande npm test a dépassé dix minutes." + (waiting ? " Le lanceur attend une modification des fichiers." : "")
        : "La construction de l’application a dépassé cinq minutes.");
    }
    if (r.error || r.signal || r.status === null) throw r.error || new Error("Construction interrompue.");
    const output = r.stdout + "\n" + r.stderr;
    if (testing && r.status !== 0 && /Host system is missing dependencies to run browsers|error while loading shared libraries|Missing libraries:/i.test(output))
      throw new Error("Le constructeur ne fournit pas les bibliothèques système requises par Playwright.");
    console.log(output);
    if (r.status !== 0) return { output };
  }
}

function checkTypes(state: State, cwd: string) {
  // Reproduce the project's declared Prisma code generation before running its local compiler.
  if (generatesPrismaClient(state.manifest.scripts?.build)) {
    execFileSync(process.execPath, ["node_modules/prisma/build/index.js", "generate"], {
      cwd,
      stdio: "inherit",
      timeout: 90_000,
    });
  }
  const check = spawnSync(
    process.execPath,
    ["node_modules/typescript/bin/tsc", "--noEmit", "--incremental", "false", "--pretty", "false"],
    { cwd, encoding: "utf8", timeout: 120_000, maxBuffer: 16_000_000 },
  );
  if (check.error || check.signal || check.status === null)
    throw check.error || new Error("Vérification TypeScript interrompue.");
  if (check.status !== 0) return { output: check.stdout + "\n" + check.stderr };
}

function verifyBaseline(state: State) {
  const dir = mkdtempSync(join(tmpdir(), "vigie-types-"));
  try {
    cpSync(".", dir, {
      recursive: true,
      filter: (path) => !["node_modules", ".next", ".git", ".vercel"].includes(basename(path)),
    });
    writeFileSync(join(dir, "package.json"), state.originalManifest);
    writeFileSync(join(dir, state.file), state.originalLock);
    npm(["ci", "--no-audit", ...strict], dir);
    const failure = checkTypes(state, dir);
    if (failure) {
      console.log(failure.output);
      throw new Error("Le verrou d’origine échoue au contrôle TypeScript. Reprise interrompue.");
    }
    console.log("Vigie TypeScript du verrou initial confirmé");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

async function build(state: State) {
  let candidate = state.candidate;
  if (!candidate || state.sha !== (process.env.VIGIE_ARCHIVE_TREE || process.env.VERCEL_GIT_COMMIT_SHA)) throw new Error("État du build invalide.");
  state.limits = Object.assign(Object.create(null), state.limits);
  let suspect: string | undefined;
  let triedCompatibleBranches = false;
  for (;;) {
    verifyFiles(state.file, candidate);
    const diagnostic = suspect ? checkTypes(state, process.cwd()) : undefined;
    const sameFailure = diagnostic && buildSuspect(diagnostic.output, candidate.versions, state.locked) === suspect;
    const failure = sameFailure ? diagnostic : applicationBuild(state.manifest, process.cwd(), state.file);
    if (!failure) break;
    if (state.baseline && state.pinned) {
      const previous = state.baseline.versions;
      const changed = Object.keys(candidate.versions).filter(name => candidate!.versions[name] !== previous[name]);
      const rejected = buildSuspect(failure.output, candidate.versions, previous);
      if (changed.length) {
        const versions = rejected && changed.includes(rejected) ? { ...candidate.versions, [rejected]: previous[rejected] } : previous;
        await installPlan(state, { ...state.baseline, versions });
        candidate = state.candidate!;
        continue;
      }
    }
    if (state.pinned) throw new Error("La combinaison sélectionnée échoue au build du dépôt.");
    const compilerBranch = compilerBranchAfterError(failure.output, candidate.versions.typescript, state.locked.typescript);
    if (!suspect && compilerBranch) {
      (state.limits.typescript ??= []).push(compilerBranch);
      candidate = await prepare(state);
      continue;
    }
    if (!suspect && needsTailwind3(failure.output, candidate.versions.tailwindcss, state.locked.tailwindcss)) {
      (state.limits.tailwindcss ??= []).push("<4");
      console.log("La configuration PostCSS utilise le plugin Tailwind 3. Nouvel essai sur cette branche.");
      candidate = await prepare(state);
      continue;
    }
    const name = buildSuspect(failure.output, candidate.versions, state.locked);
    if (!name && !suspect && !triedCompatibleBranches && hasMultipleTypeFailures(failure.output) &&
        Object.entries(state.locked).some(([pkg, from]) => !satisfies(candidate!.versions[pkg], "^" + from))) {
      verifyBaseline(state);
      triedCompatibleBranches = true;
      state.preferredRanges = Object.fromEntries(Object.entries(state.locked).map(([pkg, from]) => [pkg, "^" + from]));
      console.log("Plusieurs erreurs TypeScript. Nouvel essai sur les branches compatibles avec le verrou de production.");
      candidate = await prepare(state);
      continue;
    }
    if (!name || (suspect && suspect !== name))
      throw new Error("Échec du build sans régression attribuable à une seule dépendance directe.");
    if (!suspect) {
      const reproduced = checkTypes(state, process.cwd());
      if (!reproduced || buildSuspect(reproduced.output, candidate.versions, state.locked) !== name)
        throw new Error("Le compilateur ne reproduit pas le diagnostic du build.");
      verifyBaseline(state);
      suspect = name;
      for (const [other, v] of Object.entries(candidate.versions)) if (other !== name) state.limits[other] = [v];
    }
    console.log("Vigie essai isolé refusé", name, candidate.versions[name]);
    (state.limits[name] ??= []).push("<" + candidate.versions[name]);
    candidate = await prepare(state);
  }
  const integrationTests = () => {
    if (externallyTested(state.file,process.cwd())) return;
    for (const script of ["test:integration", "test:e2e"]) if (state.manifest.scripts?.[script] && !coversTestScript(state.manifest.scripts.test, script)) npm(["run", script], process.cwd(), hostedTestEnvironment(process.env));
  };
  integrationTests();
  verifyFiles(state.file, candidate);
  console.log("VIGIE_STEP audit");
  if (!state.pinned) await improveSecurity(state.file, candidate.versions, () => {
    npm(["ci", "--no-audit", ...strict]);
    verifyInstalledTree();
    if (applicationBuild(state.manifest, process.cwd(), state.file)) throw new Error("Échec du build ou des tests applicatifs.");
    integrationTests();
  });
  for (const [name, version] of Object.entries(candidate.versions))
    console.log(`Vigie npm · ${name} · ${state.locked[name]} → ${version}`);
  const finalLock = digest(readFileSync(state.file, "utf8"));
  if (process.env.VIGIE_EXPECTED_NPM_LOCK && process.env.VIGIE_EXPECTED_NPM_LOCK !== finalLock)
    throw new Error("Le verrou final diffère du déploiement actif.");
  console.log("VIGIE_BASE_LOCK " + digest(state.originalLock));
  if (state.pinned?.catalog) {
    if (state.pinned.catalog.reduction)
      console.log("VIGIE_NPM_REDUCTION " + digest(JSON.stringify(state.pinned.catalog.reduction)));
    console.log("VIGIE_NPM_MANIFEST " + digest(readFileSync("package.json","utf8")));
    console.log("VIGIE_NPM_NODE " + process.versions.node);
  }
  console.log("VIGIE_NPM_LOCK " + finalLock);
  console.log("VIGIE_NPM_OK");
  await collectInstalledBuildLog().catch(() => console.warn("Vigie · relevé des paquets du build incomplet."));
}
// Recreate the isolated runner's input outside the checkout. Never fall back
// to a nearby lock when registry contents or the npm release have changed.
function recreateCatalogLock(plan: HostedNpmPlan) {
  const dir=mkdtempSync(join(tmpdir(),"vigie-catalog-"));
  try {
    writeFileSync(join(dir,"package.json"),catalogInput(plan));
    npm(["install","--package-lock-only","--ignore-scripts","--strict-peer-deps","--engine-strict","--no-audit","--no-fund"],
      dir,{NODE_ENV:"development",PATH:process.env.PATH,HOME:dir,CI:"true",npm_config_registry:"https://registry.npmjs.org"});
    const lock=readFileSync(join(dir,"package-lock.json"),"utf8");
    if (digest(lock)!==plan.lockDigest) throw new Error("Le verrou de prévisualisation a changé.");
    checkHostedLockSources(JSON.parse(lock).packages);
    return {lock};
  } finally {
    rmSync(dir,{recursive:true,force:true});
  }
}
async function installPlan(state: State, plan: HostedNpmPlan) {
    if (plan.commit !== state.sha) throw new Error("Révision de la proposition différente.");
    const manifest = JSON.parse(state.originalManifest);
    const lockFile = state.file;
    const frozen=plan.catalog;
    let content:string;
    if (frozen) {
      if (state.baseline || lockFile!=="package-lock.json" || existsSync(".npmrc") || plan.node!==process.versions.node ||
        plan.productionId!==process.env.VIGIE_PRODUCTION_BASE || plan.allowances.length)
        throw new Error("Environnement différent de la prévisualisation.");
      content=catalogApp(manifest,plan);
      if (digest(content)!==frozen.manifest) throw new Error("Manifeste différent de la prévisualisation.");
    } else {
      pinHostedManifest(manifest, plan);
      content=JSON.stringify(manifest,null,2)+"\n";
    }
    writeFileSync("package.json", frozen ? catalogInput(plan) : content);
    const winner = frozen ? recreateCatalogLock(plan) : selectLock(lockFile, state.originalLock, plan.versions).winner;
    if (!winner) throw new Error("La combinaison retenue ne se résout pas sur les sources Vercel.");
    if (!state.baseline && plan.lockDigest && digest(winner.lock)!==plan.lockDigest)
      throw new Error("Le verrou construit ne correspond pas au plan figé.");
    if (frozen) writeFileSync(lockFile,winner.lock);
    const audit = spawnSync("npm", ["audit", "--package-lock-only", "--json", "--include=dev", "--include=optional", "--include=peer"], { encoding: "utf8", timeout: 180_000, maxBuffer: 16_000_000 });
    if (audit.error || audit.signal || ![0, 1].includes(audit.status ?? -1)) throw new Error("Audit npm interrompu.");
    const auditReport=JSON.parse(audit.stdout);
    const findings = npmAlerts(auditReport, winner.lock);
    const packages = Object.entries(JSON.parse(winner.lock).packages) as [string, { name?: string; version: string; dev?: boolean }][];
    const inventory = packages.filter(([key]) => key).map(([key, p]) => ({ name: p.name || key.split("node_modules/").at(-1)!, version: p.version, dev: !!p.dev }));
    const scan=await packageAdvisories(inventory);
    if (frozen) {
      if (!frozen.reduction) throw new Error("Bilan de réduction absent.");
      verifyReduction(frozen.reduction,inventory,scan,findings);
      console.log("Vigie audit final " + JSON.stringify(auditReport.metadata.vulnerabilities));
    } else {
      for (const { name, version, ids } of scan) for (const id of ids) {
        const usage = inventory.some(p => p.name === name && p.version === version && !p.dev) ? "production" : "development";
        if (!plan.allowances.some(a => a.name === name && a.id === id && (usage === "development" || a.usage === "production")))
          throw new Error("Avis OSV supplémentaire sur " + name + " : " + id);
      }
      if (findings.some(f => !plan.allowances.some(a => a.name === f.name && a.id === f.id && a.severity === f.severity && (f.usage === "development" || a.usage === "production"))))
        throw new Error("L’audit du verrou Vercel dépasse les alertes de la proposition.");
    }
    npm(["ci", "--no-audit", ...strict, ...(frozen ? ["--ignore-scripts"] : [])]);
    if (frozen) {
      if (readFileSync("package.json","utf8")!==catalogInput(plan)) throw new Error("Installation modifiée.");
      writeFileSync("package.json",content);
    }
    verifyInstalledTree();
    state.candidate = { versions: plan.versions, manifestHash: digest(content), lockHash: digest(winner.lock) };
    verifyFiles(lockFile, state.candidate);
    state.pinned = plan;
}

async function run() {
  const isolated = process.argv[2] === "prepare-browser" && !process.env.VERCEL_ENV && /^[a-f0-9]{40}$/.test(process.env.VIGIE_SOURCE_SHA || "");
  if (!isolated && (
    process.env.VERCEL_ENV !== (process.argv.includes("--preview") ? "preview" : "production") ||
    !(process.env.VIGIE_ARCHIVE_TREE ? !process.env.VERCEL_GIT_COMMIT_SHA && /^[a-f0-9]{64}$/.test(process.env.VIGIE_ARCHIVE_TREE) && process.env.VIGIE_SOURCE_SHA === process.env.VIGIE_ARCHIVE_TREE :
      /^[a-f0-9]{40}$/.test(process.env.VIGIE_SOURCE_SHA || "") && process.env.VERCEL_GIT_COMMIT_SHA === process.env.VIGIE_SOURCE_SHA)
  ))
    throw new Error("Identité du build Vercel non confirmée.");
  if (process.argv[2] === "build") return build(JSON.parse(readFileSync(saved, "utf8")));
  if (!isolated && process.env.VIGIE_BROWSER_TEST_PROOF) {
    const proof: BrowserTestProof = JSON.parse(process.env.VIGIE_BROWSER_TEST_PROOF);
    if (proof.node !== process.versions.node)
      throw new Error("La version Node du constructeur a changé depuis les tests navigateur.");
  }
  console.log("VIGIE_STEP installation");
  const manifest = JSON.parse(readFileSync("package.json", "utf8"));
  const lockFile = existsSync("npm-shrinkwrap.json") ? "npm-shrinkwrap.json" : "package-lock.json";
  if (
    manifest.workspaces ||
    (manifest.packageManager && !manifest.packageManager.startsWith("npm@")) ||
    ["yarn.lock", "pnpm-lock.yaml", "bun.lock", "bun.lockb"].some((file) => existsSync(file))
  )
    throw new Error("Ce build demande un projet npm à racine unique.");
  const lock = JSON.parse(readFileSync(lockFile, "utf8"));
  if (![2, 3].includes(lock.lockfileVersion) || !lock.packages?.[""]) throw new Error("Verrou npm v2 ou v3 requis.");
  checkHostedLockSources(lock.packages);
  const direct = { ...manifest.dependencies, ...manifest.devDependencies, ...manifest.optionalDependencies };
  const lockedVersions: Record<string, string> = Object.create(null);
  for (const [name, range] of Object.entries(direct)) {
    const entry = lock.packages["node_modules/" + name];
    const version = entry?.version;
    if (range === "latest" && /^\d+\.\d+\.\d+$/.test(version ?? "") &&
        (!entry.name || entry.name === name) && /^sha(?:256|384|512)-[A-Za-z0-9+/]+=*$/.test(entry.integrity ?? "")) {
      for (const section of ["dependencies", "devDependencies", "optionalDependencies"]) {
        if (manifest[section]?.[name] !== "latest") continue;
        if (lock.packages[""][section]?.[name] !== "latest") throw new Error("Tag npm absent du verrou pour " + name);
        manifest[section][name] = version;
      }
    } else if (typeof range !== "string" || !validRange(range) || !version)
      throw new Error("Déclaration ou version directe non qualifiée : " + name);
    lockedVersions[name] = version;
  }
  const nodeTypes = lock.packages["node_modules/@types/node"];
  const state: State = {
    verifiedNodeTypesTarball: !!nodeTypes && nodeTypes.resolved === "https://registry.npmjs.org/@types/node/-/node-" + nodeTypes.version + ".tgz" &&
      /^sha512-[A-Za-z0-9+/]+=*$/.test(nodeTypes.integrity ?? "") && (!nodeTypes.name || nodeTypes.name === "@types/node"),
    sha: process.env.VIGIE_SOURCE_SHA!,
    manifest,
    originalManifest: readFileSync("package.json", "utf8"),
    originalLock: readFileSync(lockFile, "utf8"),
    file: lockFile,
    locked: lockedVersions,
    limits: Object.create(null),
    held: [],
    attempts: [],
  };
  if (process.env.VIGIE_NPM_PLAN) {
    await installPlan(state, JSON.parse(process.env.VIGIE_NPM_PLAN));
  } else if (process.env.VIGIE_NPM_BASELINE) {
    const baseline: HostedNpmPlan = JSON.parse(process.env.VIGIE_NPM_BASELINE);
    state.baseline = baseline;
    // The receipt flattens dependency sections. Re-establish the lock evidence
    // before retaining an existing type declaration outside the runtime line.
    const types = "@types/node";
    const verifiedTypes = state.verifiedNodeTypesTarball && nodeTypes.version === lockedVersions[types] &&
      ![manifest.peerDependencies, manifest.optionalDependencies].some(section => Object.hasOwn(section || {}, types)) &&
      [manifest.dependencies, manifest.devDependencies].some(section => Object.hasOwn(section || {}, types)) &&
      [manifest.dependencies, manifest.devDependencies].every(section => !section?.[types] || satisfies(nodeTypes.version, section[types]))
        ? nodeTypes.version : undefined;
    const result = await proposeObservedNpm(baseline.versions, process.versions.node,
      baseline.productionId, join(tmpdir(), "vigie-npm-proposals.sqlite"), fetch, [], verifiedTypes);
    try {
      await installPlan(state, { ...baseline, versions: result.proposed });
    } catch (error) {
      if (JSON.stringify(result.proposed) === JSON.stringify(baseline.versions)) throw error;
      await installPlan(state, baseline);
    }
  } else {
    try { state.candidate = await prepare(state); }
    catch (first) {
      const recoverable = (error: unknown) => error instanceof CompatibilitySelectionError || error instanceof Error &&
        /^(?:Conflit npm sans contrainte|Arbre npm installé invalide|Cette combinaison a déjà été essayée)/.test(error.message);
      if (!recoverable(first)) throw first;
      // A conflict learned on a new major is not a constraint on the previous line.
      state.limits = Object.create(null);
      state.preferredRanges = Object.fromEntries(Object.entries(lockedVersions).map(([name, v]) => [name, "^" + v]));
      try {
        state.candidate = await prepare(state);
        verifyRecoveryAudit(state.file, state.originalManifest, state.originalLock);
      }
      catch (second) {
        if (!recoverable(second)) throw second;
        console.log("VIGIE_STEP verrou initial");
        const reason = originalNpmProblem(state.file, state.originalManifest, state.originalLock);
        if (reason) throw new Error("Mise à jour bloquée. " + reason);
        const edge = state.lastConflict;
        if (edge && second instanceof CompatibilitySelectionError && second.message.includes("Aucune version admissible pour " + edge.consumer + ".")) {
          const declaration = direct[edge.consumer];
          if (typeof declaration === "string" && /^[0-9xXvV.*^~<>=| +\-]{1,100}$/.test(declaration) && validRange(declaration)) {
            const admitted = (await packageCatalog(edge.consumer)).filter(v => satisfies(v.version, declaration) && satisfies(v.version, ">=" + lockedVersions[edge.consumer]));
            const safe = await checkPackageVersions(admitted.map(v => ({name:edge.consumer, version:v.version})));
            if (admitted.length && !safe.size)
              throw new Error("Mise à jour bloquée. La plage " + declaration + " de " + edge.consumer + " ne propose aucune version stable sans alerte à partir du verrou. Alignez " + edge.peer + " pour migrer ce paquet.");
          }
        }
        throw second instanceof Error && second.message === "Cette combinaison a déjà été essayée." ? first : second;
      }
    }
  }
  if (!isolated && process.env.VIGIE_BROWSER_INPUTS_ONLY === "1") {
    if (!state.candidate) throw new Error("Verrou candidat introuvable.");
    verifyFiles(state.file,state.candidate);
    console.log("VIGIE_BROWSER_INPUT",process.versions.node,state.candidate.manifestHash,state.candidate.lockHash,"untested");
    throw new Error("Relevé de l’environnement terminé avant compilation.");
  }
  writeFileSync(saved, JSON.stringify(state), { mode: 0o600 });
}
withPlanningSession(run).catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
