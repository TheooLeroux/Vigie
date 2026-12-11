import { railwayPostgresTarget } from "../src/lib/railway-postgres-monitor";

export const nesRailway = {
  provider: "railway",
  remoteId: "b318d717-ef03-44ca-8feb-f4e9eb6d6fe2",
  projectId: "f458d781-18cd-48d3-b65b-42372755dd04",
  entry: "scripts/backup-nes-railway.ts",
} as const;

export const vigieVercel = {
  provider: "vercel",
  remoteId: "prj_r43pgnpxl2UeE9yrz8l8Y6OuEdXo",
  projectId: "8f19124d-6da3-466b-9c44-ac385bf060a7",
  entry: "scripts/backup-vigie-vercel.ts",
} as const;

export const bilanRailway = {
  provider: "railway",
  remoteId: railwayPostgresTarget.railwayProjectId,
  projectId: railwayPostgresTarget.projectId,
  entry: "scripts/backup-bilan-railway.ts",
} as const;

export const francofilRailway = {
  provider: "railway",
  remoteId: "cf029577-7789-4110-97c0-0e3210589030",
  projectId: "829bf920-1a9c-4960-add6-109bedd2fb60",
  entry: "scripts/backup-francofil-railway.ts",
} as const;

export const platformBackupTargets = [nesRailway, vigieVercel, bilanRailway, francofilRailway];
export type PlatformBackupTarget = { provider: "railway" | "vercel"; remoteId: string; projectId: string };
