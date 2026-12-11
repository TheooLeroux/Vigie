import { parse } from "yaml";
import { validRange } from "semver";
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
        const owner = target.repository!.split("/")[0];
        const user = await githubRequest("/user", token).catch(() => undefined);
        const query = encodeURIComponent("hash:" + commit + " user:" + owner);
        const matches = await githubRequest("/search/commits?q=" + query + "&per_page=20", token).catch(() => undefined);
        const visibleAtCommit = Array.isArray(matches?.items) ? [...new Set(matches.items.filter((item: any) =>
          item.sha === commit && item.repository?.owner?.login?.toLowerCase() === owner.toLowerCase()).map((item: any) => item.repository.full_name))] : null;
        const ownerQuery = encodeURIComponent("user:" + owner + " in:name " + target.repository!.split("/")[1]);
        const byName = await githubRequest("/search/repositories?q=" + ownerQuery + "&per_page=20", token).catch(() => undefined);
        const metadata = await fetch("https://api.github.com/user", { headers: { Authorization: "Bearer " + token }, redirect: "error", signal: AbortSignal.timeout(15000) });
        const scopes = metadata.headers.get("x-oauth-scopes")?.split(",").map(s => s.trim());
        await metadata.body?.cancel();
        const ownerCredentials: Record<string,string> = JSON.parse(process.env.VIGIE_UPDATES_GITHUB_TOKENS || "{}");
        const alternate = Object.entries(ownerCredentials).find(([name,value]) => name.toLowerCase() === owner.toLowerCase() && value && value !== token)?.[1];
        const alternateOwnerRepoHttp = alternate ? await githubRequest(path,alternate).then(() => 200).catch(e => e instanceof GitHubAccessError ? e.githubStatus : null) : undefined;
        console.error(JSON.stringify({ project: detail.project.name, repository: target.repository, branch: target.branch, commit,
          authenticatedAs: user?.login, credentialKind: token.startsWith("github_pat_") ? "fine-grained" : token.startsWith("ghp_") ? "classic" : "other",
          classicRepoScope: scopes ? scopes.includes("repo") : undefined, visibleAtCommit, alternateOwnerRepoHttp,
          visibleByName: byName?.items?.map((item: any) => item.full_name),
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
      const scripts = manifest.scripts || {};
      if (process.env.VIGIE_BROWSER_TESTS === "true") {
        const active = detail.vercel?.find(v => v.id === target.remoteId && v.connectionId === target.connectionId)?.production;
        if (ids.length !== 1 || target.provider !== "vercel" || target.root || active?.commit !== commit || !active?.id)
          throw new Error("Un seul projet Vercel à la racine et un commit de production confirmé sont requis.");
        const { checkBrowserCandidate } = await import("./check-browser-candidate");
        const { observedBrowserInputs, browserCandidateBaseline, previewStatus } = await import("../src/lib/updates/preview-service");
        const key = {projectId, connectionId:target.connectionId, remoteId:target.remoteId};
        const observed = await observedBrowserInputs(key,commit,active.id);
        if (!observed) throw new Error("Hébergement · Version exacte de Node et empreintes du candidat absentes. Utilisez la mise à jour sur la fiche pour qualifier le constructeur.");
        const previous = await previewStatus(key);
        const baseline = browserCandidateBaseline(previous ?? undefined, {commit, productionId:active.id});
        await checkBrowserCandidate(target, commit, active.id, baseline, observed.node, previous?.state === "failed" ? observed : undefined);
        continue;
      }
      const buildFile = /^(?:node )((?:scripts\/)[\w-]+\.(?:mjs|cjs|js))$/.exec(scripts["vercel-build"] || "")?.[1];
      const buildCode = buildFile ? await content([target.root, buildFile].filter(Boolean).join("/")) : "";
      // React and its renderer are often installed as peers by a framework.
      // Show only version constraints, never arbitrary manifest values.
      const reactPeers = Object.fromEntries(["react", "react-dom"].map(name => {
        const numeric = (v: unknown) => typeof v === "string" && v.length < 150 && validRange(v) ? v : null;
        return [name, {dependency:numeric(manifest.dependencies?.[name]), development:numeric(manifest.devDependencies?.[name]),
          peer:numeric(manifest.peerDependencies?.[name]), override:numeric(manifest.overrides?.[name])}];
      }));
      const buildContext = {
        revisionInputs: [...new Set([...buildCode.matchAll(/process\.env\.([A-Z_]*(?:SHA|COMMIT|REVISION)[A-Z_]*)\b/g)].map(m => m[1]))],
        gitCommands: ["rev-parse","--show-toplevel","ls-files","archive","cat-file","ls-tree","show","checkout","clone","HEAD"].filter(word => buildCode.includes('"' + word + '"') || buildCode.includes("'" + word + "'")),
        gitRevision: /rev-parse/.test(buildCode), nestedVercel: /vercel/.test(buildCode) && /--local-config|\.vercel\/|vercel.*build/.test(buildCode),
        requiresVercel: /process\.env\.VERCEL\b/.test(buildCode)
      };
      const testChain = Object.fromEntries(Object.entries(scripts).filter(([k]) => k === "test" || k.startsWith("test:")).map(([k, v]) => {
        const commands = typeof v === "string" ? v.split(/&&|\|\|/).map(command => {
          const match = /^\s*(npm run (?:test:[\w-]+|build)|node (?:--test|scripts\/[\w.-]+)|vitest(?: run)?|playwright test|jest)\b/.exec(command);
          return match?.[1] || "autre";
        }) : [];
        return [k, commands];
      }));
      const workspaceDetails = [];
      const members = lock?.importers ? Object.keys(lock.importers).filter(n => n !== ".") : rootManifest.workspaces && target.root ? [target.root] : [];
      for (const member of members.slice(0, 12)) {
        if (!/^[\w.-]+(?:\/[\w.-]+)*$/.test(member) || member.split("/").includes("..")) continue;
        const pkg = JSON.parse(await content(member + "/package.json"));
        workspaceDetails.push({ member, name: pkg.name, scripts: Object.keys(pkg.scripts || {}), direct: Object.keys(pkg.dependencies || {}).length });
      }
      console.log(JSON.stringify({ project: detail.project.name, service: target.name, commit, root: target.root, scripts: Object.keys(manifest.scripts || {}),
        manager: manifest.packageManager, manifests: (await get(target.root)).filter((f: {name: string}) => ["pnpm-lock.yaml", "package-lock.json","Dockerfile","railpack.json"].includes(f.name)).map((f: {name:string}) => f.name),
        workspaces: rootManifest.workspaces, workspaceKeys: Object.keys(workspace || {}), members: workspace?.packages, reactPeers, buildContext, testChain, importers: lock && Object.keys(lock.importers || {}), workspaceDetails,
        projectFiles: [...files].filter(n => ["railway.toml", "railway.json", "railpack.json", ".railwayignore", "Dockerfile", ".npmrc", "vercel.json", "package-lock.json"].includes(n)), builder: target.builder }));
    } catch (e) { console.error(id, e instanceof Error ? e.message : "Sources non confirmées."); process.exitCode = 1; }
  }
}
main().catch(e => { console.error(e.message); process.exitCode = 1; }).finally(() => postgresPool().end());
