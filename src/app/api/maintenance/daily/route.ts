import { timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { withAuditActor } from "@/lib/audit-context";
import { dispatchDailySchedule } from "@/lib/daily-schedule";
import { runDailyPhase } from "@/lib/daily-maintenance";
import { dailySignature } from "@/lib/daily-signature";
import { assertLocal, ApiError, body, errorResponse } from "@/lib/http";
import { githubRequest, updateRunner } from "@/lib/updates/github";

export const runtime = "nodejs";
export const maxDuration = 300;
function authorize(request: Request, secret: string | undefined) {
  const expected = Buffer.from("Bearer " + secret);
  const actual = Buffer.from(request.headers.get("authorization") || "");
  if (!secret || expected.length !== actual.length || !timingSafeEqual(expected, actual))
    throw new ApiError("Maintenance quotidienne non autorisée.", 401);
}
export async function GET(request: Request) {
  try {
    assertLocal(request);
    authorize(request, process.env.CRON_SECRET);
    await dispatchDailySchedule(new Date(), async (settings, slot) => {
      const runner = updateRunner();
      if (!runner) throw new ApiError("Lanceur GitHub Actions indisponible.", 503);
      await githubRequest(`/repos/${runner.repository}/actions/workflows/vigie-daily-maintenance.yml/dispatches`, runner.token, "POST", {
        ref: runner.ref, inputs: { slot, revision: settings.revision, projects: JSON.stringify(settings.sites.map(s => s.projectId)) },
      });
    });
    return new Response(null, { status: 204, headers: { "Cache-Control": "no-store" } });
  } catch (error) { return errorResponse(error); }
}

export async function POST(request: Request) {
  try {
    assertLocal(request);
    const { phase, slot, revision, project } = z.object({ phase: z.enum(["prepare","update"]), slot: z.iso.datetime(), revision: z.uuid(), project: z.uuid() }).strict().parse(await body(request));
    authorize(request, dailySignature(process.env.VIGIE_CONNECTOR_ENCRYPTION_KEY || "", phase, slot, revision, project));
    const result = await withAuditActor({ name: "Maintenance quotidienne Vigie", email: "" }, () => runDailyPhase(phase, slot, revision, project));
    return Response.json(result, { headers: { "Cache-Control": "no-store" } });
  } catch (error) { return errorResponse(error); }
}
