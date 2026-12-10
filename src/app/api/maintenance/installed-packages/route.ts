import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { ApiError, errorResponse } from "@/lib/http";
import { installedFile } from "@/lib/vercel-installed-packages";
import { answerInstalledRequest, readInstalledBody } from "@/lib/updates/vercel-installed-proof";

export const runtime = "nodejs";
export const maxDuration = 15;

export async function POST(request: Request) {
  try {
    const raw = await readInstalledBody(request.body, 2048);
    const result = await answerInstalledRequest(raw, request.headers.get("X-Vigie-Time") ?? "",
      request.headers.get("X-Vigie-Signature") ?? "",
      () => readFile(join(process.cwd(), installedFile), "utf8").catch(() => {
        throw new ApiError("Inventaire des paquets absent de ce build.", 503);
      }));
    return Response.json(result, { headers: { "Cache-Control": "no-store, private" } });
  } catch (error) {
    return errorResponse(error);
  }
}
