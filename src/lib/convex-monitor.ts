import type { DatabaseReading } from "./database-monitor";

export const convexTarget = {
  projectId: "829bf920-1a9c-4960-add6-109bedd2fb60",
  railwayProjectId: "cf029577-7789-4110-97c0-0e3210589030",
  environmentId: "94c05ada-3169-43a9-9e13-cae4856e9177",
  frontendId: "b6a172e1-4ba4-43e6-8e5e-5cd95f4bfd8a",
  monitorId: "a95e175e-f9b4-479f-94ae-83aeadc89638",
  deployment: "effervescent-kudu-517",
};

export const convexMonitorKey = "database:convex:1:" + convexTarget.deployment;
export const convexMonitorInterval = 14 * 60_000;

export type ConvexObservation = {
  deployment: string;
  elapsedMs: number;
  functionCount: number;
  version: string | null;
  build: string | null;
};

export type ConvexReport = {
  checkedAt: string;
  runId: string | null;
  api: DatabaseReading<ConvexObservation>;
};
