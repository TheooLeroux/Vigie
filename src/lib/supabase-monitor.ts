export const nesAppSupabase = {
  projectId: "f458d781-18cd-48d3-b65b-42372755dd04",
  projectRef: "yaakyyvqcdsizchkiozq",
  host: "aws-0-eu-west-3.pooler.supabase.com",
  database: "postgres",
  user: "vigie_nes_monitor",
} as const;

export const supabaseMonitorKeyPrefix = "database:supabase:1:";
export const nesSupabaseMonitorKey = supabaseMonitorKeyPrefix + nesAppSupabase.projectId;
export const supabaseMonitorInterval = 14 * 60_000;

export type SupabaseSourceStatus = "ok" | "not_configured" | "access_denied" | "unavailable" | "error";
export type SupabaseReading<T> = {
  status: SupabaseSourceStatus;
  checkedAt: string;
  lastSuccess?: { at: string; value: T };
};
export type SupabaseInventory = {
  version: string;
  major: number;
  elapsedMs: number;
  extensions: { name: string; version: string; availableVersions: string[] }[];
};
export type SupabaseBuild = { version: string; status: string };
export type SupabaseAdvisory = {
  id: string;
  aliases: string[];
  title: string;
  component: string;
  fixedIn: string[];
  url: string;
  severity: "critical" | "high" | "moderate" | "low" | "unknown";
};
export type SupabaseDiagnostics = {
  postgresUpgrade: boolean;
  checks: { id: string; title: string; level: "ERROR" | "WARN" | "INFO"; objects: number; url?: string }[];
  partial: boolean;
};
export type SupabaseReport = {
  checkedAt: string;
  runId: string | null;
  sql: SupabaseReading<SupabaseInventory>;
  build: SupabaseReading<SupabaseBuild>;
  advisors: SupabaseReading<SupabaseDiagnostics>;
  postgres: SupabaseReading<{ version: string; items: SupabaseAdvisory[] }>;
  extensions: SupabaseReading<{ inventory: string; items: SupabaseAdvisory[]; uncovered: string[] }>;
};

export function extensionInventoryKey(extensions: SupabaseInventory["extensions"]) {
  return JSON.stringify(extensions.map(({ name, version }) => [name, version]));
}
