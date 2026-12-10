import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { openConnectorSecret } from "../src/lib/connector-secrets";
import { readCatalogReports } from "../src/lib/hosting-storage";
import { ApiError } from "../src/lib/http";
import { postgresPool } from "../src/lib/storage";
import { githubRequest, githubUpdateToken, repositoryAllowed } from "../src/lib/updates/github";
import { mapConcurrent } from "../src/lib/updates/planning";
import { submitProductionBuild } from "../src/lib/updates/preview-provider";
import { readInstalledBuildLog } from "../src/lib/updates/vercel-installed-build-log";
import { nextInstalledApi, nextInstalledDeployment, nextInstalledLogs, nextInstalledProduction } from "../src/lib/updates/vercel-installed-fleet";
import { installedDeployment } from "../src/lib/vercel-installed-packages";
import { nextInstalledTargets, type NextInstalledTarget } from "../src/lib/vercel-installed-targets";
import { dependencyBundle } from "./vercel-dependency-bundle";

const targeted = ["3dquote", "eurochannel-site", "la-toile-de-valery-v2", "morne-a-leau", "reborn-projets-test"];
const productionValidation = new Set(["la-toile-de-valery-v2", "reborn-projets-test"]);
const collector = "scripts/collect-installed-build-log.mjs";
const phase = process.env.VIGIE_INSTALLED_PHASE;
const selected = process.env.VIGIE_INSTALLED_SELECTION?.trim() || "all";
const blob = (raw: string) => createHash("sha1").update("blob " + Buffer.byteLength(raw) + "\0").update(raw).digest("hex");
function assert(condition: unknown, reason: string): asserts condition { if (!condition) throw new Error(reason); }
const sha = installedDeployment.shape.commit;
const deploymentId = installedDeployment.shape.deploymentId;
const gitStandard = phase === "prepare-git" || phase === "publish-git";
const prepare = phase === "prepare" || phase === "prepare-git";
const releaseSource = z.object({
  projectId: installedDeployment.shape.projectId,
  commit: sha,
  manifest: z.string().max(100_000),
  lock: z.string().max(1_500_000),
}).strip();

function applicationManifest(raw: string) {
  const { dependencies, devDependencies, optionalDependencies, overrides, ...application } = JSON.parse(raw);
  return application;
}

function lockDigest(events: unknown) {
  const event = z.object({ text: z.string().optional(), payload: z.object({ text: z.string().optional() }).optional() });
  if (!Array.isArray(events)) return;
  for (const raw of events) {
    const parsed = event.safeParse(raw);
    if (!parsed.success) continue;
    const hash = /^VIGIE_NPM_LOCK ([a-f0-9]{64})$/.exec((parsed.data.text ?? parsed.data.payload?.text ?? "").trim());
    if (hash) return hash[1];
  }
}

