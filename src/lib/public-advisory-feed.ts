import { z } from "zod";
import type { PublicAdvisory } from "./security-watch";
import { claimHostingObservation, hostingStorage } from "./hosting-storage";
import { publicAdvisoryFeedKey, type Feed } from "./public-advisory-store";
import { transaction } from "./storage";

const ghsa = /^GHSA-[a-z0-9]{4}-[a-z0-9]{4}-[a-z0-9]{4}$/i;
const timestamp = z.iso.datetime({ offset: true });
const pageSize = 100;
const advisorySchema = z.array(z.object({
  ghsa_id: z.string().regex(ghsa),
  cve_id: z.string().regex(/^CVE-\d{4}-\d{4,}$/i).nullable(),
  summary: z.string().min(1),
  severity: z.enum(["critical", "high", "medium", "low", "unknown"]),
  published_at: timestamp,
  updated_at: timestamp,
  withdrawn_at: timestamp.nullable(),
  vulnerabilities: z.array(z.object({ package: z.object({ ecosystem: z.string(), name: z.string() }) })),
})).max(pageSize);

const feedUrl = "https://api.github.com/advisories";
const itemPrefix = "security-watch:public-advisory-item:1:";
const archiveExpiry = "9999-12-31T00:00:00.000Z";
const refreshInterval = 14 * 60_000;
const overlap = 60 * 60_000;
const rangeLimit = 30 * 24 * 60 * 60_000;
const dashboardLimit = 30;

type ArchivedAdvisory = PublicAdvisory & { modifiedAt: string; withdrawnAt: string | null };

async function collectAdvisories(from: number, through: number, items: Map<string, ArchivedAdvisory>, token?: string) {
  const apiDate = (time: number) => new Date(time).toISOString().replace(".000Z", "Z");
  const url = new URL(feedUrl);
  url.search = new URLSearchParams({
    type: "reviewed",
    sort: "updated",
    direction: "asc",
    per_page: String(pageSize),
    modified: `${apiDate(from)}..${apiDate(through)}`,
  }).toString();
  const deadline = AbortSignal.timeout(90_000);
  const seenCursors = new Set<string>();
  while (true) {
    const response = await fetch(url.toString(), {
      headers: { Accept: "application/vnd.github+json", ...(token && { Authorization: `Bearer ${token}` }) },
      redirect: "error",
      signal: AbortSignal.any([deadline, AbortSignal.timeout(8_000)]),
    });
    if (!response.ok) throw new Error(`Le flux GitHub Advisory Database est indisponible (HTTP ${response.status}).`);
    const advisories = advisorySchema.parse(await response.json());
    for (const item of advisories) {
      const id = item.ghsa_id.toUpperCase();
      const modifiedAt = new Date(Math.max(Date.parse(item.updated_at), Date.parse(item.withdrawn_at ?? item.published_at))).toISOString();
      if ((items.get(id)?.modifiedAt ?? "") > modifiedAt) continue;
      items.set(id, {
        id,
        aliases: item.cve_id ? [item.cve_id] : [],
        title: item.summary,
        severity: item.severity === "medium" ? "moderate" : item.severity,
        url: `https://github.com/advisories/${id.toLowerCase()}`,
        publishedAt: new Date(item.published_at).toISOString(),
        packages: item.vulnerabilities.map(({ package: pkg }) => `${pkg.name} (${pkg.ecosystem})`),
        modifiedAt,
        withdrawnAt: item.withdrawn_at && new Date(item.withdrawn_at).toISOString(),
      });
    }

    const next = response.headers.get("link")?.match(/<([^>]+)>;\s*rel="next"/)?.[1];
    if (!next) return;
    const nextUrl = new URL(next);
    const cursor = nextUrl.searchParams.get("after");
    if (`${nextUrl.origin}${nextUrl.pathname}` !== feedUrl || !cursor || seenCursors.has(cursor)) {
      throw new Error("La pagination du flux des avis GitHub est invalide.");
    }
    seenCursors.add(cursor);
    url.searchParams.set("after", cursor);
  }
}

