import { z } from "zod";
import type { PublicAdvisory } from "./security-watch";

const ghsa = /^GHSA-[a-z0-9]{4}-[a-z0-9]{4}-[a-z0-9]{4}$/i;
const advisorySchema = z.array(z.object({
  ghsa_id: z.string().regex(ghsa),
  cve_id: z.string().regex(/^CVE-\d{4}-\d{4,}$/i).nullable(),
  summary: z.string().min(1),
  severity: z.enum(["critical", "high", "medium", "low", "unknown"]),
  published_at: z.iso.datetime({ offset: true }),
  withdrawn_at: z.string().nullable(),
  vulnerabilities: z.array(z.object({ package: z.object({ ecosystem: z.string(), name: z.string() }) })),
})).max(30);

const feedUrl = "https://api.github.com/advisories?type=reviewed&sort=published&direction=desc&per_page=30";
export type Feed = { items: PublicAdvisory[]; checkedAt: string };

export async function readPublicFeed(token?: string): Promise<Feed> {
  const response = await fetch(feedUrl, {
    headers: { Accept: "application/vnd.github+json", ...(token && { Authorization: `Bearer ${token}` }) },
    redirect: "error",
    signal: AbortSignal.timeout(8_000),
  });
  if (!response.ok) throw new Error("Le flux GitHub Advisory Database est indisponible.");
  const advisories = advisorySchema.parse(await response.json());
  return {
    checkedAt: new Date().toISOString(),
    items: advisories.filter(item => !item.withdrawn_at).map(item => ({
      id: item.ghsa_id,
      aliases: item.cve_id ? [item.cve_id] : [],
      title: item.summary,
      severity: item.severity === "medium" ? "moderate" : item.severity,
      url: `https://github.com/advisories/${item.ghsa_id}`,
      publishedAt: new Date(item.published_at).toISOString(),
      packages: item.vulnerabilities.map(({ package: pkg }) => `${pkg.name} (${pkg.ecosystem})`),
    })),
  };
}
