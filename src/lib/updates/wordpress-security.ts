import { z } from "zod";
import { ApiError } from "../http";
import { severity } from "./security";
import type { SecurityFinding } from "./types";

const version = z.string().max(80).regex(/^\d+(?:\.\d+){0,7}$/);
export const wordpressPluginSlug = z.string().regex(/^[a-z0-9_][a-z0-9_-]{0,149}$/i);
const component = z.object({ slug: z.string().regex(/^[a-z0-9_-]+$/i).max(150), current: z.string().max(80).regex(/^[^\x00-\x1f]*$/), target: z.string().max(80).regex(/^[^\x00-\x1f]*$/), requiresPhp: z.string().max(40), requiresWordPress: z.string().max(40), requiresPlugins: z.array(z.string().regex(/^[a-z0-9_-]+$/i)).max(100).default([]), updateOrigin: z.enum(["wordpress.org", "external", "unknown"]).optional(), manualReason: z.string().max(500).optional(), closed: z.literal(true).optional(), template: z.string().max(150).optional(), officialOffer: z.object({ source: z.enum(["wordpress.org", "vendor"]), fingerprint: z.string().regex(/^[a-f0-9]{64}$/) }).optional() });
export const wordpressPlanSchema = z.object({ wordpress: z.object({ current: version, target: version, requiresPhp: z.string().max(40).default(""), manualReason: z.string().max(500).optional(), integrity: z.enum(["verified", "unverified"]).optional() }), php: version, plugins: z.array(component.extend({ active: z.boolean().optional() })).max(1000), themes: z.array(component).max(300), warnings: z.array(z.string().max(500)).max(1500).default([]), licenses: z.array(z.object({ component: z.enum(["wp-rocket", "Divi"]), status: z.enum(["active", "expired", "disconnected", "unknown"]) })).max(2).optional(), removePlugins: z.array(wordpressPluginSlug).max(1000).optional(), removalDependencies: z.array(wordpressPluginSlug).max(1000).optional() }).superRefine((plan, context) => {
  for (const item of plan.plugins) if (item.current !== item.target && (!version.safeParse(item.current).success || !version.safeParse(item.target).success || compareWordPressVersions(item.target, item.current) < 0)) context.addIssue({ code: "custom", message: "Version d’extension non admissible.", path: ["plugins"] });
  for (const item of plan.themes) if (item.current !== item.target && (!item.officialOffer || !version.safeParse(item.current).success || !version.safeParse(item.target).success || compareWordPressVersions(item.target, item.current) <= 0)) context.addIssue({ code: "custom", message: "Mise à jour de thème non admissible.", path: ["themes"] });
});
export type WordPressUpdatePlan = z.infer<typeof wordpressPlanSchema>;
export function compareWordPressVersions(first: string, second: string) {
  const left = version.parse(first).split(".").map(Number), right = version.parse(second).split(".").map(Number);
  for (let index = 0; index < Math.max(left.length, right.length); index++) if ((left[index] || 0) !== (right[index] || 0)) return (left[index] || 0) - (right[index] || 0);
  return 0;
}
export function checkWordPressRequirements(plan: WordPressUpdatePlan) {
  if (plan.wordpress.requiresPhp && compareWordPressVersions(plan.php, plan.wordpress.requiresPhp) < 0) throw new ApiError("La nouvelle version WordPress exige un PHP plus récent. Aucun fichier n’a été modifié.");
  for (const item of [...plan.plugins, ...plan.themes].filter(item => item.current !== item.target)) {
    if (item.requiresPhp && compareWordPressVersions(plan.php, item.requiresPhp) < 0) throw new ApiError(`${item.slug} exige un PHP plus récent. WordPress n’a pas été modifié.`);
    if (item.requiresWordPress && compareWordPressVersions(plan.wordpress.target, item.requiresWordPress) < 0) throw new ApiError(`${item.slug} exige un WordPress plus récent. Mise à jour annulée.`);
    if (item.requiresPlugins.some(slug => !plan.plugins.some(plugin => plugin.slug === slug))) throw new ApiError(`${item.slug} dépend d’une extension absente. Mise à jour annulée.`);
  }
}
const rangeSchema = z.object({ introduced_in: z.string().nullish(), fixed_in: z.string().nullish() });
const advisorySchema = z.object({ vulnerabilities: z.array(z.object({ id: z.union([z.string(), z.number()]), cvss: z.object({ score: z.union([z.string(), z.number()]).nullish() }).nullish(), affected_versions: z.array(rangeSchema).nullish(), introduced_in: z.string().nullish(), fixed_in: z.string().nullish() })) });
export function wordpressVulnerabilities(raw: unknown, slug: string, installed: string): SecurityFinding[] {
  const data = advisorySchema.parse(raw);
  return data.vulnerabilities.filter(item => {
    const ranges = item.affected_versions?.length ? item.affected_versions : [{ introduced_in: item.introduced_in, fixed_in: item.fixed_in }];
    return ranges.some(range => {
      try { return (!range.introduced_in || compareWordPressVersions(installed, range.introduced_in) >= 0) && (!range.fixed_in || compareWordPressVersions(installed, range.fixed_in) < 0); }
      catch { return true; }
    });
  }).map(item => {
    const id = String(item.id);
    if (!/^[a-z0-9-]{1,100}$/i.test(id)) throw new ApiError("Référence WPScan invalide.");
    return { id: `WPSCAN-${id}`, aliases: [], package: slug, version: installed, severity: severity(item.cvss?.score) };
  });
}
export function wordPressScanner(transport: typeof fetch = fetch, token = process.env.VIGIE_UPDATES_WPSCAN_TOKEN) {
  const cache = new Map<string, unknown>();
  async function advisory(kind: string, slug: string) {
    if (!token) throw new ApiError("Le contrôle WordPress nécessite le jeton WPScan sur l’exécuteur. Aucun site n’a été modifié.", 503);
    const path = kind + "/" + (kind === "wordpresses" ? slug.replaceAll(".", "") : slug);
    if (cache.has(path)) return cache.get(path);
    const response = await transport(`https://wpscan.com/api/v3/${path}`, { headers: { Authorization: `Token token=${token}` }, redirect: "error", signal: AbortSignal.timeout(30_000) });
    if (!response.ok) throw new ApiError(response.status === 404 ? `WPScan ne couvre pas ${slug}. Une validation dédiée est nécessaire avant la mise à jour.` : "WPScan est indisponible ou son quota est atteint. Aucune publication supplémentaire autorisée.", 502);
    const content = await response.text();
    if (content.length > 3_000_000) throw new ApiError("Rapport WPScan trop volumineux.");
    let entry;
    try { entry = advisorySchema.parse(JSON.parse(content)[slug]); } catch { throw new ApiError("Le rapport WPScan est incomplet. Aucune publication supplémentaire autorisée.", 502); }
    cache.set(path, entry);
    return entry;
  }
  return async (plan: WordPressUpdatePlan, candidate: boolean) => {
    const findings: SecurityFinding[] = [];
    for (const [kind, items] of [["wordpresses", [{ slug: candidate ? plan.wordpress.target : plan.wordpress.current, current: plan.wordpress.current, target: plan.wordpress.target }]], ["plugins", plan.plugins], ["themes", plan.themes]] as const) {
      for (const item of items) findings.push(...wordpressVulnerabilities(await advisory(kind, item.slug), kind + "/" + (kind === "wordpresses" ? "wordpress" : item.slug), candidate ? item.target : item.current));
    }
    return findings;
  };
}
