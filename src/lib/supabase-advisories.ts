import { setTimeout as delay } from "node:timers/promises";
import { DomUtils, parseDocument } from "htmlparser2";
import { satisfies, valid, validRange } from "semver";
import { z } from "zod";
import type { SupabaseAdvisory, SupabaseDiagnostics, SupabaseInventory } from "./supabase-monitor";

export function postgresAdvisories(html: string, version: string, major: number): SupabaseAdvisory[] {
  const running = version.split(".").slice(0, 2).join(".") + ".0";
  if (!valid(running)) throw new Error("Version PostgreSQL non reconnue.");
  let knownRows = 0;
  const items: SupabaseAdvisory[] = [];
  for (const row of DomUtils.getElementsByTagName("tr", parseDocument(html))) {
    const [reference, affected, fixed, component, description] = DomUtils.getElementsByTagName("td", row.children)
      .map(cell => DomUtils.textContent(cell).trim().replace(/\s+/g, " "));
    const id = reference?.match(/^CVE-\d{4}-\d{4,}/)?.[0];
    if (!id || !affected || !fixed || !component || !description) continue;
    knownRows++;
    const fix = fixed.split(/\s*,\s*/).find(value => value.startsWith(`${major}.`) && /^\d+\.\d+$/.test(value));
    if (!fix || !affected.split(/\s*,\s*/).includes(String(major)) || !satisfies(running, "<" + fix + ".0")) continue;
    if (/^(libpq|client|pgadmin|pgbouncer|pgjdbc|psql\b)/i.test(component)) continue;
    const score = Number(component.match(/(\d\.\d|10\.0)(?=\s*AV:)/)?.[0]);
    items.push({ id, aliases: [], title: description.replace(/more details$/i, "").trim(), component: "PostgreSQL",
      fixedIn: [fix], url: `https://www.postgresql.org/support/security/${id}/`,
      severity: score >= 9 ? "critical" : score >= 7 ? "high" : score >= 4 ? "moderate" : score > 0 ? "low" : "unknown" });
  }
  if (!knownRows) throw new Error("Catalogue PostgreSQL non reconnu.");
  return items;
}

const extensionRepositories: Record<string, string> = {
  pg_graphql: "supabase/pg_graphql", pg_net: "supabase/pg_net", supabase_vault: "supabase/vault",
  pg_session_jwt: "neondatabase/pg_session_jwt",
};
const postgresExtensions = new Set(["pgcrypto", "pg_stat_statements", "plpgsql", "uuid-ossp"]);
const githubFindings = z.array(z.object({
  ghsa_id: z.string().regex(/^GHSA-[a-z\d-]+$/i), cve_id: z.string().regex(/^CVE-\d{4}-\d{4,}$/i).nullable(),
  summary: z.string().min(1), withdrawn_at: z.string().nullable(),
  severity: z.enum(["critical", "high", "medium", "low", "unknown"]),
  vulnerabilities: z.array(z.object({ vulnerable_version_range: z.string(), patched_versions: z.string().nullable() })),
}));

export class ExtensionCatalogError extends Error {}

async function readExtensionCatalog(repository: string, token: string, transport: typeof fetch) {
  const url = `https://api.github.com/repos/${repository}/security-advisories?per_page=100&state=published`;
  const headers = { Accept: "application/vnd.github+json", Authorization: `Bearer ${token}` };
  const error = (reason: string) => new ExtensionCatalogError(`Catalogue GitHub ${repository} · ${reason}`);
  for (let attempt = 0; ; attempt++) {
    let response: Response;
    try {
      response = await transport(url, { headers, signal: AbortSignal.timeout(10_000), redirect: "error" });
    } catch (cause) {
      if (attempt === 0) {
        await delay(500);
        continue;
      }
      throw error(cause instanceof Error && cause.name === "TimeoutError" ? "délai de réponse dépassé" : "erreur réseau");
    }
    if (response.ok) {
      if (response.headers.get("link")?.includes('rel="next"')) throw error("réponse paginée");
      try { return githubFindings.parse(await response.json()); }
      catch { throw error("réponse invalide"); }
    }

    const remaining = response.headers.get("x-ratelimit-remaining");
    const retryAfter = response.headers.get("retry-after");
    const reason = `HTTP ${response.status}`;
    await response.body?.cancel().catch(() => undefined);
    if ((response.status === 403 || response.status === 429) && remaining === "0") throw error(reason + " · quota épuisé");
    if (attempt === 0 && response.status >= 500) {
      // Defer to the next scheduled cycle if GitHub asks for a longer pause.
      const seconds = retryAfter === null ? 0.5 : Number(retryAfter);
      if (Number.isFinite(seconds) && seconds >= 0 && seconds <= 5) {
        await delay(seconds * 1000);
        continue;
      }
    }
    throw error(reason);
  }
}

