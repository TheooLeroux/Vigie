import { createHash } from "node:crypto";
import { gunzipSync } from "node:zlib";
import { z } from "zod";

type Package = { name: string; version: string };
const reportSchema = z.object({
  commit: z.string().regex(/^[a-f0-9]{40}$/),
  hashes: z.array(z.string().regex(/^[A-Za-z0-9_-]{43}$/)).min(1).max(4000),
  routes: z.array(z.tuple([z.string().regex(/^(?:app|pages)\/[^\x00-\x1f\\]{1,700}$/), z.array(z.number().int().nonnegative()).max(4000)])).min(1).max(2000),
});

export function nextTraceVersions(lines: string[], commit: string, lock: Package[]) {
  const markers = lines.filter(line => line.startsWith("VIGIE_NEXT_NFT_V1 "));
  if (!markers.length || markers.length > 150 || !lock.length) return;
  const chunks = new Map<number, string>();
  let digest: string | undefined;
  for (const line of markers) {
    const m = /^VIGIE_NEXT_NFT_V1 ([a-f0-9]{64}) (\d{1,3})\/(\d{1,3}) ([A-Za-z0-9+/=]{1,1400})$/.exec(line);
    if (!m || (digest && m[1] !== digest) || Number(m[3]) !== markers.length) return;
    digest = m[1];
    const index = Number(m[2]);
    if (index < 1 || index > markers.length || chunks.has(index)) return;
    chunks.set(index, m[4]);
  }
  try {
    const encoded = Array.from({ length: chunks.size }, (_,i) => chunks.get(i+1)).join("");
    const raw = gunzipSync(Buffer.from(encoded, "base64"), { maxOutputLength: 1_000_000 });
    if (createHash("sha256").update(raw).digest("hex") !== digest) return;
    const data = reportSchema.parse(JSON.parse(raw.toString("utf8")));
    if (data.commit !== commit || new Set(data.hashes).size !== data.hashes.length ||
      new Set(data.routes.map(([route]) => route)).size !== data.routes.length) return;
    const byHash = new Map(lock.map(p => [createHash("sha256").update(commit + "\0" + p.name + "@" + p.version).digest("base64url"), p]));
    const mapped = data.hashes.map(hash => byHash.get(hash));
    if (data.routes.reduce((sum, [, indices]) => sum + indices.length, 0) > 30_000) return;
    const routes: { route: string; packages: Package[]; unmatched: number }[] = [];
    for (const [route, indices] of data.routes) {
      if (new Set(indices).size !== indices.length || indices.some(i => i >= mapped.length)) return;
      const packages = indices.flatMap(i => mapped[i] ? [mapped[i]!] : []).sort((a,b) => a.name.localeCompare(b.name) || a.version.localeCompare(b.version));
      routes.push({ route, packages, unmatched: indices.length - packages.length });
    }
    return { digest: digest!, routes };
  } catch { return; }
}
