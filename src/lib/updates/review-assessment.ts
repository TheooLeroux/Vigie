import { valid, gt } from "semver";
import { automaticControlFresh, controlSource, type AutomaticControl } from "../automatic-control-state";
import { productionTargetHeld } from "../production-observation";
import type { ProjectObservationDetail } from "../types";
import { ApiError } from "../http";
import { assessCatalog } from "./dependency-assessment";
import { readRailwayPostgresBranch, readRailwayPostgresImage } from "./image-registry";
import { directInventory } from "./node-monitor";
import { npmDirectVersions } from "./npm-maintenance";
import { repairReasons } from "./project-repair";
import type { UpdateResult, UpdateRun, UpdateTarget } from "./types";
import { readVercelSources } from "./vercel-source-monitor";
import { runProductionWordPress } from "./wordpress-production";

type ReviewKind = NonNullable<UpdateResult["review"]>["kind"];
const postgres = /^ghcr\.io\/railwayapp-templates\/postgres-ssl:(\d{2})$/;

// This list is never used for installation eligibility. Require an observation
// of the *active* service, even when only reporting an inventory or a blocker.
export function reviewKind(target: UpdateTarget, detail: ProjectObservationDetail, control?: AutomaticControl | null): ReviewKind | undefined {
  if (!target.unavailable || !target.configured || detail.project.lifecycle !== "active" || target.projectId !== detail.project.id ||
      productionTargetHeld(detail, target.provider, target.remoteId) || !control || control.targetId !== target.id ||
      !automaticControlFresh(control) || control.identity !== controlSource(target, detail)?.identity) return;
  const sc = control.securityCoverage;
  if (!sc) return;
  if (target.mode === "wordpress" && target.provider === "o2switch" && target.sourceBlock === repairReasons.backup &&
      sc.scope === "wordpress") return "wordpress";
  if (target.mode === "image" && target.provider === "railway" && postgres.test(target.image ?? "") &&
      sc.scope === "image" && sc.inventory?.length) return "postgres";
  if (target.provider !== "vercel" && target.provider !== "railway") return;
  if (sc.scope === "sources" && sc.filesRead?.length && (sc.staticSite || !sc.packages)) return "sources";
  if (target.mode === "git" && (sc.directVersions || sc.workspaceLock?.direct.length ||
      (target.provider === "vercel" && sc.source === "vercel" && sc.scope === "sources" && sc.inventory?.length))) return "catalog";
}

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
    if (!direct && sc.source === "vercel" && sc.scope === "sources" && source.deploymentId && sc.deploymentId === source.deploymentId) {
      const { files } = await io.files(target, source.deploymentId, undefined, true);
      const raw = files.find(f => f.path === "package.json")?.content;
      const lock = files.find(f => f.path === "package-lock.json" || f.path === "npm-shrinkwrap.json");
      if (raw && lock) {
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
      await io.catalog(result, direct, node, source.deploymentId, true, undefined, limits);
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
  result.preflightOnly = true;
  result.stage = "completed";
}
