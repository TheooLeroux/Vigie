import { ApiError } from "../api-error";
import type { PreviewRun } from "./preview-targets";

export type PreviewApi = (path: string, method?: "GET" | "POST", body?: unknown) => Promise<any>;
export type PreviewScope = { teamId: string; projectId: string; productionId: string; commit: string };
const deploymentId = /^dpl_[\w-]+$/;

export function vercelPreviewApi(token: string, teamId: string): PreviewApi {
  return async (path, method = "GET", body) => {
    const url = new URL(path, "https://api.vercel.com");
    url.searchParams.set("teamId", teamId);
    const response = await fetch(url, { method, redirect: "error", cache: "no-store", signal: AbortSignal.timeout(20_000),
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
    if (!response.ok) throw new ApiError(`L’API Vercel a répondu HTTP ${response.status}.`, response.status);
    return response.json();
  };
}

export async function confirmedSource(scope: PreviewScope, api: PreviewApi) {
  const { teamId, projectId, productionId, commit } = scope;
  if (!/^team_[\w-]+$/.test(teamId) || !/^prj_[\w-]+$/.test(projectId) || !deploymentId.test(productionId) || !/^[a-f0-9]{40}$/.test(commit))
    throw new ApiError("Identité du déploiement incomplète.", 409);
  const [project, base] = await Promise.all([api("/v9/projects/" + projectId), api("/v13/deployments/" + productionId)]);
  if (project.id !== projectId || project.accountId !== teamId || project.targets?.production?.id !== productionId)
    throw new ApiError("La production Vercel a changé. Actualisez le relevé.", 409);
  if (project.framework !== "nextjs" || project.rootDirectory || project.installCommand || project.buildCommand || project.outputDirectory || project.commandForIgnoringBuildStep)
    throw new ApiError("Cet essai nécessite un build Next.js standard à la racine du projet.", 409);
  const git = base.gitSource;
  if (base.id !== productionId || base.projectId !== projectId || base.target !== "production" || base.readyState !== "READY" ||
      git?.type !== "github" || !git.repoId || project.link?.type !== "github" || String(git.repoId) !== String(project.link.repoId) ||
      git.sha !== commit || base.meta?.githubCommitSha !== commit) throw new ApiError("Le commit ou le dépôt de la production ne correspond plus au relevé.", 409);
  return { name: project.name, repoId: git.repoId };
}

export async function submitPreview(scope: PreviewScope, source: Awaited<ReturnType<typeof confirmedSource>>, bundle: string, requestId: string, api: PreviewApi) {
  const preview = await api("/v13/deployments?forceNew=1", "POST", {
    project: scope.projectId, name: source.name, gitSource: { type: "github", repoId: source.repoId, ref: scope.commit, sha: scope.commit },
    projectSettings: {
      installCommand: 'test "$VERCEL_ENV" = preview && printf %s "$VIGIE_NPM_WORKER" | base64 -d | gzip -dc > /tmp/vigie-deps.cjs && node /tmp/vigie-deps.cjs',
      buildCommand: 'test "$VERCEL_ENV" = preview && node /tmp/vigie-deps.cjs build',
    },
    build: { env: { VIGIE_NPM_WORKER: bundle, VIGIE_SOURCE_SHA: scope.commit } },
    meta: { vigieBaseline: scope.productionId, vigieDependencyMode: "npm", vigieRequest: requestId },
  });
  if (!deploymentId.test(preview.id) || preview.id === scope.productionId) throw new ApiError("Création à confirmer auprès de Vercel.", 502);
  return String(preview.id);
}

export async function inspectPreview(scope: PreviewScope, run: PreviewRun, api: PreviewApi, http = fetch): Promise<PreviewRun> {
  const failed = (message: string): PreviewRun => ({ ...run, state: "failed", message });
  let id = run.previewId;
  if (!id) {
    const result = await api(`/v6/deployments?projectId=${scope.projectId}&meta-vigieRequest=${run.requestId}&limit=1`);
    if (!Array.isArray(result.deployments)) throw new ApiError("Liste des préproductions indisponible.", 502);
    id = result.deployments.find((d: any) => d.meta?.vigieRequest === run.requestId && d.projectId === scope.projectId)?.uid;
    if (!id) return Date.now() - Date.parse(run.startedAt) < 180_000 ? run : failed("Vercel ne retrouve aucun déploiement pour cet essai.");
  }
  if (!deploymentId.test(id) || id === scope.productionId) return failed("Identité du déploiement refusée.");
  const detail = await api("/v13/deployments/" + id);
  if (detail.id !== id || detail.projectId !== scope.projectId || ![null, "preview"].includes(detail.target) ||
      detail.gitSource?.sha !== run.commit || detail.meta?.vigieBaseline !== run.productionId || detail.meta?.vigieRequest !== run.requestId ||
      detail.meta?.vigieDependencyMode !== "npm") return failed("Vercel ne confirme pas l’identité de cette préproduction.");
  const next = { ...run, previewId: id };
  if (["CANCELED", "ERROR", "DELETED"].includes(detail.readyState)) return { ...next, state: "failed", message: `Construction Vercel arrêtée (${detail.readyState}).` };
  if (detail.readyState !== "READY") return { ...next, state: "building", message: "Construction en cours sur Vercel." };
  const [project, rows] = await Promise.all([api("/v9/projects/" + scope.projectId), api("/v3/deployments/" + id + "/events?limit=1000&direction=backward")]);
  if (project.id !== scope.projectId || project.accountId !== scope.teamId || project.targets?.production?.id !== run.productionId)
    return failed("La production a changé depuis le lancement. Un nouvel essai est nécessaire.");
  if (!Array.isArray(rows)) throw new ApiError("Journal de construction indisponible.", 502);
  const lines: string[] = rows.map(row => String(row.text ?? row.payload?.text ?? "").trim());
  const lockDigest = lines.find(line => /^VIGIE_NPM_LOCK [a-f0-9]{64}$/.test(line))?.split(" ")[1];
  if (!lockDigest || !lines.includes("VIGIE_NPM_OK")) return failed("Le build ne confirme pas le verrou npm après les tests.");
  if (!/^[a-z0-9-]+\.vercel\.app$/.test(detail.url)) return failed("Adresse de préproduction invalide.");
  const url = "https://" + detail.url;
  let page = "Page injoignable.";
  try {
    const response = await http(url, { redirect: "manual", signal: AbortSignal.timeout(12_000), cache: "no-store" });
    await response.body?.cancel();
    page = response.status === 200 ? "Page accessible." : `Accès à vérifier (HTTP ${response.status}).`;
  } catch { /* The build remains verifiable even when the page cannot be reached. */ }
  const changes = lines.flatMap(line => {
    const match = /^Vigie npm · (\S+) · (\S+) → (\S+)$/.exec(line);
    return match ? [{ name: match[1], from: match[2], to: match[3] }] : [];
  }).sort((a, b) => a.name.localeCompare(b.name));
  return { ...next, state: "ready", message: "Build et verrou npm vérifiés. " + page, url, lockDigest, changes };
}
