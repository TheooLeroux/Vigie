import { randomUUID } from "node:crypto";
import { Parser } from "htmlparser2";
import { ApiError } from "../api-error";
import { boundedSourceJson, boundedSourceText } from "./source-http";
import type { UpdateCheck } from "./types";

type Phase = "before" | "after";
const quoteOrigin = "https://3dquote-bay.vercel.app";
const nesHealth = "https://backend-nes-app.up.railway.app/health";

export class DatabaseCheckError extends ApiError {
  constructor(readonly check: UpdateCheck, readonly deploymentId: string) {
    super(check.message, check.phase === "before" ? 409 : 502);
  }
}

// Use only the public configuration delivered with the current login page.
// The destination of the sign-in and database requests comes from Vigie's inventory.
async function loginKey(request: typeof fetch, origin: string) {
  const page = await request(quoteOrigin + "/login");
  if (page.status !== 200) throw new Error("Page de connexion indisponible.");
  const scripts = new Set<string>();
  let hasPassword = false;
  const parser = new Parser({ onopentag(name, attrs) {
    if (name === "input" && attrs.type === "password") hasPassword = true;
    if (name === "script" && attrs.src) {
      const url = new URL(attrs.src, quoteOrigin);
      if (url.origin === quoteOrigin && url.pathname.startsWith("/_next/static/") && url.pathname.endsWith(".js")) scripts.add(url.href);
    }
  } });
  parser.end(await boundedSourceText(page, 500_000));
  if (!hasPassword) throw new Error("Formulaire de connexion absent.");
  for (const url of [...scripts].reverse().slice(0, 40)) {
    const response = await request(url);
    if (!response.ok) throw new Error("Script de connexion indisponible.");
    const script = await boundedSourceText(response, 3_000_000);
    if (script.includes(origin)) {
      const key = script.match(/["'](sb_publishable_[A-Za-z0-9_-]+)["']/)?.[1];
      if (key) return key;
    }
  }
  throw new Error("Configuration publique Supabase de la page non confirmée.");
}

async function readTarget(id: string, http: typeof fetch) {
  const signal = AbortSignal.timeout(20_000);
  const request: typeof fetch = (url, options) => http(url, { ...options, signal, cache: "no-store", redirect: "error" });
  if (id === "supabase:yaakyyvqcdsizchkiozq") {
    const response = await request(nesHealth);
    if (response.status !== 200) throw new Error("Backend NESAPP indisponible (HTTP " + response.status + ").");
    const body = await boundedSourceJson(response, 8192);
    const timestamp = Date.parse(body?.timestamp);
    if (!Number.isFinite(timestamp) || Math.abs(Date.now() - timestamp) > 60_000 || body?.success !== true || body.status !== "healthy" || body.db !== "up")
      throw new Error("Le backend NESAPP ne confirme pas une lecture récente de profiles.");
    return "Le backend NESAPP a lu profiles.";
  } else if (id === "supabase:diwdziaptxrnsxxmlbqt") {
    const origin = "https://diwdziaptxrnsxxmlbqt.supabase.co";
    const apikey = await loginKey(request, origin);
    const auth = await request(origin + "/auth/v1/token?grant_type=password", {
      method: "POST", headers: { apikey, "Content-Type": "application/json" },
      body: JSON.stringify({ email: "vigie-probe@example.invalid", password: randomUUID() }),
    });
    if (auth.status !== 400) throw new Error("Réponse Supabase Auth inattendue (HTTP " + auth.status + ").");
    const refusal = await boundedSourceJson(auth, 8192);
    if ((refusal.error_code ?? refusal.code) !== "invalid_credentials") throw new Error("Refus d’identifiants non confirmé par Supabase Auth.");
    const read = await request(origin + "/rest/v1/Quote?select=id&limit=0", { headers: { apikey } });
    if (read.status !== 200) throw new Error("Lecture de Quote refusée (HTTP " + read.status + ").");
    const rows = await boundedSourceJson(read, 2048);
    if (!Array.isArray(rows) || rows.length !== 0) throw new Error("Réponse inattendue à la lecture de Quote.");
    return "Supabase Auth a refusé les identifiants fictifs. PostgreSQL a répondu à la lecture de Quote limitée à zéro ligne.";
  }
  return (await import("./attached-database")).readAttachedDatabase(id);
}

export async function directWordPressSql(projectId: string, siteId: string) {
  const { hostingInstallation } = await import("../hosting-discovery");
  const { withWordPressObserver } = await import("../hosting-inventory");
  const { collectObserver } = await import("../connectors/wordpress-observer");
  const site = await hostingInstallation(siteId);
  if (site.project?.id !== projectId || site.kind !== "wordpress" || site.suggestedEnvironment !== "production" || site.missingSince || site.ignored)
    throw new Error("Installation WordPress de production non confirmée.");
  const inventory = await withWordPressObserver(site, (url, secret) => collectObserver(url, site.documentRoot, secret, undefined, undefined, false,
    { refresh: false, signal: AbortSignal.timeout(25_000) }));
  const version = inventory?.database?.version;
  if (!version || !/^\d+\.\d+/.test(version) || inventory?.collectionMode === "early") throw new Error("Version SQL non confirmée par WordPress.");
  return version;
}

async function wordpressDatabase(projectId: string, siteId: string) {
  const origin = process.env.VIGIE_WORDPRESS_CONTROL_URL;
  const version = origin
    ? await (await import("./wordpress-web-check")).relayedWordPressSql(origin, projectId, siteId)
    : await directWordPressSql(projectId, siteId);
  return "WordPress a répondu via son observateur et confirme la version SQL " + version + ".";
}

export async function projectDatabaseCheck(projectId: string, phase: Phase, deploymentId: string, http = fetch, wordpressSiteId?: string): Promise<UpdateCheck | undefined> {
  const { monitored, links } = await (await import("../project-databases")).projectDatabaseAttachments(projectId, "live");
  const probes = monitored.map(target => ({ name: target.name, read: () => readTarget(target.id, http) }));
  if (wordpressSiteId) probes.push({ name: "WordPress", read: () => wordpressDatabase(projectId, wordpressSiteId) });
  const declared = links.filter(link => !monitored.some(t => t.id === link.target_id));
  if (!probes.length && !declared.length) return;
  const started = Date.now();
  const results = await Promise.allSettled(probes.map(p => p.read()));
  const messages = results.map((r, i) => probes[i].name + " · " + (r.status === "fulfilled" ? r.value :
    (r.reason instanceof Error ? r.reason.message : "Contrôle indisponible.")));
  for (const link of declared) messages.push(link.label + " · Base déclarée sans connexion de supervision.");
  const status = results.some(r => r.status === "rejected") ? "blocked" : declared.length ? "warning" : "passed";
  return { tool: "BDD", phase, status, scope: deploymentId, checkedAt: new Date().toISOString(), findings: [],
    message: `BDD ${phase === "before" ? "avant publication" : "après publication"} · ${Date.now() - started} ms. ${messages.join(" ")}` };
}
