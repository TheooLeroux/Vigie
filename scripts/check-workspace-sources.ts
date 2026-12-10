import { parse } from "yaml";
import { standaloneWorkspace, recordStandalonePnpm } from "../src/lib/updates/standalone-pnpm";
import { z } from "zod";
import { readAutomaticControls } from "../src/lib/automatic-control-storage";
import { observedProjectDetail } from "../src/lib/project-observations";
import { controlSource } from "../src/lib/automatic-control-state";
import { productionTargetHeld } from "../src/lib/production-observation";
import { postgresPool } from "../src/lib/storage";
import { githubRequest, githubUpdateToken, repositoryAllowed } from "../src/lib/updates/github";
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
      const root = await get("").catch(() => { throw new Error("Racine du dépôt illisible au commit de production."); });
      const files = new Set(root.map((f: {name: string}) => f.name));
      const content = async (path: string) => {
        const f = await get(path);
        if (f.type !== "file" || f.encoding !== "base64") throw new Error("Fichier illisible.");
        return Buffer.from(f.content, "base64").toString("utf8");
      };
      const manifestPath = (target.root ? target.root + "/" : "") + "package.json";
      const manifest = JSON.parse(await content(manifestPath).catch(() => { throw new Error("Manifeste illisible au commit de production : " + manifestPath); }));
      const lock = files.has("pnpm-lock.yaml") ? parse(await content("pnpm-lock.yaml")) : null;
      const raw = files.has("pnpm-workspace.yaml") ? await content("pnpm-workspace.yaml") : undefined;
      const workspace = raw && parse(raw);
      const workspaceHash = raw && !target.root && target.provider === "vercel" && standaloneWorkspace(raw, manifest, lock);
      if (workspaceHash) await recordStandalonePnpm(id, { commit, workspaceHash });
      console.log(JSON.stringify({ project: detail.project.name, service: target.name, commit, root: target.root, scripts: Object.keys(manifest.scripts || {}),
        manager: manifest.packageManager, manifests: (await get(target.root)).filter((f: {name: string}) => ["pnpm-lock.yaml", "package-lock.json","Dockerfile","railpack.json"].includes(f.name)).map((f: {name:string}) => f.name),
        workspaces: manifest.workspaces, workspaceKeys: Object.keys(workspace || {}), members: workspace?.packages, importers: lock && Object.keys(lock.importers || {}) }));
    } catch (e) { console.error(id, e instanceof Error ? e.message : "Sources non confirmées."); process.exitCode = 1; }
  }
}
main().catch(e => { console.error(e.message); process.exitCode = 1; }).finally(() => postgresPool().end());
