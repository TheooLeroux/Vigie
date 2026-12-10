import { z } from "zod";
import { convexTarget, type ConvexObservation } from "../convex-monitor";
import { DatabaseSourceError } from "../database-monitor";

const host = convexTarget.deployment + ".convex.cloud";
const responseSchema = z.object({ status: z.literal("success"), value: z.unknown() });
const functionList = z.array(z.union([
  z.object({ identifier: z.string().min(1), functionType: z.string().min(1) }),
  z.object({ functionType: z.literal("HttpAction"), method: z.string().min(1), path: z.string().min(1) }),
])).max(20_000);
const convexVersion = z.string().regex(/^\d+\.\d+\.\d+(?:[-+][\w.-]+)?$/).nullable();
const runningBuild = z.string().regex(/^\d{8}T\d{6}Z-[a-f0-9]{7,40}$/);

export async function readConvexMetadata(frontendUrl: string, key: string, transport: typeof fetch = fetch): Promise<ConvexObservation> {
  const origin = "https://" + host;
  if (frontendUrl !== origin && frontendUrl !== origin + "/") throw new DatabaseSourceError("unavailable");
  if (!key) throw new DatabaseSourceError("not_configured");
  const prefix = "prod:" + convexTarget.deployment + "|";
  if (!key.startsWith(prefix) || !/^[!-~]{1,4096}$/.test(key.slice(prefix.length))) throw new DatabaseSourceError("access_denied");

  async function get(path: string, init?: RequestInit) {
    const response = await transport(origin + path, { ...init, redirect: "error", signal: AbortSignal.timeout(10_000) })
      .catch(() => { throw new DatabaseSourceError("unavailable"); });
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      throw new DatabaseSourceError([401, 403].includes(response.status) ? "access_denied" : "unavailable");
    }
    return response;
  }

  async function query(path: "_system/cli/modules:apiSpec" | "_system/frontend/getVersion:default") {
    const response = await get("/api/query", {
      method: "POST",
      headers: { Authorization: "Convex " + key, "Content-Type": "application/json" },
      body: JSON.stringify({ path, args: {}, format: "json" }),
    });
    return responseSchema.parse(await response.json()).value;
  }

  // The function-spec and dashboard queries return metadata. The public instance
  // version identifies the server build and never needs the deployment key.
  const start = performance.now();
  const api = query("_system/cli/modules:apiSpec").then(value => {
    const functions = functionList.parse(value).map(item => "identifier" in item
      ? [item.functionType, item.identifier] : [item.functionType, item.method, item.path]);
    const functionCount = new Set(functions.map(item => JSON.stringify(item))).size;
    return { functionCount, elapsedMs: Math.round(performance.now() - start) };
  });
  const [inventory, version, build] = await Promise.all([
    api,
    query("_system/frontend/getVersion:default").then(value => convexVersion.parse(value)).catch(() => null),
    get("/instance_version").then(async response => runningBuild.parse((await response.text()).trim())).catch(() => null),
  ]);
  return { deployment: convexTarget.deployment, ...inventory, version, build };
}
