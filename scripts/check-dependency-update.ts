import { parseArgs } from "node:util";
import { createHash, randomUUID } from "node:crypto";
import { inspectProductionWordPress } from "../src/lib/updates/wordpress-production";
import { hostingInstallation } from "../src/lib/hosting-discovery";
import { vercelState, withVercelCredentials } from "../src/lib/vercel";
import { vercelPreviewApi } from "../src/lib/updates/preview-provider";
import { inspectArchive, recordArchive } from "../src/lib/updates/vercel-archive-source";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pnpmVersion } from "./pnpm-dependency-build";
import { z } from "zod";
import { postgresPool } from "../src/lib/storage";
import { readAutomaticControls } from "../src/lib/automatic-control-storage";
import { observedProjectDetail } from "../src/lib/project-observations";
import { productionTargetHeld } from "../src/lib/production-observation";
import { hostedDependencyPreflight } from "../src/lib/updates/preview-service";
import { railwayPnpmPreflight, readRailwayPnpmArchive } from "../src/lib/updates/railway-pnpm";
import { prepareUpdateTargets } from "../src/lib/updates/targets";
import { readSharedSource } from "../src/lib/updates/shared-lock-preflight";
import { saveSharedLock } from "../src/lib/updates/shared-lock";

async function main() {
  const { values } = parseArgs({ options: { target: { type: "string", multiple: true }, "read-railway-sources": { type: "boolean" } } });
  const ids = [...new Set(values.target ?? (process.env.VIGIE_PREFLIGHT_TARGETS ?? "").split(/\s+/).filter(Boolean))];
  if (process.env.VIGIE_UPDATES_ENABLED !== "1" || !ids.length) throw new Error("Indiquer au moins une cible --target de Vigie avec les mises à jour activées.");
  const controls = await readAutomaticControls(ids);
  for (const id of ids) {
    try {
      const control = controls.get(id);
      const remote = id.startsWith("vercel:") ? (await vercelState({ includeDisplayLabels: false })).projects.find(v => id === `vercel:${v.connectionId}:${v.id}` && !v.excluded) : undefined;
      const projectId = z.string().uuid().parse(id.startsWith("wordpress:")
        ? (await hostingInstallation(id.slice(10)))?.project?.id : remote?.projectId ?? (control && JSON.parse(control.identity)[1]));
      const detail = await observedProjectDetail(projectId, "live");
      const prepared = await prepareUpdateTargets(detail);
      const target = prepared.targets.find(t => t.id === id);
      const previous = prepared.qualify(controls).find(t => t.id === id)?.sharedLock;
      if (!target || target.unavailable || !target.configured || detail.project.lifecycle !== "active" ||
          productionTargetHeld(detail, target.provider, target.remoteId)) throw new Error(target?.unavailable || "Cible de production indisponible.");
      const q = control?.sourceQualification;
      if (previous || q?.sharedLock && ((target.provider === "railway" && q.lock === "pnpm-lock.yaml" && !target.root) ||
          (target.provider === "vercel" && q.lock === "package-lock.json" && target.root))) {
        const work = await mkdtemp(join(tmpdir(),"vigie-shared-check-"));
        try {
          const { profile, names } = await readSharedSource(target,previous?.commit ?? q!.commit,work);
          await saveSharedLock(target.id,profile);
          console.log(JSON.stringify({ project: detail.project.name, service: target.name, files: names.length, ...profile }));
        } finally { await rm(work,{recursive:true,force:true}); }
        continue;
      }
      if (remote?.production && !remote.production.commit) {
        const deploymentId = remote.production.id;
        const profile = await withVercelCredentials(remote.connectionId, (token, team) => inspectArchive(vercelPreviewApi(token, team), remote.id, deploymentId));
        await recordArchive(id, profile);
        console.log(JSON.stringify({ project: detail.project.name, deploymentId, archive: profile.kind, files: profile.count, tree: profile.tree }));
        if (profile.kind === "empty" || profile.kind === "html") continue;
        if (profile.kind !== "vite") throw new Error("Archive qualifiée, configuration de build à prendre en charge.");
      }
      if (target.mode === "wordpress") {
        const { plan, home } = await inspectProductionWordPress(target, randomUUID());
        console.log(JSON.stringify({ project: detail.project.name, service: target.name, home, wordpress: plan.wordpress.current, php: plan.php, plugins: plan.plugins.length, themes: plan.themes.length }));
      } else if (target.provider === "vercel") {
        const { manager, framework, scope } = await hostedDependencyPreflight({ projectId, connectionId: target.connectionId, remoteId: target.remoteId });
        console.log(JSON.stringify({ project: detail.project.name, service: target.name, manager, framework, ...(scope.commit.length === 64 ? { sourceTree: scope.commit } : { commit: scope.commit }), deploymentId: scope.productionId }));
      } else {
        if (!control) throw new Error("Récolte absente.");
        const { commit, deploymentId } = await railwayPnpmPreflight(target, control);
        let archive;
        if (values["read-railway-sources"]) {
          const work = await mkdtemp(join(tmpdir(), "vigie-read-pnpm-"));
          try {
            const { files } = await readRailwayPnpmArchive(target, commit, work);
            archive = { pnpm: pnpmVersion(JSON.parse(files.manifest), files.lock), lockSha256: createHash("sha256").update(files.lock).digest("hex") };
          } finally { await rm(work, { recursive: true, force: true }); }
        }
        console.log(JSON.stringify({ project: detail.project.name, service: target.name, manager: "pnpm", root: target.root, commit, deploymentId, archive }));
      }
    } catch (error) {
      console.error(JSON.stringify({ id, error: error instanceof Error ? error.message : String(error) }));
      process.exitCode = 1;
    }
  }
}
main().catch(error => { console.error(error.message); process.exitCode = 1; })
  .finally(async () => { if (process.env.DATABASE_URL) await postgresPool().end(); });
