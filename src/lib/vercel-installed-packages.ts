import { z } from "zod";

export const vigieInstalledTarget = {
  projectId: "8f19124d-6da3-466b-9c44-ac385bf060a7",
  remoteId: "prj_r43pgnpxl2UeE9yrz8l8Y6OuEdXo",
  origin: "https://vigie-azure.vercel.app",
  repository: "TheooLeroux/Vigie",
};

export const installedKey = (remoteId: string) => "vercel:installed-packages:1:" + remoteId;
export const installedReportKey = installedKey(vigieInstalledTarget.remoteId);
export const installedRoute = "/api/maintenance/installed-packages";
export const maxInstalledBytes = 512_000;
const semver = /^\d+\.\d+\.\d+(?:-[a-z0-9.-]+)?(?:\+[a-z0-9.-]+)?$/i;
export const installedDeployment = z.object({
  projectId: z.string().regex(/^prj_[\w]+$/).max(100),
  deploymentId: z.string().regex(/^dpl_[\w]+$/).max(100),
  commit: z.string().regex(/^[a-f0-9]{40}$/),
}).strict();
export const installedDigest = z.string().regex(/^[a-f0-9]{64}$/);
export const installedChallenge = installedDeployment.extend({ nonce: installedDigest }).strict();
const installedInventory = installedDeployment.extend({
  builtAt: z.iso.datetime(),
  nodeVersion: z.string().regex(semver).max(128),
  installedCount: z.number().int().positive(),
  packages: z.array(z.object({
    name: z.string().regex(/^(?:@[a-z0-9._-]+\/)?[a-z0-9._-]+$/i).max(214),
    version: z.string().regex(semver).max(128),
    instances: z.number().int().positive(),
  }).strict()).min(1).max(5000),
}).strict();
const countsMatch = (value: z.infer<typeof installedInventory>) =>
  value.installedCount === value.packages.reduce((count, item) => count + item.instances, 0) &&
  value.packages.length === new Set(value.packages.map(item => `${item.name}@${item.version}`)).size;
export const installedManifest = installedInventory.extend({
  schema: z.literal("vigie-npm-installed-v1"), npmVersion: z.string().regex(semver).max(128),
}).strict().refine(countsMatch, "Inventaire npm incohérent.");
export const installedBuildManifest = installedInventory.extend({
  schema: z.literal("vigie-build-installed-v2"), manager: z.enum(["npm", "pnpm"]),
  managerVersion: z.string().regex(semver).max(128), environment: z.enum(["production", "preview"]),
}).strict().refine(countsMatch, "Inventaire du build incohérent.");
export type InstalledDeployment = z.infer<typeof installedDeployment>;
export type InstalledManifest = z.infer<typeof installedManifest>;
export type InstalledReport = {
  checkedAt: string;
  runId: string | null;
  digest: string;
  manifest: InstalledManifest | z.infer<typeof installedBuildManifest>;
};

export function matchesInstalledDeployment(proof: InstalledDeployment, expected: InstalledDeployment) {
  return proof.projectId === expected.projectId && proof.deploymentId === expected.deploymentId && proof.commit === expected.commit;
}
