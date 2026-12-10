import { z } from "zod";

export const vigieInstalledTarget = {
  projectId: "8f19124d-6da3-466b-9c44-ac385bf060a7",
  remoteId: "prj_r43pgnpxl2UeE9yrz8l8Y6OuEdXo",
  origin: "https://vigie-azure.vercel.app",
  repository: "TheooLeroux/Vigie",
};

export const installedReportKey = "vercel:installed-packages:1:" + vigieInstalledTarget.remoteId;
export const installedRoute = "/api/maintenance/installed-packages";
export const installedFile = "generated/vercel-installed-packages.json";
export const maxInstalledBytes = 512_000;
const semver = /^\d+\.\d+\.\d+(?:-[a-z0-9.-]+)?(?:\+[a-z0-9.-]+)?$/i;
export const installedDeployment = z.object({
  projectId: z.string().regex(/^prj_[\w]+$/).max(100),
  deploymentId: z.string().regex(/^dpl_[\w]+$/).max(100),
  commit: z.string().regex(/^[a-f0-9]{40}$/),
}).strict();
export const installedDigest = z.string().regex(/^[a-f0-9]{64}$/);
export const installedChallenge = installedDeployment.extend({ nonce: installedDigest }).strict();
export const installedManifest = installedDeployment.extend({
  schema: z.literal("vigie-npm-installed-v1"),
  builtAt: z.iso.datetime(),
  nodeVersion: z.string().regex(semver).max(128),
  npmVersion: z.string().regex(semver).max(128),
  installedCount: z.number().int().positive(),
  packages: z.array(z.object({
    name: z.string().regex(/^(?:@[a-z0-9._-]+\/)?[a-z0-9._-]+$/i).max(214),
    version: z.string().regex(semver).max(128),
    instances: z.number().int().positive(),
  }).strict()).min(1).max(5000),
}).strict().refine(value =>
  value.installedCount === value.packages.reduce((count, item) => count + item.instances, 0) &&
  value.packages.length === new Set(value.packages.map(item => `${item.name}@${item.version}`)).size,
  "Inventaire npm incohérent.",
);
export type InstalledDeployment = z.infer<typeof installedDeployment>;
export type InstalledManifest = z.infer<typeof installedManifest>;
export type InstalledReport = {
  checkedAt: string;
  runId: string | null;
  digest: string;
  manifest: InstalledManifest;
};

export function matchesInstalledDeployment(proof: InstalledDeployment, expected: InstalledDeployment) {
  return proof.projectId === expected.projectId && proof.deploymentId === expected.deploymentId && proof.commit === expected.commit;
}
