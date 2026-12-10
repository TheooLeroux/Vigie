import { z } from "zod";
import { ApiError } from "../src/lib/http";
import { claimHostingObservation, hostingStorage, readCatalogReports } from "../src/lib/hosting-storage";
import { postgresPool } from "../src/lib/storage";
import { withVercelCredentials } from "../src/lib/vercel";
import { readInstalledFromProduction } from "../src/lib/updates/vercel-installed-proof";
import {
  installedDeployment, installedReportKey, matchesInstalledDeployment, vigieInstalledTarget, type InstalledReport,
} from "../src/lib/vercel-installed-packages";

const target = vigieInstalledTarget;
const deploymentId = installedDeployment.shape.deploymentId;
const projectSchema = z.object({
  id: z.literal(target.remoteId),
  link: z.object({ type: z.literal("github"), org: z.string(), repo: z.string() }),
  targets: z.object({ production: z.object({ id: deploymentId }) }),
});
const deploymentSchema = z.object({
  id: deploymentId, projectId: z.literal(target.remoteId), target: z.literal("production"), readyState: z.literal("READY"),
  gitSource: z.object({ sha: installedDeployment.shape.commit }).optional(),
  meta: z.object({ githubCommitSha: installedDeployment.shape.commit.optional(), gitDirty: z.string().optional() }).optional(),
});

async function activeProduction(connectionId: string) {
  return withVercelCredentials(connectionId, async (token, teamId) => {
    async function read(path: string) {
      const url = new URL(path, "https://api.vercel.com");
      url.searchParams.set("teamId", teamId);
      const response = await fetch(url, { headers: { Authorization: "Bearer " + token }, redirect: "error", signal: AbortSignal.timeout(10_000) });
      if (!response.ok) throw new ApiError("Déploiement Vercel non vérifiable.", response.status);
      return response.json();
    }
    const project = projectSchema.parse(await read("/v9/projects/" + target.remoteId));
    const activeId = project.targets.production.id;
    const active = deploymentSchema.parse(await read("/v13/deployments/" + activeId));
    const repo = project.link.org + "/" + project.link.repo;
    const commit = active.gitSource?.sha ?? active.meta?.githubCommitSha;
    if (repo.toLowerCase() !== target.repository.toLowerCase() || active.id !== activeId || active.meta?.gitDirty === "true" || !commit) {
      throw new Error("Sources du déploiement actif non attestées.");
    }
    return { projectId: active.projectId, deploymentId: active.id, commit };
  });
}

async function main() {
  const db = await hostingStorage();
  const links = await db.prepare(`SELECT v.connection_id FROM vercel_projects v JOIN projects p ON p.id=v.project_id
    WHERE p.workspace='live' AND p.id=? AND v.remote_id=? AND v.missing_since IS NULL`).all(target.projectId, target.remoteId) as { connection_id: string }[];
  if (links.length !== 1) throw new Error("Rattachement Vercel de Vigie ambigu.");
  const [{ connection_id }] = links;
  const current = await activeProduction(connection_id);
  const release = await claimHostingObservation(installedReportKey, 90_000);
  if (!release) return;
  try {
    const previous = (await readCatalogReports<InstalledReport>([installedReportKey])).get(installedReportKey);
    if (previous && matchesInstalledDeployment(previous.manifest, current)) return;
    if (previous?.manifest.commit === current.commit) {
      const { projectId, deploymentId, commit } = previous.manifest;
      try {
        await readInstalledFromProduction({ projectId, deploymentId, commit });
        throw new Error("La production a accepté un inventaire d’un ancien déploiement.");
      } catch (error) {
        if (!(error instanceof ApiError) || error.status !== 409) throw error;
      }
      console.log(`Vigie · ancien relevé rejeté sur le même commit (HTTP 409) · ${deploymentId} → ${current.deploymentId}.`);
    }
    const { manifest, digest } = await readInstalledFromProduction(current);
    if (!matchesInstalledDeployment(await activeProduction(connection_id), current)) {
      throw new Error("La production Vercel a changé pendant le contrôle.");
    }
    const report: InstalledReport = { manifest, digest, checkedAt: new Date().toISOString(), runId: process.env.GITHUB_RUN_ID ?? null };
    await db.prepare(`INSERT INTO wordpress_catalog(cache_key,data,expires_at) VALUES(?,?,?)
      ON CONFLICT(cache_key) DO UPDATE SET data=excluded.data,expires_at=excluded.expires_at`).run(
      installedReportKey, JSON.stringify(report), new Date(Date.now() + 365 * 24 * 60 * 60_000).toISOString(),
    );
    console.log(`Vigie · ${manifest.packages.length} couples nom/version vérifiés sur ${manifest.installedCount} paquets installés · ${manifest.deploymentId}.`);
  } finally { await release(); }
}

main().catch(error => {
  const status = error instanceof ApiError ? ` (HTTP ${error.status})` : "";
  console.error(`L’inventaire npm de Vigie n’a pas pu être confirmé${status}.`);
  process.exitCode = 1;
}).finally(() => postgresPool().end());
