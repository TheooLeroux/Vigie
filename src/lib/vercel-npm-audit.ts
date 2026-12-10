import { valid } from "semver";

export type VercelNpmAudit = {
  checkedAt: string;
  lockDigest: string;
  counts: Record<"critical" | "high" | "moderate" | "low" | "info" | "total", number>;
};

export function vercelNpmAudit(events: unknown, readyAt: unknown): VercelNpmAudit | undefined {
  if (!Array.isArray(events) || !Number.isSafeInteger(readyAt) || typeof readyAt !== "number" || readyAt <= 0 || readyAt > Date.now() + 30_000) return;
  const lines = events.map(event => String(event?.text ?? event?.payload?.text ?? "").trim());
  const locks = lines.filter(line => /^VIGIE_NPM_LOCK [a-f0-9]{64}$/.test(line));
  const audits = lines.filter(line => line.startsWith("Vigie audit final "));
  if (locks.length !== 1 || audits.length !== 1 || !lines.includes("VIGIE_NPM_OK")) return;
  const report = audits[0].slice("Vigie audit final ".length);
  if (report.length > 200) return;
  try {
    const { critical, high, moderate, low, info, total } = JSON.parse(report) as VercelNpmAudit["counts"];
    const counts = { critical, high, moderate, low, info, total };
    if (Object.values(counts).some(n => !Number.isSafeInteger(n) || n < 0) || total !== critical + high + moderate + low + info) return;
    return { checkedAt: new Date(readyAt).toISOString(), lockDigest: locks[0].split(" ")[1], counts };
  } catch { return; }
}

export function publishedNpmVersions(changes: { name: string; to: string }[]) {
  const versions = new Map<string, string>();
  for (const { name, to } of changes) {
    if (name.length > 214 || !/^(?:@[a-z0-9._-]+\/)?[a-z0-9][a-z0-9._-]*$/i.test(name) ||
        valid(to) !== to || versions.has(name) && versions.get(name) !== to) return [];
    versions.set(name, to);
  }
  return [...versions].map(([name, version]) => ({ name, version, origin: "Dépendance directe · publication Vercel" }));
}
