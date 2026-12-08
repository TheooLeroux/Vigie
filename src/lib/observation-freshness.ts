import type { HostingInstallationView, ProjectObservationDetail, UpdateInfo } from "./types";

export const deploymentObservationLifetime = 15 * 60_000;
export const controlInterval = 60 * 60_000;
export const wordpressObservationLifetime = 60 * 60_000;
export const wordpressCatalogLifetime = 24 * 60 * 60_000;
export const expiredWordPressCatalogWarning = "Certaines vérifications de mises à jour ont plus de 24 heures.";

export function observationIsFresh(at: string | null | undefined, lifetime: number, now = Date.now()) {
  const age = now - Date.parse(at || "");
  return Number.isFinite(age) && age >= -30_000 && age < lifetime;
}

export function wordpressUpdateIsFresh(value: UpdateInfo, now = Date.now()) {
  return observationIsFresh(value.updateCheckedAt, wordpressCatalogLifetime, now);
}

export function wordpressInventoryIsFresh(site: HostingInstallationView, now = Date.now()) {
  return !site.ignored && !site.missingSince && !site.inventory?.error && observationIsFresh(site.inventory?.observedAt, wordpressObservationLifetime, now);
}

function deploymentStatus(item: { observedAt: string; connectionError: string | null; missingSince: string | null; configured: boolean }, now: number) {
  if (item.connectionError) return "error";
  if (item.missingSince) return "missing";
  if (!item.configured) return "unverified";
  return observationIsFresh(item.observedAt, deploymentObservationLifetime, now) ? "fresh" : "stale";
}

export function deploymentObservationNeedsRefresh(item: { observedAt: string; connectionError: string | null }, now = Date.now()) {
  return !!item.connectionError || !observationIsFresh(item.observedAt, deploymentObservationLifetime - 5 * 60_000, now);
}

// A method refusal persists until routing or the observer changes. Give the
// operator time to fix it while keeping the recorded inventory in error.
export function wordpressInventoryRetryAt(inventory: HostingInstallationView["inventory"] | undefined, now = Date.now()) {
  if (inventory?.error && inventory.incident) return Date.parse(inventory.incident.retryAt) || 0;
  if (!inventory?.error?.includes("(HTTP 405)")) return 0;
  const attempted = Date.parse(inventory.lastAttemptAt);
  return Number.isFinite(attempted) && attempted <= now + 30_000 ? attempted + 30 * 60_000 : 0;
}

export function wordpressObservationNeedsRefresh(site: HostingInstallationView, now = Date.now()) {
  if (site.ignored || site.missingSince || !site.observerConfigured || site.kind !== "wordpress") return false;
  const inventory = site.inventory;
  if (wordpressInventoryRetryAt(inventory, now) > now) return false;
  return !inventory || !!inventory.error || !observationIsFresh(inventory.observedAt, wordpressObservationLifetime - 10 * 60_000, now);
}

export function projectObservations(detail: ProjectObservationDetail, now = Date.now()) {
  const held = (provider: string, id: string) => detail.routing?.held?.includes(`${provider}:${id}`);
  const deployment = (provider: string, item: { id: string; connectionId: string; name: string; observedAt: string; connectionError: string | null; missingSince: string | null; configured: boolean }) => ({
    id: `${provider}:${item.connectionId}:${item.id}`, label: `${provider} · ${item.name}`, at: item.observedAt,
    status: deploymentStatus(item, now),
    refreshable: item.configured,
    due: item.configured && deploymentObservationNeedsRefresh(item, now),
    lifetime: deploymentObservationLifetime,
    expiredCatalogs: 0,
  } as const);
  return [
    ...(detail.vercel || []).filter(item => !item.excluded && !held("vercel", item.id)).map(item => deployment("Vercel", item)),
    ...(detail.railway || []).map(item => deployment("Railway", item)),
    ...(detail.hosting || []).filter(item => !item.ignored && !held("o2switch", item.id)).map(site => {
      const wordpress = site.kind === "wordpress";
      const inventory = site.inventory;
      const at = wordpress ? inventory?.observedAt : site.observedAt;
      const expiredCatalogs = wordpress && inventory
        ? [inventory.wordpress, ...inventory.plugins, ...inventory.themes].filter(item => item?.updateCheckedAt && !wordpressUpdateIsFresh(item, now)).length
        : 0;
      const status = site.missingSince ? "missing" : (wordpress ? inventory?.error : site.inspectionError) ? "error"
        : !at ? "unverified" : !observationIsFresh(at, wordpressObservationLifetime, now) ? "stale"
          : wordpress && (inventory?.collectionMode === "early" || inventory?.source !== "wordpress-observer") ? "partial" : "fresh";
      return {
        id: `o2switch:${site.id}`, label: `${wordpress ? "WordPress" : "o2switch"} · ${site.domains[0] || site.connectionName}`,
        incident: wordpress ? inventory?.incident : undefined,
        at, status, expiredCatalogs, refreshable: wordpress && site.observerConfigured && !site.missingSince,
        lifetime: wordpressObservationLifetime,
        due: wordpressObservationNeedsRefresh(site, now),
      } as const;
    }),
  ];
}
