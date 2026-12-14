import { automaticControlFresh, controlSource, type AutomaticControl } from "../automatic-control-state";
import { productionTargetHeld } from "../production-observation";
import type { ProjectObservationDetail } from "../types";
import { repairReasons } from "./project-repair";
import type { UpdateResult, UpdateTarget } from "./types";

type ReviewKind = NonNullable<UpdateResult["review"]>["kind"];
export const postgres = /^ghcr\.io\/railwayapp-templates\/postgres-ssl:(\d{2})$/;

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