async function install(target: NextInstalledTarget, source: string) {
  try {
    await nextInstalledApi(target, async api => {
      const current = await nextInstalledProduction(target, api);
      const project = current.project;
      const actual = current.deployment.projectSettings;
      const branch = gitStandard ? "vigie/inventaire-git-3dquote" :
        targeted.includes(target.name) ? "vigie/installed-build-v2-retry" : "vigie/installed-build-v2";
      assert(!project.rootDirectory && !actual?.rootDirectory, "Racine de build Vercel inattendue.");
      if (target.name === "3dquote" && !gitStandard) {
        const activeLogs = await nextInstalledLogs(api, current.deployment.id);
        try {
          const covered = readInstalledBuildLog(activeLogs, current.expected, "production");
          console.log(JSON.stringify({ site: target.name, deployed: current.deployment.id, packages: covered.manifest.packages.length }));
          return;
        } catch (error) {
          if (!(error instanceof ApiError) || error.status !== 404) throw error;
        }
        const install = actual?.installCommand, build = actual?.buildCommand;
        assert(install === 'test "$VERCEL_ENV" = production && printf %s "$VIGIE_NPM_WORKER" | base64 -d | gzip -dc > /tmp/vigie-deps.cjs && node /tmp/vigie-deps.cjs' &&
          build === 'test "$VERCEL_ENV" = production && node /tmp/vigie-deps.cjs build', "Commandes spécifiques de 3dquote différentes du déploiement vérifié.");
        const lock = lockDigest(activeLogs);
        assert(lock, "Empreinte du verrou actif indisponible.");
        const requestId = "installed-" + current.deployment.id;
        const list = await api("/v6/deployments?projectId=" + target.remoteId + "&meta-vigieRequest=" + requestId + "&limit=6");
        const candidate = list.deployments?.find((row: { target?: string }) => row.target === "production");
        if (prepare) {
          const id = candidate?.uid ?? await submitProductionBuild(
            { projectId: target.remoteId, productionId: current.deployment.id, commit: current.expected.commit },
            { name: project.name, repoId: target.repoId }, await dependencyBundle(), requestId, api, lock);
          console.log(JSON.stringify({ site: target.name, staged: deploymentId.parse(id), base: current.deployment.id }));
          return;
        }
        assert(candidate, "Build de production préparé introuvable.");
        const staged = await nextInstalledDeployment(target, api, candidate.uid);
        assert(staged.readyState === "READY" && staged.readySubstate === "STAGED" && staged.target === "production" &&
          staged.gitSource.sha === current.expected.commit, "Build de production préparé indisponible (" + staged.readyState + ").");
        const logs = await nextInstalledLogs(api, staged.id);
        assert(lockDigest(logs) === lock, "Le build préparé a résolu un verrou différent.");
        const proof = readInstalledBuildLog(logs, { ...current.expected, deploymentId: staged.id }, "production");
        const still = await nextInstalledProduction(target, api);
        assert(still.deployment.id === current.deployment.id, "Déploiement actif modifié.");
        await api("/v10/projects/" + target.remoteId + "/promote/" + staged.id, "POST", {});
        console.log(JSON.stringify({ site: target.name, deployed: staged.id, packages: proof.manifest.packages.length }));
        return;
      }

      assert(repositoryAllowed(target.repository), "Dépôt absent du périmètre de maintenance.");
      const token = githubUpdateToken(target.repository);
      assert(token, "Accès GitHub indisponible.");
      const request = (path: string, method = "GET", data?: unknown) =>
        githubRequest("/repos/" + target.repository + path, token, method, data);
      async function optional(path: string) {
        try { return await request(path); }
        catch (error) {
          if ((error as { githubStatus?: number }).githubStatus === 404) return null;
          throw error;
        }
      }
      const repo = await request("");
      const productionBranch = project.link.productionBranch;
      assert(repo.id === target.repoId && !repo.archived && productionBranch === repo.default_branch &&
        /^[A-Za-z0-9._/-]+$/.test(productionBranch), "Dépôt GitHub ou branche de production inattendus.");
      const ref = await request("/branches/" + encodeURIComponent(productionBranch));
      const base = sha.parse(ref.commit.sha);
      const existing = await optional("/git/ref/heads/" + branch);
      if (existing?.object.sha === base) {
        console.log(JSON.stringify({ site: target.name, published: base }));
        return;
      }
      assert(base === current.expected.commit, "Branche de production différente du commit servi.");
      const file = await request("/contents/package.json?ref=" + base);
      assert(file.type === "file" && file.encoding === "base64" && file.size < 300_000, "Manifeste package.json non reconnu.");
      const originalManifest = Buffer.from(file.content, "base64").toString("utf8");
      assert(blob(originalManifest) === file.sha, "Manifeste Git incohérent.");
      let raw = originalManifest;
      let lock: string | undefined;
      let activeProof: ReturnType<typeof readInstalledBuildLog> | undefined;
      if (gitStandard) {
        assert(!project.buildCommand && !project.installCommand, "Commandes Git standard Vercel différentes du projet qualifié.");
        const key = "vercel:3dquote:git-release:" + base;
        const archived = (await readCatalogReports<string>([key], new Date().toISOString())).get(key);
        assert(archived, "Verrou attesté de 3dquote indisponible.");
        const captured = releaseSource.parse(JSON.parse(openConnectorSecret(archived, key)));
        const logs = await nextInstalledLogs(api, current.deployment.id);
        assert(captured.commit === base && captured.projectId === target.remoteId &&
          createHash("sha256").update(captured.lock).digest("hex") === lockDigest(logs),
          "Le verrou capturé diffère de la production active.");
        assert(isDeepStrictEqual(applicationManifest(originalManifest), applicationManifest(captured.manifest)),
          "Le manifeste de production modifie le fonctionnement de l’application.");
        activeProof = readInstalledBuildLog(logs, current.expected, "production");
        raw = captured.manifest;
        lock = captured.lock;
      }
      const command = gitStandard ? project.buildCommand : actual?.buildCommand ?? project.buildCommand;
      const script = command ? /^(?:npm|pnpm) run ([\w:-]+)$/.exec(command)?.[1] : "build";
      assert(script, "Commande de build Vercel non reconnue.");
      const original = JSON.parse(raw).scripts?.[script];
      const wrapped = targeted.includes(target.name) ? `(${original}) && node ${collector}` : `node ${collector} && (${original})`;
      assert(typeof original === "string" && original.trim() && !original.includes(collector), "Build déjà instrumenté ou commande absente.");
      const matches = [...raw.matchAll(/("([\w:-]+)"\s*:\s*)("(?:\\.|[^"\\])*")/g)].filter(m => m[2] === script && JSON.parse(m[3]) === original);
      assert(matches.length === 1, "Script npm de build ambigu.");
      const match = matches[0], offset = match.index! + match[1].length;
      const packageJson = raw.slice(0, offset) + JSON.stringify(wrapped) + raw.slice(offset + match[3].length);
      assert(JSON.parse(packageJson).scripts[script] === wrapped, "Mutation inattendue du manifeste.");
      assert(!await optional("/contents/" + collector + "?ref=" + base), "Un autre collecteur occupe déjà le chemin.");
      const files = [["package.json", packageJson], [collector, source]];
      if (lock) files.push(["package-lock.json", lock]);
      let head = existing?.object.sha;
      if (!head) {
        assert(prepare, "Branche de prévisualisation absente.");
        const parent = await request("/git/commits/" + base);
        const entries = [];
        for (const [file, content] of files) {
          const entry = await request("/git/blobs", "POST", { content, encoding: "utf-8" });
          assert(entry.sha === blob(content), "Empreinte de fichier Git inattendue.");
          entries.push({ path: file, mode: "100644", type: "blob", sha: entry.sha });
        }
        const tree = await request("/git/trees", "POST", { base_tree: parent.tree.sha, tree: entries });
        const commit = await request("/git/commits", "POST", { message: "Relever les paquets installés par le build Vercel", tree: tree.sha, parents: [base] });
        head = sha.parse(commit.sha);
        await request("/git/refs", "POST", { ref: "refs/heads/" + branch, sha: head });
      }
      head = sha.parse(head);
      const diff = await request("/compare/" + base + "..." + head);
      assert(diff.ahead_by === 1 && diff.behind_by === 0 && diff.commits?.[0]?.parents?.[0]?.sha === base &&
        diff.files?.length === files.length && files.every(([filename, value]) => diff.files.some((f: { filename: string; sha: string }) =>
          f.filename === filename && f.sha === blob(value))), "La branche contient d’autres changements.");
      const production = gitStandard || productionValidation.has(target.name);
      if (prepare && !production) {
        console.log(JSON.stringify({ site: target.name, previewCommit: head, base, repo: target.repository }));
        return;
      }
      const tag = "installed-" + head;
      const filter = production ? "&meta-vigieInventory=" + tag : "&meta-githubCommitSha=" + head;
      const listed = await api("/v6/deployments?projectId=" + target.remoteId + filter + "&limit=10");
      if (prepare) {
        const row = listed.deployments?.find((item: { target?: string }) => item.target === "production");
        const id = row?.uid ?? (await api("/v13/deployments?forceNew=1", "POST", {
          project: target.remoteId, name: project.name, target: "production", autoAssignCustomDomains: false,
          gitSource: { type: "github", repoId: target.repoId, ref: head, sha: head },
          meta: { vigieInventory: tag },
        })).id;
        console.log(JSON.stringify({ site: target.name, staged: deploymentId.parse(id), previewCommit: head, base }));
        return;
      }
      let preview;
      for (const candidate of listed.deployments ?? []) {
        const d = await nextInstalledDeployment(target, api, candidate.uid);
        if (d.gitSource.sha !== head) continue;
        const valid = production ? d.target === "production" && d.readySubstate === "STAGED" : d.target !== "production";
        const expectedBranchGuard = target.name === "reborn-projets-test" && d.readyState === "ERROR" && d.gitSource.ref === head;
        if (valid && (d.readyState === "READY" || expectedBranchGuard)) { preview = d; break; }
      }
      assert(preview, "Aucun build de validation prêt pour le commit vérifié.");
      const events = await nextInstalledLogs(api, preview.id);
      // Reborn's deployment guard permits application builds only from the actual production branch.
      // The exact Git diff above keeps the installer, app and guard byte-for-byte identical.
      const branchGuard = preview.readyState === "ERROR";
      if (branchGuard) {
        assert(Array.isArray(events) && events.some(event => (event?.text ?? event?.payload?.text)?.trim() ===
          "Deployment refused: unexpected or missing VERCEL_GIT_COMMIT_REF."), "Échec de validation non attribué au contrôle Reborn.");
      }
      const proof = branchGuard ? null : readInstalledBuildLog(events, {
        projectId: target.remoteId, deploymentId: preview.id, commit: head,
      }, production ? "production" : "preview");
      if (activeProof) {
        assert(proof && proof.manifest.nodeVersion === activeProof.manifest.nodeVersion &&
          isDeepStrictEqual(proof.manifest.packages, activeProof.manifest.packages),
          "Les paquets du build Git diffèrent de ceux du déploiement actif.");
      }
      const still = await nextInstalledProduction(target, api);
      assert(still.deployment.id === current.deployment.id, "Déploiement actif modifié pendant la prévisualisation.");
      if (ref.protected) {
        const pulls = await request("/pulls?state=open&base=" + encodeURIComponent(productionBranch) + "&head=" + encodeURIComponent(project.link.org + ":" + branch));
        const pr = pulls[0] ?? await request("/pulls", "POST", { head: branch, base: productionBranch,
          title: "Relever les paquets installés par Vercel", body: "Le build transmet à Vigie un inventaire chiffré des paquets effectivement installés." });
        const state = await request("/pulls/" + pr.number);
        assert(state.head.sha === head && state.base.sha === base && state.mergeable_state === "clean", "PR en attente de validation.");
        const merged = await request("/pulls/" + pr.number + "/merge", "PUT", { sha: head, merge_method: "merge" });
        assert(merged.merged, "Fusion non confirmée.");
        console.log(JSON.stringify({ site: target.name, published: merged.sha, preview: preview.id, packages: proof?.manifest.packages.length }));
      } else {
        const promoted = await request("/git/refs/heads/" + encodeURIComponent(productionBranch), "PATCH", { sha: head, force: false });
        assert(promoted.object.sha === head, "Publication non confirmée.");
        console.log(JSON.stringify({ site: target.name, published: head, preview: preview.id, packages: proof?.manifest.packages.length }));
      }
    });
    return true;
  } catch (e) {
    const message = e instanceof ApiError || e instanceof Error && !["ZodError", "TypeError"].includes(e.name)
      ? e.message.split("\n")[0].slice(0, 180) : "Métadonnées de build non reconnues.";
    console.log(JSON.stringify({ site: target.name, error: message, ...(e instanceof ApiError ? { status: e.status } : {}) }));
    return false;
  }
}

async function main() {
  assert(prepare || phase === "publish" || phase === "publish-git", "Phase invalide.");
  assert(!gitStandard || selected === "3dquote", "Cette opération est réservée à 3dquote.");
  const targets = selected === "all" ? nextInstalledTargets : nextInstalledTargets.filter(target =>
    selected === "retry" ? targeted.includes(target.name) : target.name === selected);
  assert(targets.length > 0, "Projet hors périmètre.");
  const source = await readFile(new URL("./collect-installed-build-log.mjs", import.meta.url), "utf8");
  const results = await mapConcurrent([...targets], 3, target => install(target, source));
  console.log(`Vercel · ${results.filter(Boolean).length}/${results.length} opérations confirmées.`);
  if (results.some(result => !result)) process.exitCode = 1;
}
main().catch(() => { console.error("Installation du collecteur suspendue."); process.exitCode = 1; })
  .finally(() => postgresPool().end());
