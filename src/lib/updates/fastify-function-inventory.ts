import { createHash } from "node:crypto";
import { gunzipSync } from "node:zlib";
import { valid } from "semver";
import { z } from "zod";
import { ApiError } from "../http";
import { boundedSourceJson } from "./source-http";
import type { FunctionPackages } from "./vercel-function-packages";

export const cabinesProject = "prj_YbMASJYXWoUpOFtd1QiR8Ris1PuM";
export const cabinesHost = "lescabines-api.vercel.app";
export const cabinesHealthUrl = "https://" + cabinesHost + "/sante";
const count = z.number().int().min(0).max(100_000);
const pkg = z.object({ name: z.string().regex(/^(?:@[\w.-]+\/)?[\w.-]+$/).max(214), version: z.string().max(128).refine(v => valid(v) === v) });
const list = z.array(pkg).max(2000);
const scriptReport = z.object({ files: count, identical: count, mapped: count, unidentified: count, bundled: list,
  reproduced: z.array(z.object({ path: z.string().max(500), name: pkg.shape.name, version: pkg.shape.version,
    modules: count.positive(), commit: z.string().regex(/^[a-f0-9]{40}$/), sha256: z.string().regex(/^[a-f0-9]{64}$/) })).max(100).optional(),
  opaque: z.array(z.string().min(1).max(500).regex(/^[^\x00-\x1f\\]+$/)).max(4000) });
export type FunctionJavaScript = z.infer<typeof scriptReport>;
const schema = z.object({ commit: z.string().regex(/^[a-f0-9]{40}$/), route: z.literal("index"), runtime: z.literal("nodejs24.x"),
  files: count.positive(), digest: z.string().regex(/^[a-f0-9]{64}$/), packages: list.min(1), privatePackages: z.array(z.string().max(350)).max(100), js: scriptReport });

export function fastifyBuildInventory(lines: string[], commit: string, receipt: string | null) {
  if (!receipt || !/^[a-f0-9]{64}$/.test(receipt)) return;
  const markers = lines.filter(s => s.startsWith("VIGIE_FASTIFY_1 "));
  if (!markers.length || markers.length > 100) return;
  const chunks = new Map<number, string>();
  for (const line of markers) {
    const m = /^VIGIE_FASTIFY_1 ([a-f0-9]{64}) (\d{1,3})\/(\d{1,3}) ([A-Za-z0-9+/=]{1,1200})$/.exec(line);
    if (!m || m[1] !== receipt || Number(m[3]) !== markers.length) return;
    const i = Number(m[2]);
    if (i < 1 || i > markers.length || chunks.has(i)) return;
    chunks.set(i, m[4]);
  }
  try {
    const bytes = gunzipSync(Buffer.from(Array.from({ length: chunks.size }, (_, i) => chunks.get(i + 1)).join(""), "base64"), { maxOutputLength: 1_000_000 });
    if (createHash("sha256").update(bytes).digest("hex") !== receipt) return;
    const report = schema.parse(JSON.parse(bytes.toString("utf8")));
    const names = new Set(report.packages.map(p => p.name + "@" + p.version));
    if (names.size !== report.packages.length || report.privatePackages.some(p => !names.has(p)) ||
        new Set(report.js.opaque).size !== report.js.opaque.length) return;
    if (report.commit !== commit || report.js.files > report.files ||
        report.js.identical + report.js.mapped + report.js.unidentified !== report.js.files ||
        report.js.opaque.length > report.js.files) return;
    return report;
  } catch { return; }
}

export async function publishedFastifyInventory(deployment: string, get: (path: string) => Promise<any>): Promise<FunctionPackages[]> {
  const d = await get("/v13/deployments/" + deployment);
  const outputs = d.lambdas?.flatMap((lambda: { output?: { functionName?: string }[] }) => lambda.output ?? []);
  if (d.id !== deployment || d.projectId !== cabinesProject || d.target !== "production" || d.readyState !== "READY" ||
      d.meta?.githubCommitOrg?.toLowerCase() !== "janssen76140" || d.meta?.githubCommitRepo?.toLowerCase() !== "lescabines" ||
      outputs?.length !== 1 || typeof outputs[0].functionName !== "string") throw new ApiError("Fonction Fastify active non identifiée.");
  const verifyAlias = async () => {
    const alias = await get("/v4/aliases/" + cabinesHost);
    if (alias.projectId !== cabinesProject || alias.deploymentId !== deployment) throw new ApiError("Le domaine Fastify a changé de déploiement.");
  };
  await verifyAlias();
  const response = await fetch(cabinesHealthUrl, { redirect: "error", cache: "no-store", signal: AbortSignal.timeout(12_000) });
  const health = response.ok && await boundedSourceJson(response, 4096);
  if (health?.statut !== "ok" || health?.service !== "api-lescabines") throw new ApiError("Santé de la fonction Fastify non vérifiée.");
  const events = await get("/v3/deployments/" + deployment + "/events?direction=forward&limit=1000&builds=1");
  if (!Array.isArray(events) || events.length >= 1000) throw new ApiError("Journal Fastify incomplet.");
  const lines = events.flatMap(e => String(e.text ?? e.payload?.text ?? "").replace(/\x1b\[[\d;]*m/g, "").split(/\r?\n/).map(s => s.trim()));
  const r = fastifyBuildInventory(lines, d.meta.githubCommitSha, response.headers.get("x-vigie-function-inventory"));
  if (!r) throw new ApiError("Inventaire du build Fastify non vérifié.");
  await verifyAlias();
  return [{ route: r.route, functionId: outputs[0].functionName, runtime: r.runtime, packages: r.packages, privatePackages: r.privatePackages, javascript: r.js }];
}
