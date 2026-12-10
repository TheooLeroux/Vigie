import { parse } from "yaml";
import { readFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { downloadGitArchive, extractArchive } from "../src/lib/updates/executor";
import { standaloneWorkspace, recordStandalonePnpm } from "../src/lib/updates/standalone-pnpm";
import { z } from "zod";
import { readAutomaticControls } from "../src/lib/automatic-control-storage";
import { observedProjectDetail } from "../src/lib/project-observations";
import { controlSource } from "../src/lib/automatic-control-state";
import { productionTargetHeld } from "../src/lib/production-observation";
import { postgresPool } from "../src/lib/storage";
import { githubRequest, githubUpdateToken, repositoryAllowed, GitHubAccessError } from "../src/lib/updates/github";
import { prepareUpdateTargets } from "../src/lib/updates/targets";

async function main() {
  const ids = (process.env.VIGIE_PREFLIGHT_TARGETS ?? "").trim().split(/\s+/);
  const controls = await readAutomaticControls(ids);
  for (const id of ids) {
    try {
      const control = controls.get(id);
      if (!control) throw new Error("Récolte absente.");
      const projectId = z.string().uuid().parse(JSON.parse(control.identity)[1]);
      const detail = await observedProjectDetail(projectId, "live");
      const target = (await prepareUpdateTargets(detail)).targets.find(t => t.id === id);
      if (!target || target.mode !== "git" || !target.configured || !target.repository || detail.project.lifecycle !== "active" ||
          productionTargetHeld(detail, target.provider, target.remoteId) || (!repositoryAllowed(target.repository) && !(process.env.VIGIE_DEPENDENCY_READ_REPOSITORIES || "").split(/[,\s]+/).includes(target.repository))) throw new Error("Dépôt ou service hors du périmètre de lecture.");
      const commit = controlSource(target, detail)?.commit;
      if (!commit || !/^[a-f0-9]{40}$/.test(commit)) throw new Error("Commit de production absent.");
      const token = githubUpdateToken(target.repository);
      const get = (path: string) => githubRequest("/repos/" + target.repository + "/contents/" + path + "?ref=" + commit, token);
      const root = await get("").catch(async error => {
        if (!(error instanceof GitHubAccessError)) throw error;
        const path = "/repos/" + target.repository;
        const status = (suffix: string) => githubRequest(path + suffix, token).then(() => 200).catch(e => {
          if (e instanceof GitHubAccessError) return e.githubStatus;
          throw e;
        });
        console.error(JSON.stringify({ project: detail.project.name, repository: target.repository, branch: target.branch, commit,
          repositoryHttp: await status(""), commitHttp: await status("/commits/" + commit),
          branchHttp: target.branch ? await status("/branches/" + encodeURIComponent(target.branch)) : null, contentsHttp: error.githubStatus }));
        throw error;
      });
      const files = new Set<string>(root.map((f: {name: string}) => f.name));
      const content = async (path: string) => {
        const f = await get(path);
        if (f.type !== "file" || f.encoding !== "base64") throw new Error("Fichier illisible.");
        return Buffer.from(f.content, "base64").toString("utf8");
      };
      const entries = (await get(target.root)).map((f: {name: string}) => f.name);
      if (!entries.includes("package.json")) { console.log(JSON.stringify({ project: detail.project.name, service: target.name, commit, root: target.root, manifests: entries.filter((f: string) => /^(?:Dockerfile|requirements\.txt|pyproject\.toml|go\.mod|composer\.json)$/.test(f)), scripts: entries.filter((f: string) => /\.(?:sh|py|js|ts)$/.test(f)) })); continue; }
      const manifestPath = (target.root ? target.root + "/" : "") + "package.json";
      const manifest = JSON.parse(await content(manifestPath).catch(() => { throw new Error("Manifeste illisible au commit de production : " + manifestPath); }));
      const lock = files.has("pnpm-lock.yaml") ? parse(await content("pnpm-lock.yaml")) : null;
      const raw = files.has("pnpm-workspace.yaml") ? await content("pnpm-workspace.yaml") : undefined;
      const workspace = raw && parse(raw);
      const workspaceHash = raw && !target.root && target.provider === "vercel" && standaloneWorkspace(raw, manifest, lock);
      if (workspaceHash) await recordStandalonePnpm(id, { commit, workspaceHash });
      const rootManifest = files.has("package.json") ? JSON.parse(await content("package.json")) : {};
      if (control.sourceQualification?.sharedLock && (workspace?.packages || rootManifest.workspaces)) {
        const tmp = await mkdtemp(join(tmpdir(), "vigie-workspace-"));
        try {
          const zip = join(tmp, "source.zip"), dir = join(tmp, "source");
          await downloadGitArchive(target.repository, commit, zip);
          const names = await extractArchive(zip, dir, true);
          const lockName = lock ? "pnpm-lock.yaml" : "package-lock.json";
          const locked = lock || JSON.parse(await readFile(join(dir, lockName), "utf8"));
          const roots = lock ? Object.keys(locked.importers) : Object.keys(locked.packages).filter(k => k && !k.split("/").includes("node_modules"));
          const manifests = [];
          for (const root of roots.filter(k => k !== ".")) {
            const pkg = JSON.parse(await readFile(join(dir, root, "package.json"), "utf8"));
            manifests.push({root, name:pkg.name, scripts:Object.keys(pkg.scripts || {}), local:Object.entries({...pkg.dependencies,...pkg.devDependencies}).filter(([,v])=>/^(workspace:|link:|file:)/.test(String(v))).map(([k])=>k)});
          }
          console.log(JSON.stringify({ project: detail.project.name, files: names.length, manifests, manager: rootManifest.packageManager, engines: rootManifest.engines, rootScripts:Object.keys(rootManifest.scripts || {}) }));
        } finally { await rm(tmp, { recursive: true, force: true }); }
      }
      const workspaceDetails = [];
      const members = lock?.importers ? Object.keys(lock.importers).filter(n => n !== ".") : rootManifest.workspaces && target.root ? [target.root] : [];
      for (const member of members.slice(0, 12)) {
        if (!/^[\w.-]+(?:\/[\w.-]+)*$/.test(member) || member.split("/").includes("..")) continue;
        const pkg = JSON.parse(await content(member + "/package.json"));
        workspaceDetails.push({ member, name: pkg.name, scripts: Object.keys(pkg.scripts || {}), direct: Object.keys(pkg.dependencies || {}).length });
      }
      console.log(JSON.stringify({ project: detail.project.name, service: target.name, commit, root: target.root, scripts: Object.keys(manifest.scripts || {}),
        manager: manifest.packageManager, manifests: (await get(target.root)).filter((f: {name: string}) => ["pnpm-lock.yaml", "package-lock.json","Dockerfile","railpack.json"].includes(f.name)).map((f: {name:string}) => f.name),
        workspaces: rootManifest.workspaces, workspaceKeys: Object.keys(workspace || {}), members: workspace?.packages, importers: lock && Object.keys(lock.importers || {}), workspaceDetails,
        projectFiles: [...files].filter(n => ["railway.toml", "railway.json", "railpack.json", ".railwayignore", "Dockerfile", ".npmrc", "vercel.json", "package-lock.json"].includes(n)), builder: target.builder }));
    } catch (e) { console.error(id, e instanceof Error ? e.message : "Sources non confirmées."); process.exitCode = 1; }
  }
}
main().catch(e => { console.error(e.message); process.exitCode = 1; }).finally(() => postgresPool().end());