export async function readExtensionAdvisories<T extends Pick<SupabaseInventory["extensions"][number], "name" | "version">>(extensions: readonly T[], token: string, transport = fetch) {
  const uncovered = extensions.filter(({ name }) => !Object.hasOwn(extensionRepositories, name) && !postgresExtensions.has(name)).map(({ name }) => name);
  const items: SupabaseAdvisory[] = [];
  for (const { name, version } of extensions) {
    if (!Object.hasOwn(extensionRepositories, name)) continue;
    const repository = extensionRepositories[name];
    if (!valid(version)) throw new ExtensionCatalogError(`Catalogue GitHub ${repository} · version installée non reconnue`);
    const catalog = await readExtensionCatalog(repository, token, transport);
    items.push(...catalog.flatMap(item => {
      if (item.withdrawn_at) return [];
      const ranges = item.vulnerabilities.map(entry => ({ ...entry, range: validRange(entry.vulnerable_version_range.replace(/,/g, " ")) }));
      if (ranges.some(entry => entry.range === null)) throw new ExtensionCatalogError(`Catalogue GitHub ${repository} · plage de versions non reconnue`);
      const matched = ranges.filter(entry => satisfies(version, entry.range!));
      if (!matched.length) return [];
      return [{ id: item.cve_id || item.ghsa_id, aliases: item.cve_id ? [item.ghsa_id] : [],
        title: item.summary, component: name, fixedIn: [...new Set(matched.flatMap(entry =>
          entry.patched_versions?.split(",").map(fix => fix.trim()).filter(fix => valid(fix)) ?? []))],
        severity: item.severity === "medium" ? "moderate" as const : item.severity,
        url: `https://github.com/${repository}/security/advisories/${item.ghsa_id}` }] satisfies SupabaseAdvisory[];
    }));
  }
  return { items, uncovered };
}

const advisorPayload = z.object({
  lints: z.array(z.object({
    name: z.string(), title: z.string(), level: z.enum(["ERROR", "WARN", "INFO"]), categories: z.array(z.string()),
    cache_key: z.string().optional(), remediation: z.string().optional(),
    metadata: z.object({ schema: z.string().optional(), name: z.string().optional(), arguments: z.string().optional() }).optional(),
  })),
});
const excludedLints = new Set(["pitr_not_enabled", "no_backup_admin", "auth_otp_long_expiry", "auth_otp_short_length",
  "auth_leaked_password_protection", "auth_insufficient_mfa_options", "auth_password_policy_missing", "password_requirements_min_length"]);
const severity = { ERROR: 3, WARN: 2, INFO: 1 };

export function supabaseDiagnostics(payload: unknown): SupabaseDiagnostics {
  const { lints } = advisorPayload.parse(payload);
  const groups = new Map<string, SupabaseDiagnostics["checks"][number] & { keys: Set<string> }>();
  for (const lint of lints) {
    if (!lint.categories.includes("SECURITY") || excludedLints.has(lint.name) || lint.name === "vulnerable_postgres_version" || lint.name === "advisor_check_unavailable") continue;
    const graphql = /^pg_graphql_(anon|authenticated)_table_exposed$/.test(lint.name);
    const definer = /^(anon|authenticated)_security_definer_function_executable$/.test(lint.name);
    const id = graphql ? "pg_graphql_table_exposed" : definer ? "security_definer_function_executable" : lint.name;
    const previous = groups.get(id);
    const keys = previous?.keys ?? new Set<string>();
    const metadata = lint.metadata;
    keys.add((graphql || definer) && metadata?.name ? `${metadata.schema}.${metadata.name}(${metadata.arguments ?? ""})` : lint.cache_key ??
      `${metadata?.schema}.${metadata?.name}(${metadata?.arguments ?? ""})`);
    const url = lint.remediation && /^https:\/\/supabase\.com\/docs\//.test(lint.remediation) ? lint.remediation : previous?.url;
    groups.set(id, { id, title: graphql ? "Tables exposées via GraphQL" :
      definer ? "Fonctions SECURITY DEFINER accessibles via l’API" : lint.title,
      level: previous && severity[previous.level] > severity[lint.level] ? previous.level : lint.level, objects: keys.size, url, keys });
  }
  return {
    postgresUpgrade: lints.some(({ name }) => name === "vulnerable_postgres_version"),
    partial: lints.some(({ name }) => name === "advisor_check_unavailable"),
    checks: [...groups.values()].map(({ keys: _keys, ...check }) => check)
      .sort((a, b) => severity[b.level] - severity[a.level] || a.id.localeCompare(b.id)),
  };
}
