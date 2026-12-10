import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { ApiError } from "../src/lib/http";
import { postgresPool } from "../src/lib/storage";
import { githubRequest, githubUpdateToken, repositoryAllowed } from "../src/lib/updates/github";
import { mapConcurrent } from "../src/lib/updates/planning";
import { readInstalledBuildLog } from "../src/lib/updates/vercel-installed-build-log";
import { nextInstalledApi, nextInstalledDeployment, nextInstalledLogs, nextInstalledProduction } from "../src/lib/updates/vercel-installed-fleet";
import { installedDeployment } from "../src/lib/vercel-installed-packages";
import { nextInstalledTargets, type NextInstalledTarget } from "../src/lib/vercel-installed-targets";

const branch = "vigie/installed-build-v2";
const collector = "scripts/collect-installed-build-log.mjs";
const phase = process.env.VIGIE_INSTALLED_PHASE;
const selected = process.env.VIGIE_INSTALLED_SELECTION?.trim() || "all";
const blob = (raw: string) => createHash("sha1").update("blob " + Buffer.byteLength(raw) + "\0").update(raw).digest("hex");
function assert(condition: unknown, reason: string): asserts condition { if (!condition) throw new Error(reason); }
const sha = installedDeployment.shape.commit;

async function install(target: NextInstalledTarget, source: string) {
  try {
    await nextInstalledApi(target, async api => {
      const current = await nextInstalledProduction(target, api);
      const project = current.project;
      const actual = current.deployment.projectSettings;
      assert(!project.rootDirectory && !actual?.rootDirectory, "Racine de build Vercel inattendue.");
      if (target.name === "3dquote") {
        if (phase === "prepare") {
          console.log(JSON.stringify({ site: target.name, mode: "déploiement personnalisé conservé", deployment: current.deployment.id }));
          return;
        }
        try {
          const covered = readInstalledBuildLog(await nextInstalledLogs(api, current.deployment.id), current.expected, "production");
          console.log(JSON.stringify({ site: target.name, deployed: current.deployment.id, packages: covered.manifest.packages.length }));
          return;
        } catch (error) {
          if (!(error instanceof ApiError) || error.status !== 404) throw error;
        }
        const install = actual?.installCommand, build = actual?.buildCommand;
        assert(install === 'test "$VERCEL_ENV" = production && printf %s "$VIGIE_NPM_WORKER" | base64 -d | gzip -dc > /tmp/vigie-deps.cjs && node /tmp/vigie-deps.cjs' &&
          build === 'test "$VERCEL_ENV" = production && node /tmp/vigie-deps.cjs build', "Commandes spécifiques de 3dquote différentes du déploiement vérifié.");
        const revision = sha.parse(process.env.GITHUB_SHA);
        const checksum = createHash("sha256").update(source).digest("hex");
        const url = "https://raw.githubusercontent.com/TheooLeroux/Vigie/" + revision + "/" + collector;
        const wrapped = [
          'collector=$(mktemp --suffix=.mjs)',
          'curl --fail --silent --show-error --max-time 15 ' + url + ' -o "$collector"',
          'printf "%s  %s\\n" ' + checksum + ' "$collector" | sha256sum --check --status',
          'node "$collector"',
          build,
        ].join(" && ");
        const published = await api("/v13/deployments?forceNew=1", "POST", {
          name: project.name, project: target.remoteId, deploymentId: current.deployment.id, target: "production",
          withLatestCommit: false, projectSettings: { ...actual, framework: "nextjs", installCommand: install, buildCommand: wrapped },
        });
        console.log(JSON.stringify({ site: target.name, deployment: published.id, original: current.deployment.id, commit: current.expected.commit }));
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
      const raw = Buffer.from(file.content, "base64").toString("utf8");
      assert(blob(raw) === file.sha, "Manifeste Git incohérent.");
      const command = actual?.buildCommand ?? project.buildCommand;
      const script = command ? /^(?:npm|pnpm) run ([\w:-]+)$/.exec(command)?.[1] : "build";
      assert(script, "Commande de build Vercel non reconnue.");
      const original = JSON.parse(raw).scripts?.[script];
      const wrapped = `node ${collector} && (${original})`;
      assert(typeof original === "string" && original.trim() && !original.includes(collector), "Build déjà instrumenté ou commande absente.");
      const matches = [...raw.matchAll(/("([\w:-]+)"\s*:\s*)("(?:\\.|[^"\\])*")/g)].filter(m => m[2] === script && JSON.parse(m[3]) === original);
      assert(matches.length === 1, "Script npm de build ambigu.");
      const match = matches[0], offset = match.index! + match[1].length;
      const packageJson = raw.slice(0, offset) + JSON.stringify(wrapped) + raw.slice(offset + match[3].length);
      assert(JSON.parse(packageJson).scripts[script] === wrapped, "Mutation inattendue du manifeste.");
      assert(!await optional("/contents/" + collector + "?ref=" + base), "Un autre collecteur occupe déjà le chemin.");
      const files = [["package.json", packageJson], [collector, source]];
      let head = existing?.object.sha;
      if (!head) {
        assert(phase === "prepare", "Branche de prévisualisation absente.");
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
      if (phase === "prepare") {
        console.log(JSON.stringify({ site: target.name, previewCommit: head, base, repo: target.repository }));
        return;
      }
      const listed = await api("/v6/deployments?projectId=" + target.remoteId + "&meta-githubCommitSha=" + head + "&limit=10");
      let preview;
      for (const candidate of listed.deployments ?? []) {
        const d = await nextInstalledDeployment(target, api, candidate.uid);
        if (d.gitSource.sha === head && d.target !== "production" && d.readyState === "READY") { preview = d; break; }
      }
      assert(preview, "Aucun build Preview prêt pour le commit vérifié.");
      const proof = readInstalledBuildLog(await nextInstalledLogs(api, preview.id), {
        projectId: target.remoteId, deploymentId: preview.id, commit: head,
      }, "preview");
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
        console.log(JSON.stringify({ site: target.name, published: merged.sha, preview: preview.id, packages: proof.manifest.packages.length }));
      } else {
        const promoted = await request("/git/refs/heads/" + encodeURIComponent(productionBranch), "PATCH", { sha: head, force: false });
        assert(promoted.object.sha === head, "Publication non confirmée.");
        console.log(JSON.stringify({ site: target.name, published: head, preview: preview.id, packages: proof.manifest.packages.length }));
      }
    });
    return true;
  } catch (e) {
    const message = e instanceof ApiError || e instanceof Error && !["ZodError", "TypeError"].includes(e.name)
      ? e.message.split("\n")[0].slice(0, 180) : "Métadonnées de build non reconnues.";
    console.log(JSON.stringify({ site: target.name, error: message }));
    return false;
  }
}

async function main() {
  assert(phase === "prepare" || phase === "publish", "Phase invalide.");
  const targets = selected === "all" ? nextInstalledTargets : nextInstalledTargets.filter(target => target.name === selected);
  assert(targets.length > 0, "Projet hors périmètre.");
  const source = await readFile(new URL("./collect-installed-build-log.mjs", import.meta.url), "utf8");
  const results = await mapConcurrent([...targets], 3, target => install(target, source));
  console.log(`Vercel · ${results.filter(Boolean).length}/${results.length} opérations confirmées.`);
  if (results.some(result => !result)) process.exitCode = 1;
}
main().catch(() => { console.error("Installation du collecteur suspendue."); process.exitCode = 1; })
  .finally(() => postgresPool().end());
