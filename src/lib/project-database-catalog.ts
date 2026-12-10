import { convexMonitorKey, convexTarget, type ConvexReport } from "./convex-monitor";
import { neonMonitorKey, neonTargets, type NeonReport } from "./neon-monitor";
import { railwayPostgresMonitorKey, railwayPostgresTarget, type RailwayPostgresReport } from "./railway-postgres-monitor";
import { supabaseMonitorKey, supabaseTargets, type SupabaseReport } from "./supabase-monitor";

type Reports = {
  supabase: SupabaseReport;
  neon: NeonReport;
  "railway-postgres": RailwayPostgresReport;
  convex: ConvexReport;
};
type MonitoredProvider = keyof Reports;
export type DatabaseProvider = MonitoredProvider | "postgres" | "other";

type Target = { id: string; provider: MonitoredProvider; name: string; reference: string; owners: readonly string[]; cacheKey: string };
export const databaseTargets: Target[] = [
  ...supabaseTargets.map(t => ({ id: "supabase:" + t.ref, provider: "supabase" as const, name: t.name, reference: t.ref, owners: t.projectIds, cacheKey: supabaseMonitorKey(t) })),
  ...neonTargets.map(t => ({ id: "neon:" + t.ref, provider: "neon" as const, name: t.name, reference: t.ref, owners: [t.projectId], cacheKey: neonMonitorKey(t) })),
  { id: "railway-postgres:" + railwayPostgresTarget.serviceId, provider: "railway-postgres", name: railwayPostgresTarget.name, reference: railwayPostgresTarget.serviceId,
    owners: [railwayPostgresTarget.projectId], cacheKey: railwayPostgresMonitorKey },
  { id: "convex:" + convexTarget.deployment, provider: "convex", name: "Francofil App", reference: convexTarget.deployment,
    owners: [convexTarget.projectId], cacheKey: convexMonitorKey },
];

export type DatabaseOption = Pick<Target, "id" | "provider" | "name" | "reference">;
type Block = { id: string; name: string; reference: string | null; linkId?: string };
export type ProjectDatabaseBlock =
  | (Block & { provider: DatabaseProvider; monitored: false })
  | { [P in MonitoredProvider]: Block & { provider: P; monitored: true; report: Reports[P] | null } }[MonitoredProvider];
