import { groupVulnerabilityReferences, severityOrder } from "./vulnerability-references";

export type DatabaseSourceStatus = "ok" | "not_configured" | "access_denied" | "unavailable" | "error";
export type DatabaseReading<T> = {
  status: DatabaseSourceStatus;
  checkedAt: string;
  lastSuccess?: { at: string; value: T };
};
export type DatabaseAdvisory = {
  id: string;
  aliases: string[];
  title: string;
  component: string;
  fixedIn: string[];
  url: string;
  severity: "critical" | "high" | "moderate" | "low" | "unknown";
};
export function extensionInventoryKey(extensions: readonly { name: string; version: string }[]) {
  return JSON.stringify(extensions.map(({ name, version }) => [name, version]));
}

export function databaseAdvisories(entries: readonly DatabaseAdvisory[]) {
  return groupVulnerabilityReferences(entries, item => item).map(({ ids, items }) => {
    const [item] = items.sort((a, b) => severityOrder.indexOf(a.severity) - severityOrder.indexOf(b.severity));
    return { ...item, id: [...ids].find(id => id.startsWith("CVE-")) ?? item.id,
      fixedIn: [...new Set(items.flatMap(entry => entry.fixedIn))] };
  }).sort((a, b) => severityOrder.indexOf(a.severity) - severityOrder.indexOf(b.severity) || a.id.localeCompare(b.id));
}

export class DatabaseSourceError extends Error {
  constructor(readonly status: DatabaseSourceStatus) { super(status); }
}

export async function readDatabaseSource<T>(last: DatabaseReading<T> | undefined, read: () => Promise<T>, onError: (error: unknown) => void): Promise<DatabaseReading<T>> {
  try {
    const value = await read();
    const at = new Date().toISOString();
    return { status: "ok", checkedAt: at, lastSuccess: { at, value } };
  } catch (error) {
    onError(error);
    return { status: error instanceof DatabaseSourceError ? error.status : "error", checkedAt: new Date().toISOString(), lastSuccess: last?.lastSuccess };
  }
}
