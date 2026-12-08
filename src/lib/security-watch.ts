import type { ProjectVulnerability } from "./project-security";
import { descriptiveTitle, displayAdvisoryTitle } from "./advisory-title";
import type { Project } from "./types";
import { groupVulnerabilityReferences, severityOrder } from "./vulnerability-references";
import { controlInterval } from "./observation-freshness";

export const securityWatchSnapshotKey = "security-watch:snapshot:1:live";
export const resolvedWatchDays = 30;

export function resolvedWatchCutoff(now: number) {
  return now - resolvedWatchDays * 24 * 60 * 60_000;
}

type Severity = ProjectVulnerability["severity"];

export const severityLabels: Record<Severity, string> = {
  critical: "Critique",
  high: "Élevée",
  moderate: "Modérée",
  low: "Faible",
  unknown: "Non classée",
};

export type PublicAdvisory = {
  id: string;
  aliases: string[];
  title: string;
  severity: Severity;
  url: string;
  publishedAt: string;
  packages: string[];
};

export type ProjectFinding = {
  project: Pick<Project, "id" | "name">;
  finding: ProjectVulnerability;
  historical?: boolean;
  scanKeys?: string[];
  resolvedAt?: string;
  searchLabels?: string[];
};

type SearchOccurrence = { text: string; historical: boolean };
type WatchLocation = { project: ProjectFinding["project"]; targetId?: string; service?: string; historical: boolean; search?: SearchOccurrence[]; resolvedAt?: string; checkedAt?: string };

export type WatchItem = {
  id: string;
  aliases: string[];
  title: string;
  titleFallback?: { component?: string };
  severity: Severity;
  url?: string;
  publishedAt?: string;
  latestCheckedAt?: string;
  packages: string[];
  affected: WatchLocation[];
  fixedOn?: WatchLocation[];
};

function searchText(parts: readonly string[]) {
  return parts.join(" ").normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
}

export function filterSecurityWatch(items: WatchItem[], query: string) {
  const words = searchText([query]).split(" ").filter(Boolean);
  if (!words.length) return items;
  return items.flatMap(item => {
    const advisory = searchText([item.id, ...item.aliases, item.title, displayAdvisoryTitle(item.title), ...(!item.affected.length ? item.packages : []), severityLabels[item.severity]]);
    const matches = (text: string) => words.every(word => advisory.includes(word) || text.includes(word));
    if (!item.affected.length && !item.fixedOn?.length) return matches("") ? [item] : [];
    const filterLocations = (locations: WatchLocation[]) => locations.flatMap(entry => {
      if (!entry.search) return matches(searchText([entry.project.name])) ? [entry] : [];
      const matching = entry.search.filter(occurrence => matches(occurrence.text));
      return matching.length ? [{ ...entry, historical: matching.every(occurrence => occurrence.historical) }] : [];
    });
    const affected = filterLocations(item.affected);
    const fixedOn = filterLocations(item.fixedOn ?? []);
    return affected.length || fixedOn.length ? [{ ...item, affected: affected.length ? affected : item.affected,
      fixedOn: fixedOn.length ? fixedOn : item.fixedOn }] : [];
  });
}

function publicLink(value?: string) {
  if (!value) return undefined;
  try {
    const url = new URL(value);
    if (url.protocol === "https:" && !url.username && !url.password) return url.href;
  } catch { /* Older findings may not contain a valid URL. */ }
}

