import { satisfies, valid } from "semver";
import { z } from "zod";
import type { SupabaseAdvisory } from "./supabase-monitor";
import { ExtensionCatalogError } from "./supabase-advisories";

const cveId = z.string().regex(/^CVE-\d{4}-\d{4,}$/);
const postgresCna = "f86ef6dc-4d3a-42ad-8f28-e6d5547a5007";
const catalogSchema = z.object({
  totalResults: z.number(),
  vulnerabilities: z.array(z.object({ cve: z.object({ id: cveId, sourceIdentifier: z.string() }) })),
});
const recordSchema = z.object({
  cveMetadata: z.object({ cveId, state: z.string() }),
  containers: z.object({ cna: z.object({
    title: z.string(),
    affected: z.array(z.object({
      product: z.string(),
      defaultStatus: z.string().optional(),
      versions: z.array(z.object({
        status: z.string(), version: z.string(), versionType: z.string().optional(),
        lessThan: z.string().optional(), lessThanOrEqual: z.string().optional(), changes: z.array(z.unknown()).optional(),
      })),
    })),
    metrics: z.array(z.object({ cvssV3_1: z.object({ baseSeverity: z.string() }).optional() })).optional(),
  }) }),
});

export function pgvectorAdvisory(payload: unknown, version: string, serverBits?: number): SupabaseAdvisory | null {
  const { cveMetadata, containers: { cna } } = recordSchema.parse(payload);
  const component = cna.affected.find(item => item.product.toLowerCase() === "pgvector");
  if (cveMetadata.state !== "PUBLISHED" || !component) return null;
  if (serverBits === 64 && cveMetadata.cveId === "CVE-2026-18022") return null;
  const ranges = component.versions.map(entry => {
    const from = entry.version === "0" ? "0.0.0" : entry.version;
    const until = entry.lessThan ?? entry.lessThanOrEqual;
    if (!valid(from) || (until && (entry.versionType !== "semver" || !valid(until))) || entry.changes?.length) {
      throw new Error("Plage d’avis pgvector non reconnue.");
    }
    const compare = entry.lessThan ? "<" : "<=";
    return { ...entry, matches: satisfies(version, until ? `>=${from} ${compare}${until}` : from) };
  });
  const matched = ranges.find(entry => entry.matches);
  if ((matched?.status ?? component.defaultStatus) === "unaffected") return null;
  if (matched?.status !== "affected") throw new Error("Applicabilité de l’avis pgvector indéterminée.");
  const level = cna.metrics?.find(entry => entry.cvssV3_1)?.cvssV3_1?.baseSeverity;
  const severity = level === "CRITICAL" ? "critical" : level === "HIGH" ? "high" : level === "MEDIUM" ? "moderate" : level === "LOW" ? "low" : "unknown";
  return { id: cveMetadata.cveId, aliases: [], title: cna.title, component: "vector",
    fixedIn: matched.lessThan ? [matched.lessThan] : [], severity,
    url: `https://www.cve.org/CVERecord?id=${cveMetadata.cveId}` };
}

export async function readPgvectorAdvisories(version: string, serverBits?: number) {
  async function get(url: string) {
    const response = await fetch(url, { signal: AbortSignal.timeout(10_000), redirect: "error" });
    if (!response.ok) throw new ExtensionCatalogError(`Catalogue pgvector · ${new URL(url).hostname} · HTTP ${response.status}`);
    return response.json();
  }
  // The upstream GitHub repository does not publish these PostgreSQL CNA records as repository advisories.
  const list = catalogSchema.parse(await get("https://services.nvd.nist.gov/rest/json/cves/2.0?keywordSearch=pgvector"));
  const cves = list.vulnerabilities.map(({ cve }) => cve).filter(cve => cve.sourceIdentifier === postgresCna);
  if (!cves.length || list.totalResults !== list.vulnerabilities.length) throw new Error("Catalogue pgvector incomplet.");
  const items = await Promise.all(cves.map(async ({ id }) =>
    pgvectorAdvisory(await get(`https://cveawg.mitre.org/api/cve/${id}`), version, serverBits)));
  return items.filter(item => item !== null);
}
