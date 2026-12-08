import { observeAvailability } from "@/lib/availability-pilot";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function GET() {
  if (process.env.VERCEL_ENV !== "preview") return new Response(null, { status: 404 });
  return Response.json(await observeAvailability(), { headers: { "Cache-Control": "private, no-store" } });
}