export function rankSecurityWatch(advisories: PublicAdvisory[], findings: ProjectFinding[]) {
  const groups = groupVulnerabilityReferences([...advisories, ...findings], item => "finding" in item ? item.finding : item);
  const detected: WatchItem[] = [], resolved: WatchItem[] = [], recent: WatchItem[] = [];
  for (const group of groups) {
    const ids = [...group.ids].sort();
    const id = ids.find(value => value.startsWith("CVE-")) ?? ids[0];
    const publicItems = group.items.filter(item => "publishedAt" in item);
    const allFindings = group.items.filter(item => "finding" in item);
    const active = allFindings.filter(item => !item.historical && !item.resolvedAt);
    const unknown = allFindings.filter(item => item.historical && !item.resolvedAt);
    const locationKey = (entry: ProjectFinding) => JSON.stringify([entry.project.id, entry.finding.targetId]);
    const open = new Set([...active, ...unknown].map(locationKey));
    const fixed = allFindings.filter(item => item.resolvedAt && !open.has(locationKey(item)));
    if (!active.length && unknown.length) continue;
    const projectFindings = active.length ? active : fixed;
    const advisory = publicItems.sort((a, b) => b.publishedAt.localeCompare(a.publishedAt))[0];
    const severities = [...publicItems.map(item => item.severity), ...projectFindings.map(item => item.finding.severity)];
    const locations = (records: ProjectFinding[]): WatchLocation[] => {
      const byTarget = new Map<string, WatchLocation & { search: SearchOccurrence[] }>();
      for (const record of records) {
        const { project, finding, searchLabels, resolvedAt } = record;
        const key = locationKey(record);
        const entry = byTarget.get(key) ?? { project, targetId: finding.targetId, service: finding.service, historical: false, search: [] };
        if (resolvedAt && resolvedAt > (entry.resolvedAt ?? "")) entry.resolvedAt = resolvedAt;
        if (!resolvedAt && finding.checkedAt > (entry.checkedAt ?? "")) entry.checkedAt = finding.checkedAt;
        const text = searchText([project.name, finding.service, finding.package, finding.version, finding.title || "", ...(searchLabels ?? [])]);
        if (!entry.search.some(o => o.text === text)) entry.search.push({ text, historical: false });
        byTarget.set(key, entry);
      }
      return [...byTarget.values()].sort((a,b) => a.project.name.localeCompare(b.project.name, "fr") || (a.service ?? "").localeCompare(b.service ?? "", "fr"));
    };
    const title = [...publicItems.map(item => item.title), ...projectFindings.map(item => item.finding.title)]
      .map(value => descriptiveTitle(value, ids)).find(Boolean);
    const components = [...new Set(projectFindings.map(item => item.finding.package).filter(Boolean))].sort();
    const component = components.length === 1 ? components[0] : undefined;
    const item: WatchItem = {
      id,
      aliases: ids.filter(value => value !== id),
      title: title ? displayAdvisoryTitle(title, component) : (components.length ? `${components.join(", ")} — vulnérabilité signalée` : "Vulnérabilité signalée"),
      ...(!title && { titleFallback: { component } }),
      severity: severityOrder.find(severity => severities.includes(severity)) ?? "unknown",
      url: advisory?.url || projectFindings.map(item => publicLink(item.finding.url)).find(Boolean),
      publishedAt: advisory?.publishedAt,
      latestCheckedAt: projectFindings.map(item => item.finding.checkedAt).sort().at(-1),
      packages: [...new Set(publicItems.flatMap(item => item.packages))].sort(),
      affected: locations(active),
      ...(fixed.length ? { fixedOn: locations(fixed) } : {}),
    };
    (active.length ? detected : fixed.length ? resolved : recent).push(item);
  }
  const date = (item: WatchItem) => Date.parse(item.publishedAt || item.latestCheckedAt || "") || 0;
  const byDate = (a: WatchItem, b: WatchItem) => date(b) - date(a) || a.id.localeCompare(b.id);
  detected.sort((a, b) => severityOrder.indexOf(a.severity) - severityOrder.indexOf(b.severity) || byDate(a, b));
  recent.sort(byDate);
  const lastFix = (item: WatchItem) => Math.max(...(item.fixedOn ?? []).map(location => Date.parse(location.resolvedAt!)));
  resolved.sort((a,b) => lastFix(b) - lastFix(a) || a.id.localeCompare(b.id));
  return { detected, resolved, recent };
}

export type WatchProject = ProjectFinding["project"] & {
  clearUntil?: number;
  upToDateUntil?: number;
  maintenance?: "running" | "pending";
};

export type SecurityWatch = Omit<ReturnType<typeof rankSecurityWatch>, "resolved"> & {
  projects?: WatchProject[];
  fleetAvailability?: import("./fleet-availability").FleetAvailability;
  fleetVersions?: import("./fleet-versions").FleetProjectVersions[];
  resolved?: WatchItem[];
  expiredDetections?: boolean;
  feedCheckedAt: string | null;
  coverage: { projects: number; fullyCovered: number } | null;
};
export type SecurityWatchSnapshot = { savedAt: string; watch: SecurityWatch };

// Snapshots published before per-service tracking included historical projects
// in the primary list. Only keep their explicitly current observations.
export function currentWatch(watch: SecurityWatch, now = Date.now()): SecurityWatch {
  let expired = !!watch.expiredDetections;
  const detected = watch.detected.flatMap(item => {
    const affected = item.affected.flatMap(location => {
      if (location.historical) return [];
      const age = now - Date.parse(location.checkedAt ?? item.latestCheckedAt ?? "");
      if (!(age >= 0 && age < controlInterval)) { expired = true; return []; }
      return [watch.resolved ? location : { ...location, search: location.search?.filter(o => !o.historical) }];
    });
    return affected.length ? [{ ...item, affected }] : [];
  });
  const cutoff = resolvedWatchCutoff(now);
  const resolved = (watch.resolved ?? []).filter(item =>
    item.fixedOn?.some(location => Date.parse(location.resolvedAt ?? "") > cutoff));
  return { ...watch, detected, resolved, ...(expired && { expiredDetections: true }) };
}

// Use the same current detections as the advisory cards. One advisory can
// affect multiple services in the same project.
export function summarizeWatchProjects(watch: SecurityWatch, now: number) {
  const affectedIds = new Set<string>();
  for (const item of watch.detected) {
    for (const location of item.affected) affectedIds.add(location.project.id);
  }
  if (!watch.projects) {
    // Older reports have the fleet size and current findings, but no
    // per-project evidence of a clean scan or completed version checks.
    if (!watch.coverage) return null;
    const total = watch.coverage.projects;
    if (affectedIds.size > total) return null;
    return { total, affected: affectedIds.size, clear: null, current: null, unknown: total - affectedIds.size };
  }
  let affected = 0, current = 0, clear = 0;
  for (const project of watch.projects) {
    if (affectedIds.has(project.id)) {
      affected++;
      if ((project.upToDateUntil ?? 0) > now) current++;
    } else if ((project.clearUntil ?? 0) > now) {
      clear++;
    }
  }
  const total = watch.projects.length;
  return { total, affected, clear, current, unknown: total - affected - clear };
}