export async function refreshPublicAdvisories(token?: string) {
  const release = await claimHostingObservation(publicAdvisoryFeedKey, refreshInterval);
  if (!release) return null;
  let published = false;
  try {
    const db = await hostingStorage();
    const row = await db.prepare("SELECT data FROM wordpress_catalog WHERE cache_key=?").get(publicAdvisoryFeedKey) as { data: string } | undefined;
    const previous = row ? JSON.parse(row.data) as Feed : undefined;
    const now = Math.floor(Date.now() / 1000) * 1000;
    const checkpoint = previous?.through === undefined ? undefined : Date.parse(previous.through);
    if (checkpoint !== undefined && !Number.isFinite(checkpoint)) throw new Error("Le point de reprise des avis est invalide.");
    if (checkpoint !== undefined && checkpoint >= now) return null;
    const previousCheck = Date.parse(previous?.checkedAt ?? "");
    const from = checkpoint === undefined
      ? Math.min(now - rangeLimit, Number.isFinite(previousCheck) ? previousCheck - overlap : now)
      : checkpoint - overlap;
    const through = Math.min(now, from + rangeLimit);

    const advisories = new Map<string, ArchivedAdvisory>();
    if (checkpoint === undefined) {
      for (const item of previous?.items ?? []) {
        const id = item.id.toUpperCase();
        advisories.set(id, { ...item, id, modifiedAt: item.publishedAt, withdrawnAt: null });
      }
    }
    await collectAdvisories(from, through, advisories, token);

    const feed = await transaction(async () => {
      const collected = [...advisories.values()];
      for (let offset = 0; offset < collected.length; offset += pageSize) {
        const batch = collected.slice(offset, offset + pageSize);
        await db.prepare(`INSERT INTO wordpress_catalog(cache_key,data,expires_at)
          VALUES ${batch.map(() => "(?,?,?)").join(",")}
          ON CONFLICT(cache_key) DO UPDATE SET data=excluded.data,expires_at=excluded.expires_at
          WHERE json_extract(wordpress_catalog.data,'$.modifiedAt') <= json_extract(excluded.data,'$.modifiedAt')`)
          .run(...batch.flatMap(item => [itemPrefix + item.id, JSON.stringify(item), archiveExpiry]));
      }
      const latest = await db.prepare(`SELECT data FROM wordpress_catalog
        WHERE cache_key LIKE ? AND json_extract(data,'$.withdrawnAt') IS NULL
        ORDER BY json_extract(data,'$.publishedAt') DESC, cache_key ASC LIMIT ?`)
        .all(`${itemPrefix}%`, dashboardLimit) as { data: string }[];
      const items = latest.map(({ data }) => {
        const { modifiedAt: _modifiedAt, withdrawnAt: _withdrawnAt, ...item } = JSON.parse(data) as ArchivedAdvisory;
        return item;
      });
      const feed = { items, checkedAt: new Date().toISOString(), through: new Date(through).toISOString() };
      const data = JSON.stringify(feed);
      const expiresAt = new Date(Date.parse(feed.checkedAt) + 24 * 60 * 60_000).toISOString();
      const write = row
        ? await db.prepare("UPDATE wordpress_catalog SET data=?,expires_at=? WHERE cache_key=? AND data=?")
          .run(data, expiresAt, publicAdvisoryFeedKey, row.data)
        : await db.prepare("INSERT INTO wordpress_catalog(cache_key,data,expires_at) VALUES(?,?,?) ON CONFLICT(cache_key) DO NOTHING")
          .run(publicAdvisoryFeedKey, data, expiresAt);
      if (!write.changes) throw new Error("Le point de reprise a changé pendant la collecte des avis.");
      return feed;
    });
    published = true;
    return feed;
  } finally {
    if (!published) await release();
  }
}
