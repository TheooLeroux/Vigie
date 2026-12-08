import { controlInterval } from "./automatic-control-state";
import { resolvedWatchCutoff, type ProjectFinding, type PublicAdvisory } from "./security-watch";
import type { UpdateCheck } from "./updates/types";
import { groupVulnerabilityReferences } from "./vulnerability-references";

export type WatchScan = {
  projectId: string; targetId: string; key: string; check: UpdateCheck; complete: boolean; recordedOnly?: boolean;
};

// Keep the last positive observation until a newer comparable scan clears it.
// An unavailable project, changed scope or incomplete scan cannot close an alert.
export function reconcileWatchFindings(previous: ProjectFinding[], observed: ProjectFinding[], scans: WatchScan[], activeProjects: Set<string>, now: number, advisories: PublicAdvisory[] = []) {
  const byScope = new Map<string, { checkedAt: string; present: Set<string>; complete: boolean }>();
  const positiveScopes = new Map<string, Set<string>>();
  const packageKey = (project: string, target: string, pkg: string) => JSON.stringify([project, target, pkg]);
  for (const { projectId, targetId, key, check, complete, recordedOnly } of scans) {
    const age = now - Date.parse(check.checkedAt);
    if (!Number.isFinite(age) || age < 0) continue;
    const present = new Set<string>();
    for (const f of check.findings) {
      const location = packageKey(projectId, targetId, f.package);
      for (const ref of [f.id, ...f.aliases]) {
        const occurrence = JSON.stringify([location, ref.toUpperCase()]);
        present.add(occurrence);
        const keys = positiveScopes.get(occurrence) ?? new Set<string>();
        keys.add(key);
        positiveScopes.set(occurrence, keys);
      }
    }
    if (recordedOnly || age >= controlInterval) continue;
    const other = byScope.get(key);
    if (other) {
      for (const ref of present) other.present.add(ref);
      other.complete &&= complete && check.status !== "blocked";
      if (check.checkedAt < other.checkedAt) other.checkedAt = check.checkedAt;
    } else byScope.set(key, { checkedAt: check.checkedAt, present, complete: complete && check.status !== "blocked" });
  }
  const locations = new Map<string, ProjectFinding[]>();
  const seen = new Set(observed);
  const cutoff = resolvedWatchCutoff(now);
  let retained = previous.filter(entry => activeProjects.has(entry.project.id));
  if (retained.some(entry => Date.parse(entry.resolvedAt ?? "") <= cutoff)) {
    // Drop the whole advisory only after its last affected service was cleared.
    // Observations and public aliases link identities; a new positive starts its own history.
    const groups = groupVulnerabilityReferences([...retained, ...advisories, ...observed.map(entry => entry.finding)],
      item => "finding" in item ? item.finding : item);
    retained = groups.flatMap(group => {
      const history = group.items.filter(item => "finding" in item);
      return history.every(entry => Date.parse(entry.resolvedAt ?? "") <= cutoff) ? [] : history;
    });
  }
  for (const entry of [...retained, ...observed]) {
    if (!activeProjects.has(entry.project.id)) continue;
    const key = packageKey(entry.project.id, entry.finding.targetId, entry.finding.package);
    const group = locations.get(key) ?? [];
    group.push(entry);
    locations.set(key, group);
  }
  const result: ProjectFinding[] = [];
  for (const [location, entries] of locations) {
    for (const group of groupVulnerabilityReferences(entries, e => e.finding)) {
      const current = group.items.filter(e => seen.has(e) && !e.historical);
      const last = [...(current.length ? current : group.items)].sort((a,b) => b.finding.checkedAt.localeCompare(a.finding.checkedAt))[0];
      const refs = [...group.ids].map(id => JSON.stringify([location, id]));
      const older = group.items.filter(e => !seen.has(e));
      const previousFix = older.length && older.every(e => e.resolvedAt)
        ? older.map(e => e.resolvedAt!).sort().at(-1) : undefined;
      const keys = new Set((previousFix && current.length ? [] : older).flatMap(e => e.scanKeys ?? []));
      for (const ref of refs) for (const key of positiveScopes.get(ref) ?? []) keys.add(key);
      const finding = { ...last.finding, aliases: [...group.ids].filter(id => id !== last.finding.id.toUpperCase()) };
      if (current.length) {
        for (const e of current) {
          const aliases = [...group.ids].filter(id => id !== e.finding.id.toUpperCase());
          result.push({ ...e, finding: { ...e.finding, aliases }, scanKeys: [...keys] });
        }
        continue;
      }
      const scopes = [...keys].map(key => byScope.get(key));
      const seenSinceFix = previousFix && (group.items.some(e => seen.has(e) && e.finding.checkedAt > previousFix)
        || scopes.some(s => s && s.checkedAt > previousFix && refs.some(ref => s.present.has(ref))));
      let resolvedAt = seenSinceFix ? undefined : previousFix;
      if (!resolvedAt && scopes.length && scopes.every(s => s?.complete && s.checkedAt > finding.checkedAt && refs.every(ref => !s.present.has(ref)))) {
        resolvedAt = scopes.map(s => s!.checkedAt).sort().at(-1);
      }
      result.push({ ...last, finding, historical: true, resolvedAt, scanKeys: [...keys] });
    }
  }
  return result;
}
