export type SupabaseTarget = {
  ref: string;
  name: string;
  projectIds: readonly [string, ...string[]];
  poolerHost: string;
  passwordKey: string;
  managementKey: string;
  role?: string;
};

const fleetManagement = "VIGIE_SUPABASE_FLEET_MANAGEMENT_TOKEN";
export const supabaseTargets: readonly SupabaseTarget[] = [
  { ref: "yaakyyvqcdsizchkiozq", name: "NES App", projectIds: ["f458d781-18cd-48d3-b65b-42372755dd04"],
    poolerHost: "aws-0-eu-west-3.pooler.supabase.com", role: "vigie_nes_monitor",
    passwordKey: "VIGIE_NES_SUPABASE_PASSWORD", managementKey: "VIGIE_NES_SUPABASE_MANAGEMENT_TOKEN" },
  { ref: "diwdziaptxrnsxxmlbqt", name: "3dquote", projectIds: ["084da146-2516-4842-a5a5-bb3a73330097"],
    poolerHost: "aws-1-eu-west-3.pooler.supabase.com", passwordKey: "VIGIE_SUPABASE_3DQUOTE_PASSWORD", managementKey: fleetManagement },
  { ref: "dvtmgqgrgvpvhqtmgcsb", name: "Tokoia", projectIds: ["1013399e-d24c-4b0b-a479-07e4b23d3c2e"],
    poolerHost: "aws-1-eu-central-2.pooler.supabase.com", passwordKey: "VIGIE_SUPABASE_TOKOIA_PASSWORD", managementKey: fleetManagement },
  { ref: "gphhxfumssditgpxbijf", name: "Les Cabines", projectIds: ["ce041d7f-bc5e-4a5b-8da0-b94c536f8cd1"],
    poolerHost: "aws-0-eu-west-3.pooler.supabase.com", passwordKey: "VIGIE_SUPABASE_LES_CABINES_PASSWORD", managementKey: fleetManagement },

];

export const supabaseMonitorKeyPrefix = "database:supabase:1:";
// Keep the original NES App key and share one report when several projects use a base.
export const supabaseMonitorKey = (target: SupabaseTarget) => supabaseMonitorKeyPrefix + target.projectIds[0];
export const supabaseMonitorInterval = 14 * 60_000;

export type ProjectSupabaseReport = { ref: string; report: SupabaseReport | null };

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
  serverBits?: number;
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
