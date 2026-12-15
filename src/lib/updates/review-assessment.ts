import { valid, gt } from "semver";
import { controlSource, type AutomaticControl } from "../automatic-control-state";
import type { ProjectObservationDetail } from "../types";
import { ApiError } from "../http";
import { assessCatalog, workerCatalog } from "./dependency-assessment";
import { readRailwayPostgresBranch, readRailwayPostgresImage } from "./image-registry";
import { directInventory } from "./node-monitor";
import { npmDirectVersions } from "./npm-maintenance";
import { postgres, reviewKind } from "./review-eligibility";
export { reviewKind } from "./review-eligibility";
import type { UpdateResult, UpdateRun, UpdateTarget } from "./types";
import { readVercelSources } from "./vercel-source-monitor";
import { runProductionWordPress } from "./wordpress-production";
import { directOffers, isolatedReviews } from "./isolated-review";
import { recoveryReview } from "./recovery-review";

const readers = { postgres: readRailwayPostgresBranch, active: readRailwayPostgresImage, files: readVercelSources,
  wordpress: runProductionWordPress, catalog: assessCatalog };

export async function reviewBlockedService(run: UpdateRun, target: UpdateTarget, result: UpdateResult, detail: ProjectObservationDetail,
  control: AutomaticControl | undefined, dependencies: Partial<typeof readers> = {}) {
  const io = { ...readers, ...dependencies };
  const kind = reviewKind(target, detail, control);
  const source = controlSource(target, detail);
  if (run.purpose !== "assessment" || !run.reviewOnlyIds?.includes(target.id) || !kind || !control?.securityCoverage ||
      !source || run.assessmentSources?.[target.id] !== source.identity || result.targetId !== target.id ||
      target.projectId !== run.projectId) throw new ApiError("Production ou périmètre du bilan modifié. Actualisez le relevé.", 409);

  const sc = control.securityCoverage;
  const offers: string[] = [];
  result.review = { kind, blocker: target.unavailable!, offers };
  if (kind === "wordpress") {
    // Use the ordinary live inspection and candidate checks, but never a backup,
    // update, restore, or a result usable as permission for installation.
    const inspection: UpdateResult = { targetId: target.id, name: target.name, stage: "checking", message: "", warnings: [] };
    await io.wordpress(target, inspection, run.id, true, async () => {});
    if (!inspection.assessment || inspection.stage !== "completed" || inspection.backup || inspection.deploymentId)
      throw new ApiError("Inspection WordPress non confirmée.", 409);
    result.checks = inspection.checks;
    result.warnings.push(...inspection.warnings);
    offers.push(...inspection.assessment.changes);
    result.message = `WordPress · ${offers.length} changement(s) retenu(s) par l’inspection. Installation suspendue jusqu’à validation de la sauvegarde.`;
  } else if (kind === "postgres") {
    const major = postgres.exec(target.image!)![1], digest = source.image?.split("@")[1];
    if (!digest || !source.image?.startsWith("ghcr.io/railwayapp-templates/postgres-ssl@"))
      throw new ApiError("Image PostgreSQL active non confirmée.", 409);
    const [active, latest] = await Promise.all([io.active(digest), io.postgres(major)]);
    if (!sc.inventory?.some(p => p.name === "postgresql-" + major && p.version === active.version) ||
        !active.version.startsWith(major + ".") || !latest.version.startsWith(major + "."))
      throw new ApiError("Version PostgreSQL différente de l’inventaire actif.", 409);
    if (gt(latest.version + ".0", active.version + ".0")) offers.push(`PostgreSQL ${active.version} → ${latest.version}`);
    const same = active.build === latest.build;
    result.message = `PostgreSQL · Image active ${active.build}, branche ${major} du registre ${latest.build}. ${same ? "Même version du serveur." : "Écart à examiner."} Sauvegarde et restauration à qualifier avant tout remplacement.`;
  } else if (kind === "sources") {
    const site = sc.staticSite;
    if (site && (!control.sourceDigest || !site.verifiedFiles?.length)) throw new ApiError("Fichiers publiés non confirmés.", 409);
    offers.push(...control.updates);
    result.message = site
      ? `Site statique · ${site.verifiedFiles!.length} fichier(s) vérifié(s), ${sc.packages} bibliothèque(s) identifiée(s), ${offers.length} piste(s) à tester. Chargements dynamiques hors contrôle.`
      : `${sc.filesRead!.length} fichier(s) examinés. Aucune dépendance versionnée identifiée pour une mise à jour automatique.`;
    result.warnings.push(...site?.resourceWarnings || []);
  } else {
    const remote = detail.vercel?.find(v => v.id === target.remoteId && v.connectionId === target.connectionId);
    const prod = remote?.production;
    let direct = sc.directVersions;
    let lockName = control.sourceQualification?.lock;
    if (!direct && sc.source === "vercel" && sc.scope === "sources" && source.deploymentId && sc.deploymentId === source.deploymentId) {
      const { files } = await io.files(target, source.deploymentId, undefined, true);
      const raw = files.find(f => f.path === "package.json")?.content;
      const lock = files.find(f => f.path === "package-lock.json" || f.path === "npm-shrinkwrap.json");
      if (raw && lock) {
        lockName = lock.path;
        const manifest = JSON.parse(raw);
        direct = directInventory(manifest, lock.path, lock.content, npmDirectVersions(manifest, lock.content), sc.inventory ?? []);
      }
    }
    const node = prod?.nodeRelease?.latestVersion;
    if (direct && source.deploymentId && node && valid(node) && prod?.nodeBranch === node.split(".")[0] + ".x") {
      const limits: Record<string, string> = {};
      if (direct.zod?.startsWith("3.") && target.sourceBlock?.includes("Zod 4") && target.sourceBlock.includes("errorMap")) {
        limits.zod = "^3";
        result.warnings.push("Zod limité à la branche 3 en raison de l’incompatibilité du formulaire. Les alertes résiduelles restent à traiter.");
      }
      const manager = sc.vercelBuild?.manager ?? (lockName === "pnpm-lock.yaml" ? "pnpm" :
        lockName === "package-lock.json" || lockName === "npm-shrinkwrap.json" ? "npm" : undefined);
      await io.catalog(result, direct, node, source.deploymentId, true, undefined, limits,
        manager && workerCatalog({ manager, inventory:sc.lockVersions ?? sc.inventory }));
      offers.push(...result.catalogSelection?.changes || []);
    } else if (sc.workspaceLock?.direct.length) {
      const shared = sc.workspaceLock;
      offers.push(...shared.direct.map(p => `${p.name} · ${p.version} (version du workspace)`));
      result.message = `Verrou partagé · ${shared.direct.length} dépendance(s) directe(s) et ${shared.packages.length} version(s) rattachées au service. Sélection isolée non vérifiée.`;
    } else if (direct) {
      offers.push(...control.updates);
      result.message = `${Object.keys(direct).length} dépendances directes identifiées, ${offers.length} écart(s) de catalogue. Environnement de construction à confirmer avant de sélectionner une combinaison.`;
    } else throw new ApiError("Versions directes du verrou non confirmées. La sélection est suspendue.", 409);
  }
  if (process.env.VIGIE_ISOLATED_REVIEWS === "1" && process.env.VIGIE_UPDATE_EXPECT_PURPOSE === "assessment") {
    if (kind === "wordpress" || kind === "postgres") {
      const active = detail.railway?.find(p=>p.connectionId===target.connectionId)?.services
        .find(s=>s.id===target.remoteId && s.environmentId===target.environmentId)?.activeDeployments;
      result.review.trials = await recoveryReview(target, source.image, active?.length === 1 ? active[0].id : undefined);
    } else if (source.commit && source.deploymentId) {
      const branch = detail.vercel?.find(v => v.id === target.remoteId && v.connectionId === target.connectionId)?.production?.nodeBranch;
      const catalog = result.catalogSelection;
      const independent = directOffers(target.name,control.updates,sc.directVersions ?? {});
      // A types rollback is a separate hypothesis. Never send that downgrade
      // into the ordinary trials; they can still test the other offers.
      const changes = catalog?.lock?.partial ? [] :
        catalog?.lock?.manual && catalog.changes.some(c=>c.startsWith("@types/node · ")) ? independent :
        catalog?.lock && catalog.lock.status!=="resolved" ? [] : catalog?.changes ?? independent;
      const trials = await isolatedReviews(target, source.commit, source.deploymentId, branch ?? undefined, changes,result.review);
      if (trials.length) {
        result.review.trials = trials;
        if (result.review.decision) result.message=result.message
          .replace("avant de sélectionner une combinaison.","avant publication.")
          .replace("changement(s) à tester.","changement(s) proposé(s) par le catalogue.");
        result.message = result.message.replace(" Aucune compilation lancée.", "").replace(" Sélection isolée non vérifiée.", "");
      }
    }
  }
  result.preflightOnly = true;
  result.stage = "completed";
}
