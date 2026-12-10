import type { DatabaseAdvisory, DatabaseReading } from "./database-monitor";

type NeonTarget = {
  ref: string;
  name: string;
  projectId: string;
  host: string;
  database: string;
  passwordKey: string;
};

export const neonTargets: readonly NeonTarget[] = [
  { ref: "young-math-33017006", name: "Vigie", projectId: "8f19124d-6da3-466b-9c44-ac385bf060a7",
    host: "ep-floral-pond-b9arhm2r.c-7.eu-central-1.aws.neon.tech", database: "vigie", passwordKey: "VIGIE_NEON_VIGIE_PASSWORD" },
  { ref: "hidden-queen-50171365", name: "Reporting Reborn", projectId: "49ac3d9a-bb98-4555-9ac7-233efb539f60",
    host: "ep-young-star-b98151eq.c-7.eu-central-1.aws.neon.tech", database: "neondb", passwordKey: "VIGIE_NEON_REPORTING_REBORN_PASSWORD" },
  { ref: "empty-term-24222148", name: "River Club Poker", projectId: "0de75801-f4c7-4afc-a0af-736722842c6f",
    host: "ep-shiny-dawn-b2b3yu7f.c-6.eu-central-1.aws.neon.tech", database: "neondb", passwordKey: "VIGIE_NEON_RIVER_CLUB_POKER_PASSWORD" },
];

export const neonMonitorRole = "vigie_neon_monitor";
export const neonMonitorInterval = 14 * 60_000;
// The host identifies the branch's compute. Changing the production branch requires
// revalidating its endpoint and dedicated login before attaching it to this report.
export const neonMonitorKey = (target: NeonTarget) => "database:neon:1:" + target.host + "/" + target.database;

export type NeonInventory = {
  version: string;
  major: number;
  build: string | null;
  elapsedMs: number;
  serverBits?: number;
  extensions: { name: string; version: string }[];
};

export type NeonReport = {
  checkedAt: string;
  runId: string | null;
  sql: DatabaseReading<NeonInventory>;
  postgres: DatabaseReading<{ version: string; items: DatabaseAdvisory[] }>;
  extensions: DatabaseReading<{ inventory: string; items: DatabaseAdvisory[]; uncovered: string[] }>;
};

export type ProjectNeonReport = { ref: string; report: NeonReport | null };

export function neonVersion(banner: string, versionNumber: number) {
  const major = Math.floor(versionNumber / 10_000);
  const version = major + "." + versionNumber % 10_000;
  const [release, build] = banner.split(" ", 2);
  if (!Number.isInteger(versionNumber) || major < 10 || release !== version) {
    throw new Error("Version PostgreSQL Neon non reconnue.");
  }
  return { version, major, build: build?.match(/^\(([a-f0-9]{7,40})\)$/i)?.[1] ?? null };
}
