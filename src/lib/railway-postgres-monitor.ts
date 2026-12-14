import type { DatabaseAdvisory, DatabaseReading } from "./database-monitor";

export const railwayPostgresTarget = {
  projectId: "bf8e68db-d6fb-4246-a52a-514d8cb1532d",
  railwayProjectId: "c4ba69df-4103-4edd-9ffd-dc1673c466f2",
  environmentId: "bd404a3b-b4a7-4d66-b938-8bbef902d202",
  serviceId: "07d479c6-e05a-4778-bfb6-8595306fe0eb",
  name: "Postgres",
};

export const secondaryPostgresId = "44ef2bf4-f57a-4905-ab9a-248e91f6037e";
export const railwayPostgresMonitorKey = "database:railway-postgres:1:" + railwayPostgresTarget.serviceId;
export const railwayPostgresMonitorInterval = 14 * 60_000;

export type RailwayPostgresImage = {
  deploymentId: string;
  digest: string;
  version: string;
  build: string;
};

export type RailwayPostgresReport = {
  checkedAt: string;
  runId: string | null;
  image: DatabaseReading<RailwayPostgresImage>;
  advisories: DatabaseReading<{ digest: string; items: DatabaseAdvisory[] }>;
};
