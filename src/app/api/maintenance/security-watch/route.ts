import { getCache } from "@vercel/functions";
import { reconcileDependencyBuilds } from "@/lib/updates/preview-service";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { ApiError, assertLocal, errorResponse } from "@/lib/http";
import { claimScheduledMaintenance } from "@/lib/scheduled-maintenance";
import { productionMaintenanceCache } from "@/lib/scheduled-maintenance-cache";
import { maintainSecurityWatchFallback } from "@/lib/security-watch-cache";
import { fleetDispatchState } from "@/lib/fleet-availability";
import { githubRequest, updateRunner } from "@/lib/updates/github";
import { maintenanceHasWork } from "@/lib/maintenance-plan";
import { auditProductionRouting } from "@/lib/production-routing";

export const runtime = "nodejs";
export const maxDuration = 120;

async function dispatchSecurityControls(healthDue = false) {
  const runner = updateRunner();
  if (!runner) throw new ApiError("Le contrôle automatique n’est pas configuré.", 503);
  const cache = productionMaintenanceCache(runner);
  const decision = await cache?.plan();
  if (!healthDue && cache && decision && !maintenanceHasWork(decision.plan)) {
    try {
      await cache.recordIdle(decision);
      return;
    } catch { console.warn("Vigie : cycle sans travail non confirmé au secours."); }
  }
  let requestId: string | undefined;
  if (cache) {
    const id = `maintenance-${Date.now()}-${randomBytes(16).toString("hex")}`;
    try {
      if (decision) await cache.publishPlan(id, decision);
      requestId = id;
    }
    catch { console.warn("Vigie : plan GitHub non mis en cache."); }
  }
  await cache?.clearIdle().catch(() => {});
  const lease = await claimScheduledMaintenance("primary").catch(() => {
    console.warn("Vigie : réservation du cycle automatique indisponible.");
    return undefined;
  });
  if (lease === null) return;
  try {
    console.info("Vigie : cycle automatique", { mode: requestId && decision ? "scoped" : "full" });
    await githubRequest(`/repos/${runner.repository}/actions/workflows/vigie-wordpress-agents.yml/dispatches`, runner.token, "POST", {
      ref: runner.ref,
      inputs: { security_only: true, ...(requestId && { request_id: requestId }) },
    });
  } catch (error) {
    await lease?.().catch(() => console.warn("Vigie : réservation du cycle non libérée."));
    throw error;
  }
  // The successful observation jobs publish the fresh state after writing it.
}

async function refreshProductionRouting() {
  const interval = 9 * 60_000;
  const key = "vigie:production-routing:last-sweep";
  const cache = process.env.VERCEL_ENV === "production" ? getCache() : undefined;
  const last = await cache?.get(key).catch(() => null);
  if (typeof last === "number" && Date.now() >= last && Date.now() - last < interval) return;
  await auditProductionRouting({ persist: true });
  await cache?.set(key, Date.now(), { ttl: interval / 1000 }).catch(() => {});
}

export async function GET(request: Request) {
  try {
    assertLocal(request);
    const secret = process.env.CRON_SECRET;
    const authorization = Buffer.from(request.headers.get("authorization") || "");
    const expected = Buffer.from(`Bearer ${secret || ""}`);
    if (!secret || authorization.length !== expected.length || !timingSafeEqual(authorization, expected)) {
      throw new ApiError("Contrôle automatique non autorisé.", 401);
    }
    const { githubPrimary, healthDue } = await fleetDispatchState().catch(() => ({ githubPrimary: false, healthDue: false }));
    const [dispatch, cache, builds, routing] = await Promise.allSettled([
      githubPrimary ? undefined : dispatchSecurityControls(healthDue),
      maintainSecurityWatchFallback(AbortSignal.timeout(85_000)),
      githubPrimary ? undefined : reconcileDependencyBuilds(),
      githubPrimary ? undefined : refreshProductionRouting(),
    ]);
    if (builds.status === "rejected") console.warn("Vigie : lecture des opérations Vercel à reprendre.");
    if (cache.status === "rejected") console.warn("Vigie : cache de surveillance non renouvelé.");
    if (routing.status === "rejected") console.warn("Vigie : relevés de production publique non renouvelés.");
    if (dispatch.status === "rejected") throw dispatch.reason;
    return new Response(null, { status: 204, headers: { "Cache-Control": "private, no-store" } });
  } catch (error) {
    return errorResponse(error);
  }
}
