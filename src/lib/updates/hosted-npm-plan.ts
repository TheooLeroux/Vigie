import { valid } from "semver";
export type HostedNpmPlan = {
  lockDigest?: string;
  node?: string;
  catalog?: { assessment: string; deployment: string; manifest: string; reduction?: import("./catalog-reduction").Reduction };
  commit: string;
  productionId: string;
  versions: Record<string, string>;
  overrides: Record<string, Record<string, string>>;
  allowances: { name: string; id: string; usage: string; severity: string }[];
};
export function catalogInput(plan: HostedNpmPlan) {
  return JSON.stringify({private:true,name:"vigie-catalog-check",version:"1.0.0",dependencies:plan.versions,overrides:plan.overrides});
}
export function catalogApp(manifest: Record<string, any>, plan: HostedNpmPlan) {
  pinHostedManifest(manifest, plan);
  manifest.overrides = plan.overrides;
  return JSON.stringify(manifest);
}
export function pinHostedManifest(manifest: Record<string, any>, plan: HostedNpmPlan) {
  const sections = [manifest.dependencies, manifest.devDependencies, manifest.optionalDependencies].filter(Boolean);
  const names = new Set(sections.flatMap((section) => Object.keys(section)));
  if (!names.size || names.size !== Object.keys(plan.versions).length)
    throw new Error("Inventaire direct différent du projet qualifié.");
  for (const section of sections)
    for (const name of Object.keys(section)) {
      if (!Object.hasOwn(plan.versions, name) || !valid(plan.versions[name]))
        throw new Error("Version npm non qualifiée : " + name);
      section[name] = plan.versions[name];
    }
  for (const [parent, children] of Object.entries(plan.overrides)) {
    if (!/^(@[\w.-]+\/)?[\w.-]+@\d+\.\d+\.\d+$/.test(parent)) throw new Error("Parent npm non qualifié.");
    for (const [child, version] of Object.entries(children)) {
      if (!/^(@[\w.-]+\/)?[\w.-]+$/.test(child) || !valid(version)) throw new Error("Correctif indirect non qualifié.");
    }
    manifest.overrides ??= {};
    manifest.overrides[parent] = { ...manifest.overrides[parent], ...children };
  }
}
