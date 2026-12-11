import { createHmac, hkdfSync, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { ApiError } from "../http";
import { hostingInstallation } from "../hosting-discovery";
import { readProjectRouting } from "../production-routing";
import { requireProject } from "../db";
import { collectHostingInventories } from "../hosting-inventory";
import { observationIsFresh } from "../observation-freshness";
import type { UpdateTarget } from "./types";

export const wordpressWebCheckBody = z.object({ installationId: z.string().uuid(), action: z.literal("observe") }).strict();
export const wordpressSqlBody = z.object({ installationId: z.string().uuid(), projectId: z.string().uuid(), action: z.literal("sql-version") }).strict();
const sqlReceipt = wordpressSqlBody.extend({ version: z.string().regex(/^\d+\.\d+[\w.+~-]{0,80}$/), observedAt: z.string().datetime() });
type WebCheck = z.infer<typeof wordpressWebCheckBody>;
type WebCheckTarget = Pick<UpdateTarget, "remoteId"> | Pick<UpdateTarget, "remoteId" | "projectId" | "connectionId" | "root">;
function signingKey() {
  const key = process.env.VIGIE_CONNECTOR_ENCRYPTION_KEY || "";
  if (!/^[a-f0-9]{64}$/i.test(key)) throw new ApiError("Clé du contrôle web manquante.", 503);
  return Buffer.from(hkdfSync("sha256", Buffer.from(key, "hex"), Buffer.alloc(0), "vigie:wordpress-web-check:v1", 32));
}
export function wordpressWebSignature(body: string, timestamp: string) {
  return createHmac("sha256", signingKey()).update(`POST\n/api/maintenance/wordpress\n${timestamp}\n${body}`).digest("hex");
}
export function verifyWordPressWebSignature(body: string, timestamp: string, signature: string) {
  if (Buffer.byteLength(body) > 2048 || !/^\d{10}$/.test(timestamp) || Math.abs(Date.now() / 1000 - Number(timestamp)) > 90 || !/^[a-f0-9]{64}$/.test(signature)) throw new ApiError("Contrôle web non autorisé.", 401);
  if (!timingSafeEqual(Buffer.from(wordpressWebSignature(body, timestamp), "hex"), Buffer.from(signature, "hex"))) throw new ApiError("Contrôle web non autorisé.", 401);
}

async function requireWebCheckSite(installationId: string, expected?: WebCheckTarget) {
  const site = await hostingInstallation(installationId);
  if (site.kind !== "wordpress" || !site.project || site.project.lifecycle !== "active" || site.missingSince || site.ignored || !site.domains[0]) throw new ApiError("Installation WordPress non éligible.", 409);
  if (expected && "projectId" in expected && (site.project.id !== expected.projectId || site.connectionId !== expected.connectionId || site.documentRoot !== expected.root)) {
    throw new ApiError("Le rattachement WordPress a changé.", 409);
  }
  return { ...site, project: site.project };
}

export async function runWordPressWebCheck(input: WebCheck, expected?: WebCheckTarget, directWorker = false) {
  const site = await requireWebCheckSite(input.installationId, expected);
  const project = await requireProject(site.project.id, "live");
  const routing = await readProjectRouting(project.id, project.url);
  if (routing?.held?.includes(`o2switch:${site.id}`))
    return { ok: false as const, installationId: site.id, outcome: "deferred" as const };
  const binding = { remoteId: site.id, projectId: site.project.id, connectionId: site.connectionId, root: site.documentRoot };
  const collected = await collectHostingInventories(site.connectionId, fetch, fetch, site.id, undefined, { readOnlyProjectId: site.project.id, origin: "workflow", directWorker });
  const fresh = (await requireWebCheckSite(site.id, binding)).inventory;
  if (collected.deferred || collected.failed) {
    return { ok: false as const, installationId: site.id, outcome: collected.deferred ? "deferred" as const : collected.opened ? "opened" as const : "known" as const };
  }
  if (!collected.success || !fresh?.observedAt || fresh.error || !observationIsFresh(fresh.observedAt, 5 * 60_000)) throw new ApiError(fresh?.error || "L’inventaire WordPress récent n’a pas pu être confirmé.", 502);
  return { ok: true as const, installationId: site.id, observedAt: fresh.observedAt };
}

/** WordPress observations go through Vigie when runner IPs are filtered. */
export async function refreshWordPressWeb(target: WebCheckTarget, options: { directFirst?: boolean } = {}) {
  const origin = process.env.VIGIE_WORDPRESS_CONTROL_URL;
  const input = wordpressWebCheckBody.parse({ installationId: target.remoteId, action: "observe" });
  if (origin && options.directFirst) {
    try {
      const result = await runWordPressWebCheck(input, target, true);
      if (result.ok) console.log("Inventaire WordPress collecté directement par le runner.");
      return result.outcome ?? "checked";
    } catch (error) {
      // Stale authorization or changed linkage must not be retried through the relay.
      if (error instanceof ApiError && error.status === 409) throw error;
      console.warn("Inventaire direct indisponible. Reprise via le relais Vigie.");
    }
  }
  if (!origin) {
    const result = await runWordPressWebCheck(input, target);
    return result.outcome ?? "checked";
  }
  if ("projectId" in target) await requireWebCheckSite(target.remoteId, target);
  const bodyResult = await signedWebRead(origin, input);
  if (bodyResult?.ok === false && bodyResult.installationId === target.remoteId)
    return z.enum(["opened", "known", "deferred"]).parse(bodyResult.outcome);
  const result = z.object({ ok: z.literal(true), installationId: z.string().uuid(), observedAt: z.string() }).parse(bodyResult);
  if (result.installationId !== target.remoteId || !Number.isFinite(Date.parse(result.observedAt)) || Math.abs(Date.now() - Date.parse(result.observedAt)) > 5 * 60_000) throw new ApiError("Réponse du contrôle web Vigie non admissible.", 502);
  if ("projectId" in target) await requireWebCheckSite(target.remoteId, target);
  return "checked" as const;
}

export async function relayedWordPressSql(origin: string, projectId: string, installationId: string) {
  const request = wordpressSqlBody.parse({ action: "sql-version", projectId, installationId });
  const result = sqlReceipt.parse(await signedWebRead(origin, request));
  if (result.installationId !== installationId || result.projectId !== projectId || Math.abs(Date.now() - Date.parse(result.observedAt)) > 90_000)
    throw new ApiError("Le contrôle SQL WordPress ne correspond pas à cette installation.", 502);
  return result.version;
}

async function signedWebRead(origin: string, input: WebCheck | z.infer<typeof wordpressSqlBody>) {
  const base = new URL(origin);
  if (base.protocol !== "https:" || base.username || base.password || (base.port && base.port !== "443")) throw new ApiError("Adresse du contrôle web Vigie invalide.");
  const body = JSON.stringify(input);
  const request = () => {
    const timestamp = String(Math.floor(Date.now() / 1000));
    return fetch(new URL("/api/maintenance/wordpress", base), { method: "POST", headers: { "Content-Type": "application/json", "X-Vigie-Time": timestamp, "X-Vigie-Signature": wordpressWebSignature(body, timestamp) }, body, redirect: "error", signal: AbortSignal.timeout(180_000) });
  };
  let response = await request();
  if (input.action === "sql-version" && [502, 503, 504].includes(response.status)) {
    await response.body?.cancel();
    await new Promise(resolve => setTimeout(resolve, 1000));
    response = await request();
  }
  if (!response.ok) {
    await response.body?.cancel();
    throw new ApiError("Le contrôle web depuis Vigie a répondu HTTP " + response.status + ". Aucune nouvelle modification autorisée.", 502);
  }
  return response.json();
}
