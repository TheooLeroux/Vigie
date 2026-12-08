import { z } from "zod";
import { parseLockfile, type ParsedComponent } from "../inventory";
import type { cpanelReadClient } from "./cpanel-read";

type VersionClient = Pick<ReturnType<typeof cpanelReadClient>, "list" | "readSource">;
type Evidence = { path: string; source: "installed" | "lockfile"; components: ParsedComponent[] };
const composerPackage = z.object({ name: z.string().min(1), version: z.string().min(1) });
const composerInstalled = z.union([
  z.array(composerPackage),
  z.object({ packages: z.array(composerPackage), "dev-package-names": z.array(z.string()).optional() }),
]);

export async function readO2switchVersions(client: VersionClient, documentRoot: string, dolibarr: boolean) {
  const evidence: Evidence[] = [];
  const issues: string[] = [];
  const names = ["vendor", "htdocs", "composer.json", "composer.lock", "package.json", "package-lock.json", "npm-shrinkwrap.json"];
  const base = (await client.list(documentRoot, names)).filter(entry => names.includes(entry.file));
  const nested = dolibarr && base.some(entry => entry.file === "htdocs" && entry.type === "dir");

  for (const prefix of nested ? ["", "htdocs/"] : [""]) {
    let entries = base;
    if (prefix) {
      try { entries = await client.list(documentRoot + "/htdocs", names); }
      catch { issues.push("htdocs : répertoire illisible."); continue; }
    }
    const hasFile = (name: string) => entries.some(entry => entry.file === name && entry.type === "file");
    let installedComposer = false;
    if (entries.some(entry => entry.file === "vendor" && entry.type === "dir")) {
      const path = prefix + "vendor/composer/installed.json";
      try {
        const composer = await client.list(documentRoot + "/" + prefix + "vendor", ["composer"]);
        if (composer.some(entry => entry.file === "composer" && entry.type === "dir")) {
          const files = await client.list(documentRoot + "/" + prefix + "vendor/composer", ["installed.json"]);
          if (files.some(entry => entry.file === "installed.json" && entry.type === "file")) {
            const installed = composerInstalled.parse(JSON.parse(await client.readSource(documentRoot, path)));
            const packages = Array.isArray(installed) ? installed : installed.packages;
            const devNames = Array.isArray(installed) ? undefined : installed["dev-package-names"];
            const development = new Set(devNames);
            const components = packages.length
              ? parseLockfile("composer.lock", JSON.stringify({
                packages: packages.filter(pkg => !development.has(pkg.name)),
                "packages-dev": packages.filter(pkg => development.has(pkg.name)),
              }))
              : [];
            evidence.push({ path, source: "installed", components: devNames ? components : components.map(pkg => ({ ...pkg, scope: "unknown" })) });
            installedComposer = true;
          }
        }
      } catch {
        issues.push(`${path} : inventaire installé illisible.`);
      }
    }

    const manifests = [
      { manifest: "composer.json", lock: hasFile("composer.lock") ? "composer.lock" : undefined, installed: installedComposer },
      { manifest: "package.json", lock: ["npm-shrinkwrap.json", "package-lock.json"].find(hasFile), installed: false },
    ];
    for (const { manifest, lock, installed } of manifests) {
      if (installed) continue;
      if (!lock) {
        if (hasFile(manifest)) issues.push(`${prefix}${manifest} : aucune version résolue vérifiable.`);
        continue;
      }
      const path = prefix + lock;
      try {
        const content = await client.readSource(documentRoot, path);
        evidence.push({ path, source: "lockfile", components: parseLockfile(lock, content) });
      } catch {
        issues.push(`${path} : versions résolues indisponibles.`);
      }
    }
  }

  for (const proof of evidence) {
    const exact = proof.components.filter(pkg => /^v?\d+(?:\.\d+){1,3}(?:[-+._][\w.+-]+)?$/i.test(pkg.version));
    if (exact.length !== proof.components.length) {
      issues.push(`${proof.path} : certains paquets ne déclarent aucune version exacte.`);
      proof.components = exact;
    }
  }
  if (!evidence.length && !issues.length) issues.push("Aucun inventaire de dépendances n’est présent dans le répertoire observé.");

  return { evidence, issues };
}
