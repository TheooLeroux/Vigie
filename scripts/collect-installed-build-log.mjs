import { execFileSync } from "node:child_process";
import { createCipheriv, createHash, createPublicKey, diffieHellman, generateKeyPairSync, hkdfSync, randomBytes } from "node:crypto";
import { readFile, readdir, realpath } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { gzipSync } from "node:zlib";

const recipient = "MCowBQYDK2VuAyEAhnZNA3f7QWT6KfKeQnZ/VNomEuaoJDm9xQh92VuJxXA=";
const context = Buffer.from("vigie:installed-build-log:v2");
const pattern = /^(?:@[a-z0-9._-]+\/)?[a-z0-9._-]+$/i;
const versionPattern = /^\d+\.\d+\.\d+(?:-[a-z0-9.-]+)?(?:\+[a-z0-9.-]+)?$/i;
function id(name, version) {
  if (typeof name !== "string" || typeof version !== "string" || name.length > 214 || version.length > 128 ||
      !pattern.test(name) || !versionPattern.test(version)) throw new Error("Manifeste installé non reconnu.");
  return name + "@" + version;
}

async function collect(root, manager) {
  const installation = await realpath(root), seen = new Set(), packages = new Map();
  async function visitModules(directory, required = false) {
    const entries = await readdir(directory, { withFileTypes: true }).catch(error => {
      if (!required && error.code === "ENOENT") return [];
      throw error;
    });
    for (const entry of entries) {
      if (entry.name.startsWith(".") || !(entry.isDirectory() || entry.isSymbolicLink())) continue;
      const path = join(directory, entry.name);
      if (entry.name.startsWith("@")) {
        const scope = await readdir(path, { withFileTypes: true }).catch(error => {
          if (error.code === "ENOENT" && entry.isSymbolicLink()) return [];
          throw error;
        });
        for (const scoped of scope) {
          if (scoped.isDirectory() || scoped.isSymbolicLink()) await visitPackage(join(path, scoped.name));
        }
      } else {
        await visitPackage(path);
      }
    }
  }
  async function visitPackage(path) {
    const target = await realpath(path).catch(error => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    if (!target) return;
    const location = relative(installation, target);
    if (!location || location === ".." || location.startsWith(".." + sep) || isAbsolute(location)) {
      throw new Error("Paquet installé hors du périmètre contrôlé.");
    }
    if (seen.has(target)) return;
    seen.add(target);
    const file = await readFile(join(target, "package.json"), "utf8").catch(error => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    if (file !== null) {
      const { name, version } = JSON.parse(file);
      const key = id(name, version), previous = packages.get(key);
      if (previous) previous.instances++;
      else packages.set(key, { name, version, instances: 1 });
    }
    await visitModules(join(target, "node_modules"));
  }

  await visitModules(join(installation, "node_modules"), true);
  if (manager === "pnpm") {
    const store = join(installation, "node_modules", ".pnpm");
    const dirs = await readdir(store, { withFileTypes: true }).catch(error => {
      if (error.code === "ENOENT") return [];
      throw error;
    });
    for (const dir of dirs) {
      if (!dir.name.startsWith(".") && dir.isDirectory() && dir.name !== "node_modules") {
        await visitModules(join(store, dir.name, "node_modules"));
      }
    }
  }
  if (!packages.size) throw new Error("Installation vide.");
  return { installedCount: [...packages.values()].reduce((count, item) => count + item.instances, 0), packages, seen };
}

function npmPackageId(pkg) {
  return id(pkg.group && !pkg.name.startsWith("@") ? pkg.group + "/" + pkg.name : pkg.name, pkg.version);
}

async function assertInventory(manager, cwd, packages, seen) {
  if (manager === "npm") {
    const sbom = JSON.parse(execFileSync("npm", ["sbom", "--sbom-format=cyclonedx", "--package-lock-only=false",
      "--include=dev", "--include=optional", "--include=peer"], { cwd, encoding: "utf8", maxBuffer: 8_000_000, timeout: 45_000, stdio: ["ignore", "pipe", "pipe"] }));
    if (sbom.bomFormat !== "CycloneDX" || !Array.isArray(sbom.components)) throw new Error("SBOM npm non reconnu.");
    const expected = new Set(sbom.components.map(npmPackageId));
    if (expected.size !== packages.size || [...packages.keys()].some(key => !expected.has(key))) {
      return "divergent";
    }
    return;
  }
  const projects = JSON.parse(execFileSync("pnpm", ["list", "--recursive", "--depth", "Infinity", "--json"], {
    cwd, encoding: "utf8", maxBuffer: 32_000_000, timeout: 45_000, stdio: ["ignore", "pipe", "pipe"],
  }));
  if (!Array.isArray(projects) || !projects.length) throw new Error("Arbre pnpm indisponible.");
  const resolvePaths = new Map();
  async function check(node) {
    for (const group of [node.dependencies, node.devDependencies, node.optionalDependencies]) {
      for (const child of Object.values(group ?? {})) {
        const path = typeof child.path === "string" && child.path;
        if (!path) continue; // Résolution de verrou sans paquet matérialisé.
        if (!resolvePaths.has(path)) resolvePaths.set(path, realpath(path).catch(error => {
          if (error.code === "ENOENT") return null;
          throw error;
        }));
        const actual = await resolvePaths.get(path);
        if (actual && !seen.has(actual)) throw new Error("Paquet pnpm hors de l’inventaire physique.");
        await check(child);
      }
    }
  }
  for (const project of projects) await check(project);
}

async function installedInventory(cwd, manager, allowPartial = false) {
  const version = execFileSync(manager, ["--version"], { cwd, encoding: "utf8", timeout: 10_000, stdio: ["ignore", "pipe", "pipe"] }).trim();
  if (!versionPattern.test(version)) throw new Error("Version du gestionnaire non reconnue.");
  const { packages, installedCount, seen } = await collect(cwd, manager);
  let graph;
  try {
    graph = await assertInventory(manager, cwd, packages, seen);
    if (graph && !allowPartial) throw new Error("Le SBOM npm et les manifestes installés divergent.");
  } catch (error) {
    if (!Array.isArray(error?.output) && !["ENOENT", "ETIMEDOUT", "ENOBUFS"].includes(error?.code)) throw error;
    // The dependency graph command can refuse peer conflicts or configured workspace selectors.
    // The completed filesystem traversal remains the source for every materialized package.
    console.log("Vigie · inventaire des manifestes installés · contrôle du graphe indisponible.");
    if (allowPartial) graph = "unavailable";
  }
  return { ...(graph && { graph }), builtAt: new Date().toISOString(), nodeVersion: process.versions.node, manager, managerVersion: version, installedCount,
    packages: [...packages.entries()].sort(([a],[b]) => a < b ? -1 : a > b ? 1 : 0).map(([, item]) => item) };
}

export function writeBuildLog(manifest, key = recipient, emit = console.log) {
  const compressed = gzipSync(JSON.stringify(manifest));
  if (compressed.length > 60_000 || manifest.packages.length > 5000) throw new Error("Inventaire trop volumineux.");
  const salt = randomBytes(12);
  const { publicKey, privateKey } = generateKeyPairSync("x25519");
  const shared = diffieHellman({ privateKey, publicKey: createPublicKey({ key: Buffer.from(key, "base64"), type: "spki", format: "der" }) });
  const encryptionKey = Buffer.from(hkdfSync("sha256", shared, salt, context, 32));
  const cipher = createCipheriv("aes-256-gcm", encryptionKey, salt);
  cipher.setAAD(context);
  const sealed = Buffer.concat([publicKey.export({ type: "spki", format: "der" }), salt,
    cipher.update(compressed), cipher.final(), cipher.getAuthTag()]).toString("base64url");
  const digest = createHash("sha256").update(sealed).digest("hex");
  const chunks = sealed.match(/.{1,900}/g);
  chunks.forEach((part, index) => emit(`VIGIE_INSTALLED_V2 ${digest} ${index + 1}/${chunks.length} ${part}`));
  emit(`Vigie · ${manifest.packages.length} couples nom/version relevés sur ${manifest.installedCount} paquets installés avec ${manifest.manager}.`);
}

export async function collectInstalledBuildLog() {
  const { VERCEL, VERCEL_ENV: environment, VERCEL_PROJECT_ID: projectId, VERCEL_DEPLOYMENT_ID: deploymentId,
    VERCEL_GIT_COMMIT_SHA: commit, npm_config_user_agent: userAgent } = process.env;
  if (VERCEL !== "1" || !["preview", "production"].includes(environment)) return;
  if (!/^prj_[\w]+$/.test(projectId ?? "") || !/^dpl_[\w]+$/.test(deploymentId ?? "") || !/^[a-f0-9]{40}$/.test(commit ?? "")) {
    throw new Error("Identité du build Vercel indisponible.");
  }
  const cwd = resolve(".");
  const manager = userAgent?.startsWith("pnpm/") || await realpath(join(cwd, "node_modules", ".pnpm")).then(() => true).catch(() => false) ? "pnpm" : "npm";
  writeBuildLog({ schema: "vigie-build-installed-v2", projectId, deploymentId, commit, environment, ...await installedInventory(cwd, manager, true) });
}

export async function collectRailwayInstalledBuildLog(requestId, lockName, key) {
  if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(requestId) ||
      !["package-lock.json", "npm-shrinkwrap.json"].includes(lockName)) throw new Error("Publication Railway non identifiée.");
  const cwd = resolve(".");
  const lockHash = createHash("sha256").update(await readFile(join(cwd, lockName))).digest("hex");
  writeBuildLog({ schema: "vigie-railway-installed-v1", requestId, lockHash, ...await installedInventory(cwd, "npm") }, key);
}
// The dedicated npm update worker calls the export once, after all installations and tests.
if (process.argv[1]?.endsWith("collect-installed-build-log.mjs") && !process.env.VIGIE_NPM_WORKER) {
  collectInstalledBuildLog().catch(error => {
    const safe = error?.message?.match(/^(Identité du build|Installation vide|Le SBOM npm|Arbre pnpm|Paquet pnpm|Manifeste installé|Paquet installé|Version du gestionnaire|Inventaire trop|SBOM npm)/)?.[0]
      ?? (["ENOENT", "EACCES", "ENOTDIR", "ETIMEDOUT", "ENOBUFS"].includes(error?.code) ? error.code : null);
    console.warn("Vigie · relevé des paquets du build incomplet" + (safe ? " · " + safe : "") + ".");
  });
}
