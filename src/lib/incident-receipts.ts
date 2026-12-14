import { hostingStorage } from "./hosting-storage";
import type { IncidentRow } from "./incident-history";
import type { Activity } from "./types";

const prefix = "vercel:receipt:dependency-build:";
type Stored = { cache_key: string; data: string };
type Proof = { target: string; start: number; action: string; published: boolean };

// Old events omitted targetId. Read immutable terminal receipts only, never
// the mutable preview slot. Keep inferred identifiers out of activity data.
export function correlateReceipts(rows: IncidentRow[], receipts: Stored[], ready: Activity[]) {
  const index = new Map<string, Proof[]>();
  const key = (project: string, message: string) => JSON.stringify([project, message]);
  for (const row of receipts) {
    if (!row.cache_key.startsWith(prefix)) continue;
    const [connection, remote, project, request, extra] = row.cache_key.slice(prefix.length).split(":");
    if (!connection || !remote || !project || !request || extra !== undefined) continue;
    let r;
    try { r = JSON.parse(row.data); } catch { continue; }
    if (r?.environment !== "production" || r.requestId !== request || typeof r.message !== "string" || !r.message ||
        typeof r.startedAt !== "string" || !Number.isFinite(Date.parse(r.startedAt)) ||
        !["failed","ready"].includes(r.state)) continue;
    const id = key(project, r.message);
    const list = index.get(id) || [];
    list.push({
      target: `vercel:${connection}:${remote}`, start: Date.parse(r.startedAt),
      action: r.state === "ready" ? "updates.vercel.ready" : r.sourceIncompatible === true ? "updates.source.failed" : "updates.vercel.failed",
      published: typeof r.lockDigest === "string" && /^[a-f0-9]{64}$/i.test(r.lockDigest) &&
        typeof r.productionId === "string" && !!r.productionId && typeof r.deploymentId === "string" &&
        !!r.deploymentId && r.deploymentId !== r.productionId,
    });
    index.set(id, list);
  }
  function match(event: Activity) {
    if (!event.projectId || !event.detail) return;
    const candidates = index.get(key(event.projectId, event.detail))?.filter(proof =>
      proof.action === event.action && proof.start <= Date.parse(event.createdAt) &&
      (!event.targetId || event.targetId === proof.target));
    if (!candidates?.length || new Set(candidates.map(r => r.target)).size !== 1) return;
    return candidates;
  }
  const publications = ready.flatMap(event => {
    if (event.action !== "updates.vercel.ready") return [];
    const proofs = match(event);
    if (!proofs?.length || !proofs.every(r => r.published)) return [];
    return [{ event, target: proofs[0].target, start: Math.max(...proofs.map(r => r.start)) }];
  }).sort((a,b) => Date.parse(a.event.createdAt) - Date.parse(b.event.createdAt));
  for (const row of rows) {
    const event = JSON.parse(row.data) as Activity;
    if (event.targetId || !["updates.vercel.failed","updates.source.failed"].includes(event.action)) continue;
    const target = match(event)?.[0].target;
    if (!target) continue;
    row.legacyTarget = target;
    row.publicationAt = publications.find(p => p.event.projectId === event.projectId &&
      p.target === target && p.start > Date.parse(event.createdAt))?.event.createdAt;
  }
}

export async function recoverLegacyIncidents(rows: IncidentRow[], projectId?: string) {
  const legacy = rows.filter(row => {
    const item = JSON.parse(row.data) as Activity;
    return !item.targetId && item.projectId && ["updates.vercel.failed","updates.source.failed"].includes(item.action);
  });
  if (!legacy.length) return;
  const db = await hostingStorage();
  const [receipts, ready] = await Promise.all([
    db.prepare("SELECT cache_key,data FROM wordpress_catalog WHERE cache_key LIKE ?").all(prefix + "%") as Promise<Stored[]>,
    db.prepare(`SELECT data FROM activity WHERE workspace='live' AND json_extract(data,'$.action')='updates.vercel.ready'
      ${projectId ? "AND project_id=?" : ""}`).all(...(projectId ? [projectId] : [])) as Promise<{data:string}[]>,
  ]);
  correlateReceipts(legacy, receipts, ready.map(row => JSON.parse(row.data)));
}
