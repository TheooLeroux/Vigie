import { z } from "zod";
import { descriptiveTitle, displayAdvisoryTitle } from "./advisory-title";
import { hostingStorage } from "./hosting-storage";
import type { WatchItem } from "./security-watch";
import { mapConcurrent } from "./updates/planning";
import { boundedSourceJson } from "./updates/source-http";

const ghsa = /^GHSA-[a-z0-9]{4}-[a-z0-9]{4}-[a-z0-9]{4}$/i;
const osv = /^(?:GO|RUSTSEC|PYSEC|OSV)-\d{4}-\d{1,12}$/;
const cve = /^CVE-\d{4}-\d{4,19}$/i;
const osvRecord = z.object({ id: z.string(), withdrawn: z.string().nullish(), summary: z.string().optional() });
const cveRecord = z.object({
  cveMetadata: z.object({ cveId: z.string(), state: z.string() }),
  containers: z.object({ cna: z.object({
    title: z.string().optional(),
    descriptions: z.array(z.object({ lang: z.string(), value: z.string() })).optional(),
  }) }),
});

async function lookupTitle(id: string, signal: AbortSignal) {
  const isOsv = !cve.test(id);
  const osvId = ghsa.test(id) ? `GHSA-${id.slice(5).toLowerCase()}` : id;
  const url = isOsv
    ? `https://api.osv.dev/v1/vulns/${osvId}`
    : `https://cveawg.mitre.org/api/cve/${id}`;
  const response = await fetch(url, { signal, redirect: "error", cache: "no-store" });
  if (response.status === 404) return;
  if (!response.ok) throw new Error(`Catalogue HTTP ${response.status}`);
  const json = await boundedSourceJson(response, 2_000_000);
  if (isOsv) {
    const record = osvRecord.parse(json);
    if (!record.withdrawn && record.id.toUpperCase() === id) return descriptiveTitle(record.summary, [id]);
    return;
  }
  const { cveMetadata, containers: { cna } } = cveRecord.parse(json);
  if (cveMetadata.cveId !== id || cveMetadata.state !== "PUBLISHED") return;
  const descriptions = cna.descriptions ?? [];
  return [
    descriptions.find(item => /^fr\b/i.test(item.lang))?.value,
    cna.title,
    descriptions.find(item => /^en\b/i.test(item.lang))?.value,
  ].map(text => descriptiveTitle(text, [id])).find(Boolean);
}

const cachePrefix = "advisory-title:2:";
const hour = 3_600_000;

export async function fillMissingAdvisoryTitles(items: WatchItem[], signal: AbortSignal) {
  const candidates = items.filter(item => item.titleFallback).flatMap(item => {
    const refs = [item.id, ...item.aliases];
    const ids = [...refs.filter(id => ghsa.test(id)), ...refs.filter(id => osv.test(id)), ...refs.filter(id => cve.test(id))];
    return ids.length ? [{ item, ids, key: cachePrefix + ids.join(":") }] : [];
  });
  if (!candidates.length || signal.aborted) return;

  const db = await hostingStorage();
  const rows = await db.prepare("SELECT cache_key,data FROM wordpress_catalog WHERE cache_key LIKE ? AND expires_at>?")
    .all(cachePrefix + "%", new Date().toISOString()) as { cache_key: string; data: string }[];
  const cached = new Map(rows.map(row => [row.cache_key, row.data]));
  const missing = candidates.filter(({ key }) => !cached.has(key));

  // The list is already ranked by severity. Each refresh advances through
  // uncached advisories while keeping the dashboard usable on a cold cache.
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(4500)]);
  const records = await mapConcurrent(missing.slice(0, 48), 6, async ({ ids, key }) => {
    if (deadline.aborted) return;
    let title: string | undefined;
    let failed = false;
    for (const id of ids) {
      try { title = await lookupTitle(id, AbortSignal.any([deadline, AbortSignal.timeout(2000)])); }
      catch { failed = true; }
      if (title || deadline.aborted) break;
    }
    if (title) cached.set(key, title);
    // A timeout or a temporary catalogue failure says nothing about whether
    // this advisory has a title. Retry it on the next refresh.
    if (signal.aborted || (!title && (failed || deadline.aborted))) return;
    const ttl = title ? 7 * 24 * hour : 24 * hour;
    return [key, title ?? "", new Date(Date.now() + ttl).toISOString()];
  });
  for (const { key, item } of candidates) {
    const title = cached.get(key);
    if (title) {
      item.title = displayAdvisoryTitle(title, item.titleFallback?.component);
      delete item.titleFallback;
    }
  }
  const entries = records.filter(record => record !== undefined);
  if (entries.length) {
    const values = entries.map(() => "(?,?,?)").join(",");
    await db.prepare(`INSERT INTO wordpress_catalog(cache_key,data,expires_at) VALUES ${values}
      ON CONFLICT(cache_key) DO UPDATE SET data=excluded.data,expires_at=excluded.expires_at
      WHERE wordpress_catalog.expires_at<excluded.expires_at`).run(...entries.flat());
  }
}
