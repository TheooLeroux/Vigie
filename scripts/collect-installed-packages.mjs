import { execFileSync } from "node:child_process";
import { mkdir, readFile, readdir, realpath, rename, rm, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const namePattern = /^(?:@[a-z0-9._-]+\/)?[a-z0-9._-]+$/i;
const versionPattern = /^\d+\.\d+\.\d+(?:-[a-z0-9.-]+)?(?:\+[a-z0-9.-]+)?$/i;
const pair = (name, version) => {
  if (!namePattern.test(name ?? "") || !versionPattern.test(version ?? "") || name.length > 214 || version.length > 128) {
    throw new Error("Manifeste npm installé non reconnu.");
  }
  return `${name}@${version}`;
};

export async function collectInstalledPackages(root, components) {
  const installation = await realpath(root);
  const seen = new Set();
  const packages = new Map();
  async function visitModules(directory, required = false) {
    const entries = await readdir(directory, { withFileTypes: true }).catch(error => {
      if (!required && error.code === "ENOENT") return [];
      throw error;
    });
    for (const entry of entries) {
      if (entry.name.startsWith(".") || !(entry.isDirectory() || entry.isSymbolicLink())) continue;
      const path = join(directory, entry.name);
      if (entry.name.startsWith("@")) {
        for (const scoped of await readdir(path, { withFileTypes: true })) {
          if (scoped.isDirectory() || scoped.isSymbolicLink()) await visitPackage(join(path, scoped.name));
        }
      } else {
        await visitPackage(path);
      }
    }
  }
  async function visitPackage(path) {
    const target = await realpath(path);
    const location = relative(installation, target);
    if (!location || location === ".." || location.startsWith(".." + sep) || isAbsolute(location)) {
      throw new Error("Paquet installé en dehors du répertoire contrôlé.");
    }
    if (seen.has(target)) return;
    seen.add(target);
    const { name, version } = JSON.parse(await readFile(join(target, "package.json"), "utf8"));
    const id = pair(name, version);
    const existing = packages.get(id);
    if (existing) existing.instances++;
    else packages.set(id, { name, version, instances: 1 });
    await visitModules(join(target, "node_modules"));
  }

  await visitModules(join(installation, "node_modules"), true);
  const expected = new Set(components.map(({ name, group, version }) => pair(group && !name.startsWith("@") ? group + "/" + name : name, version)));
  if (!packages.size || expected.size !== packages.size || [...packages.keys()].some(id => !expected.has(id))) {
    throw new Error("Le SBOM npm et les manifestes installés ne donnent pas les mêmes versions.");
  }
  const sorted = [...packages.entries()].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([, item]) => item);
  return { packages: sorted, installedCount: seen.size };
}

async function main() {
  const filename = resolve("generated/vercel-installed-packages.json");
  await rm(filename, { force: true });
  const { VERCEL, VERCEL_ENV, VERCEL_PROJECT_ID: projectId, VERCEL_DEPLOYMENT_ID: deploymentId,
    VERCEL_GIT_COMMIT_SHA: commit, npm_execpath: npm } = process.env;
  if (VERCEL !== "1" || VERCEL_ENV !== "production") return;
  if (!/^prj_[\w]+$/.test(projectId ?? "") || !/^dpl_[\w]+$/.test(deploymentId ?? "") || !/^[a-f0-9]{40}$/.test(commit ?? "") || !npm) {
    throw new Error("Identité du build Vercel ou du gestionnaire npm indisponible.");
  }
  const cli = (args, maxBuffer = 8_000_000) => execFileSync(process.execPath, [npm, ...args], {
    encoding: "utf8", maxBuffer, timeout: 45_000, stdio: ["ignore", "pipe", "pipe"], windowsHide: true,
  });
  const npmVersion = cli(["--version"], 8_000).trim();
  const sbom = JSON.parse(cli(["sbom", "--sbom-format=cyclonedx", "--package-lock-only=false", "--include=dev", "--include=optional", "--include=peer"]));
  if (sbom.bomFormat !== "CycloneDX" || !Array.isArray(sbom.components)) throw new Error("SBOM npm non reconnu.");
  const inventory = await collectInstalledPackages(process.cwd(), sbom.components);
  const proof = { schema: "vigie-npm-installed-v1", projectId, deploymentId, commit, builtAt: new Date().toISOString(),
    nodeVersion: process.versions.node, npmVersion, ...inventory };
  await mkdir(dirname(filename), { recursive: true });
  await writeFile(filename + ".tmp", JSON.stringify(proof));
  await rename(filename + ".tmp", filename);
  console.log(`Vigie · ${inventory.packages.length} couples nom/version concordent avec ${inventory.installedCount} paquets installés.`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(() => {
    console.error("Vigie · l’inventaire npm de ce build n’a pas pu être confirmé.");
  });
}
