import { createHash } from "node:crypto";
import { chmod, copyFile, lstat, mkdir, mkdtemp, open, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { ApiError } from "../http";
import { deployedImageReference } from "../image-reference";
import { readRailwayProbe, withRailwaySftp } from "./docker-node";
import { runCommand } from "./process";
import { caddyModule } from "./railway-caddy-build";

type VersionTarget = { provider: "railway"; connectionId: string; remoteId: string; environmentId: string; root: string | null };
export type InstalledPackage = { name: string; version: string; ecosystem: string };
const maxPackages = 4000;
const runtimeNames = ["node", "python3", "php", "ruby", "java", "postgres", "psql", "tailscale", "caddy", "nginx", "bun", "deno"] as const;
const packageName = /^[a-z0-9@][a-z0-9@/_.+:-]{0,299}$/i;
const packageVersion = /^v?[0-9][a-z0-9_.+~:-]{0,149}$/i;
const preciseRuntime = /(?:^|[\s"])(v?\d+\.\d+(?:\.\d+){0,2}(?:[-+._][a-z0-9][a-z0-9._+-]*)?)(?=[\s",)]|$)/i;
const quote = (value: string) => "'" + value.replace(/'/g, "'\\''") + "'";

// Inspect metadata files within installed dependency trees, including pnpm's store.
// The command prints only package names and versions, and never loads project modules.
const nodePackages = String.raw`const fs = require("node:fs"), path = require("node:path");
const roots = new Set(JSON.parse(process.argv[1]));
roots.add(process.cwd());
for (const pid of fs.readdirSync("/proc").filter(name => /^\d+$/.test(name)).slice(0, 256)) {
  if (+pid === process.pid) continue;
  try {
    if (/\/(?:node|nodejs)(?: \(deleted\))?$/.test(fs.readlinkSync("/proc/" + pid + "/exe"))) {
      roots.add(fs.readlinkSync("/proc/" + pid + "/cwd"));
    }
  } catch (error) {
    // Processes can exit during the read and some users cannot inspect every PID.
  }
}
const visited = new Set(), packages = new Set();
const moduleRoots = new Set(), physicalRoots = new Set(), discoveredModules = new Set(), applicationRoots = new Set();
let complete = true, examined = 0, found = 0, declaredDependencies = false, unplugged = false;
const namePattern = /^(?:@[a-z0-9_.-]+\/)?[a-z0-9_.-]+$/i;
const versionPattern = /^\d+\.\d+\.\d+(?:[-+][a-z0-9.+-]+)?$/i;
function readPackage(file) {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const info = fs.fstatSync(fd);
    if (!info.isFile() || info.size > 65536) throw Error();
    const bytes = Buffer.alloc(info.size + 1);
    const count = fs.readSync(fd, bytes, 0, bytes.length, null);
    if (count !== info.size) throw Error();
    return JSON.parse(bytes.subarray(0, count).toString("utf8"));
  } finally { fs.closeSync(fd); }
}
function entries(dir) {
  try { return fs.readdirSync(dir, { withFileTypes: true }); }
  catch (error) { if (error.code !== "ENOENT") complete = false; return []; }
}
function inInstalledTree(dir) {
  for (const root of physicalRoots) if (dir === root || dir.startsWith(root + "/")) return true;
  return false;
}
function inApplication(dir) {
  for (const root of applicationRoots) if (dir.startsWith(root + "/")) return true;
  return false;
}
function walk(dir, depth) {
  if (depth > 20 || examined >= 8000 || packages.size >= 3000) { complete = false; return; }
  let real;
  try { real = fs.realpathSync(dir); }
  catch (error) { if (error.code !== "ENOENT") complete = false; return; }
  if (!inInstalledTree(real)) { complete = false; return; }
  if (visited.has(real)) return;
  visited.add(real);
  const names = entries(real).map(entry => entry.name).sort();
  if (names.includes(".pnpm")) {
    const store = entries(path.join(real, ".pnpm")).filter(entry => entry.isDirectory() || entry.isSymbolicLink());
    for (const name of store.map(entry => entry.name).sort()) {
      if (name.startsWith(".")) continue;
      if (++examined > 8000) { complete = false; break; }
      walk(path.join(real, ".pnpm", name, "node_modules"), depth + 1);
    }
  }
  for (const name of names) {
    if (name.startsWith(".")) continue;
    if (++examined > 8000 || packages.size >= 3000) { complete = false; break; }
    const location = path.join(real, name);
    if (name.startsWith("@")) { walk(location, depth + 1); continue; }
    if (!namePattern.test(name)) continue;
    try {
      const pkgPath = fs.realpathSync(location);
      if (!inInstalledTree(pkgPath) && !inApplication(pkgPath)) { complete = false; continue; }
      if (!fs.statSync(pkgPath).isDirectory()) continue;
      const pkg = readPackage(path.join(pkgPath, "package.json"));
      if (typeof pkg.name === "string" && namePattern.test(pkg.name) && typeof pkg.version === "string" && versionPattern.test(pkg.version)) {
        packages.add("package\tnpm\t" + pkg.name + "\t" + pkg.version);
      } else complete = false;
      const nested = path.join(pkgPath, "node_modules");
      if (!inInstalledTree(nested)) {
        const canonical = fs.realpathSync(nested);
        if (canonical === nested) physicalRoots.add(canonical);
      }
      walk(nested, depth + 1);
    } catch (error) { if (error.code !== "ENOENT") complete = false; }
  }
}
for (const root of roots) {
  if (!path.isAbsolute(root)) continue;
  try {
    if (root !== "/" && fs.realpathSync(root) === root) applicationRoots.add(root);
    const manifest = readPackage(path.join(root, "package.json"));
    if (Object.keys(manifest.dependencies ?? {}).length) declaredDependencies = true;
  } catch (error) { if (error.code !== "ENOENT") complete = false; }
  if (fs.existsSync(path.join(root, ".pnp.cjs")) || fs.existsSync(path.join(root, ".pnp.data.json"))) unplugged = true;
  for (let dir = root; !moduleRoots.has(dir); dir = path.dirname(dir)) {
    moduleRoots.add(dir);
    if (dir === "/") break;
  }
}
for (const root of moduleRoots) {
  const modules = path.join(root, "node_modules");
  try {
    const base = fs.realpathSync(modules);
    discoveredModules.add(base);
    if (base === modules) physicalRoots.add(base);
  } catch (error) { if (error.code !== "ENOENT") complete = false; }
}
for (const base of discoveredModules) {
  if (!inInstalledTree(base)) { complete = false; continue; }
  found++;
  walk(base, 0);
}
for (const pkg of [...packages].sort()) console.log(pkg);
console.log("node-packages\t" + (!complete || unplugged ? "partial" : found && packages.size ? "read" : declaredDependencies ? "missing" : "not-observed"));`;

export function railwayVersionsCommand(nonce: string, root: string | null) {
  if (!z.uuid().safeParse(nonce).success) throw new ApiError("Identifiant de relevé Railway invalide.");
  const roots = ["/app", "/usr/src/app", "/workspace"];
  const relative = root?.replace(/^\/+|\/+$/g, "");
  if (relative && /^[\w./ -]+$/.test(relative) && !relative.split("/").some(part => !part || part === "." || part === "..")) {
    roots.unshift("/app/" + relative);
  }
  const dpkgFormat = ["db:Status-Status", "Package", "Version"].map(field => "$" + "{" + field + "}").join("\\t") + "\\n";
  return [
    "export LC_ALL=C",
    "unset NODE_OPTIONS NODE_PATH",
    "printf 'identity\\t%s\\t%s\\t%s\\t%s\\n' " + quote(nonce) + ' "$RAILWAY_DEPLOYMENT_ID" "$RAILWAY_SERVICE_ID" "$RAILWAY_ENVIRONMENT_ID"',
    "for tool in " + runtimeNames.join(" ") + "; do",
    '  command -v "$tool" >/dev/null 2>&1 || continue',
    '  case "$tool" in tailscale|caddy) arg=version;; java) arg=-version;; *) arg=--version;; esac',
    '  value=$("$tool" "$arg" 2>&1 | head -n 1)',
    '  printf "runtime\\t%s\\t%s\\n" "$tool" "$value"',
    "done",
    "if command -v dpkg-query >/dev/null 2>&1; then",
    "  dpkg-query -W -f=" + quote(dpkgFormat) + String.raw` 2>/dev/null | awk -F '\t' '$1=="installed" { print "package\tdeb\t" $2 "\t" $3 }'`,
    "fi",
    "if test -r /lib/apk/db/installed; then",
    String.raw`  awk '/^P:/{p=substr($0,3)}/^V:/{if(p!="") print "package\tapk\t" p "\t" substr($0,3);p=""}' /lib/apk/db/installed`,
    "fi",
    "if command -v node >/dev/null 2>&1; then",
    "  node -e " + quote(nodePackages) + " " + quote(JSON.stringify(roots)) + " 2>/dev/null || printf 'node-packages\\tpartial\\n'",
    "fi",
  ].join("\n");
}

export function parseRailwayVersions(output: string, nonce: string, target: Pick<VersionTarget, "remoteId" | "environmentId">, deploymentId: string) {
  if (Buffer.byteLength(output) > 2_000_000) throw new ApiError("Inventaire du conteneur trop volumineux.");
  const [identity, ...lines] = output.trimEnd().split(/\r?\n/);
  if (identity !== ["identity", nonce, deploymentId, target.remoteId, target.environmentId].join("\t")) {
    throw new ApiError("Le relevé ne correspond pas au service, à l’environnement et au déploiement Railway attendus.");
  }
  const runtimes: { name: string; version: string }[] = [];
  const packages = new Map<string, InstalledPackage>();
  let nodePackages: "read" | "missing" | "partial" | "not-observed" | null = null;
  for (const line of lines) {
    const [type, name, value, version] = line.split("\t");
    if (type === "runtime" && runtimeNames.some(runtime => runtime === name)) {
      const precise = preciseRuntime.exec(value ?? "")?.[1];
      if (precise) runtimes.push({ name, version: precise.replace(/^v/, "") });
    } else if (type === "package" && ["npm", "deb", "apk"].includes(name) && packageName.test(value ?? "") && packageVersion.test(version ?? "")) {
      packages.set([name, value, version].join(":"), { ecosystem: name, name: value, version });
    } else if (type === "node-packages" && (name === "read" || name === "missing" || name === "partial" || name === "not-observed")) nodePackages = name;
  }
  return { runtimes, packages: [...packages.values()].slice(0, maxPackages), nodePackages, truncated: packages.size > maxPackages };
}

export function readRailwayContainerVersions(target: VersionTarget, deploymentId: string) {
  return readRailwayProbe(target, deploymentId, {
    maxInstances: 4,
    command: nonce => railwayVersionsCommand(nonce, target.root),
    parse: (output, nonce) => parseRailwayVersions(output, nonce, target, deploymentId),
  });
}

async function readImageInventory(folder: string, options: string[], input: string, execute: typeof runCommand, binaries?: ReadonlySet<string>) {
  const path = join(folder, "sbom.json");
  await execute("trivy", [...options, "--format", "cyclonedx", "--output", path, "--quiet", "--cache-dir", folder, "--timeout=80s", input], {
    cwd: folder, env: { NODE_ENV: "production", PATH: process.env.PATH, HOME: folder, TMPDIR: folder, DOCKER_CONFIG: folder }, timeout: 90_000,
  });
  const info = await lstat(path);
  if (!info.isFile() || info.size > 24 * 1024 * 1024) throw new ApiError("Inventaire d’image Railway trop volumineux.");
  const sbom = z.object({
    bomFormat: z.literal("CycloneDX"),
    components: z.array(z.object({ name: z.string(), type: z.string().optional(), version: z.string().optional(), purl: z.string().optional() })).max(30000).optional(),
  }).parse(JSON.parse(await readFile(path, "utf8")));
  const packages = new Map<string, InstalledPackage>();
  const unversioned = new Set<string>();
  const identified = new Set<string>();
  for (const pkg of sbom.components ?? []) {
    if (binaries && pkg.type === "application") {
      const file = pkg.name.split(/[\\/]/).at(-1);
      if (file && binaries.has(file)) identified.add(file);
    }
    const ecosystem = /^pkg:([a-z0-9+.-]+)\//.exec(pkg.purl ?? "")?.[1];
    if (!ecosystem || !packageName.test(pkg.name)) continue;
    if (pkg.version && packageVersion.test(pkg.version)) {
      packages.set([ecosystem, pkg.name, pkg.version].join(":"), { name: pkg.name, version: pkg.version, ecosystem });
    } else unversioned.add(pkg.name);
  }
  return {
    packages: [...packages.values()].slice(0, maxPackages), unversioned: [...unversioned].sort().slice(0, 100),
    truncated: packages.size > maxPackages || unversioned.size > 100,
    ...(binaries ? { unidentifiedExecutables: binaries.size - identified.size } : {}),
  };
}

export async function readRailwayImageVersions(image: string, execute = runCommand) {
  if (deployedImageReference(image, image.split("@")[1]) !== image) throw new ApiError("Empreinte d’image Railway invalide.");
  const folder = await mkdtemp(join(tmpdir(), "vigie-railway-versions-"));
  try {
    return await readImageInventory(folder, ["image", "--image-src", "remote", "--max-image-size=2GB"], image, execute);
  } finally {
    await rm(folder, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  }
}

const binaryBudget = 80_000_000;

function railwayExecutableFiles(listing: string, directory: string) {
  const files: { name: string; size: number }[] = [];
  const prefix = directory === "/" ? directory : directory + "/";
  for (const line of listing.split(/\r?\n/)) {
    // Railway SFTP can report unknown permission bits and an absolute filename.
    const entry = /^(-[rwxStTs*-]{9})\s+(?:\d+|\?)\s+\S+\s+\S+\s+(\d+)\s+(?:[a-z]{3}\s+\d{1,2}\s+(?:\d{2}:\d{2}|\d{4})|\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2})\s+(\S+)$/i.exec(line.trim());
    if (!entry || !/[xst]/.test(entry[1])) continue;
    const name = entry[3].startsWith(prefix) ? entry[3].slice(prefix.length) : entry[3];
    if (/^[a-z0-9][a-z0-9_.-]{0,119}$/i.test(name)) files.push({ name, size: Number(entry[2]) });
  }
  return files;
}

export async function readRailwayBinaryVersions(target: VersionTarget, deploymentId: string, shellAvailable: boolean, read = withRailwaySftp, execute = runCommand) {
  const folder = await mkdtemp(join(tmpdir(), "vigie-railway-binaries-"));
  try {
    const root = join(folder, "binary");
    await mkdir(root);
    const hashes = new Set<string>();
    let remaining = binaryBudget;
    const replicas = await read(target, deploymentId, async (id, directory, sftp) => {
      const observed: string[] = [];
      let limited = false, downloaded = 0, minimalCaddy = false;
      const locations = shellAvailable ? ["/usr/local/bin", "/opt/bin"] : ["/", "/app", "/usr/local/bin", "/opt/bin"];
      for (const location of locations) {
        const listing = await sftp(`@-ls -lan ${location}\n`, "inventaire des exécutables");
        for (const { name, size } of railwayExecutableFiles(listing, location)) {
          if (shellAvailable && runtimeNames.some(runtime => runtime === name)) continue;
          if (name.endsWith(".sh") || !Number.isSafeInteger(size) || size <= 0) continue;
          if (size > remaining || downloaded >= 8) { limited = true; continue; }
          const local = `${id}-${++downloaded}`;
          try {
            await sftp(`@get ${location === "/" ? "" : location}/${name} ${local}\n`, "lecture de l’exécutable");
          } catch (error) {
            if (!(error instanceof ApiError) || !error.message.includes("refusée dans le conteneur")) throw error;
            limited = true;
            continue;
          }
          remaining -= size;
          const binary = join(directory, local);
          const info = await lstat(binary);
          if (!info.isFile() || info.size !== size) { limited = true; continue; }
          const handle = await open(binary, "r");
          const magic = Buffer.alloc(4);
          try { await handle.read(magic, 0, magic.length, 0); } finally { await handle.close(); }
          if (!magic.equals(Buffer.from([0x7f, 0x45, 0x4c, 0x46]))) continue;
          const hash = createHash("sha256").update(await readFile(binary)).digest("hex");
          if (location === "/" && name === "caddy") {
            const { assertMinimalListing } = await import("./minimal-static");
            const listing = await sftp("@ls -1a /\n", "vérification de l’image statique");
            try { assertMinimalListing(listing); minimalCaddy = true; }
            catch (error) { if (!(error instanceof ApiError)) throw error; }
          }
          observed.push(hash);
          if (hashes.has(hash)) continue;
          const destination = join(root, hash);
          await copyFile(binary, destination);
          await chmod(destination, 0o700);
          hashes.add(hash);
        }
      }
      return { limited, minimalCaddy, observed: observed.sort().join(",") };
    });
    const inventory = hashes.size ? await readImageInventory(folder, ["rootfs"], root, execute, hashes) : { packages: [], unversioned: [], truncated: false, unidentifiedExecutables: 0 };
    const differences = new Set(replicas.map(replica => replica.observed)).size > 1;
    const incomplete = replicas.some(replica => replica.limited) || differences || (hashes.size > 0 && !inventory.packages.length);
    return { ...inventory, truncated: inventory.truncated || incomplete, executables: hashes.size, unidentifiedExecutables: inventory.unidentifiedExecutables ?? 0,
      ...(inventory.unversioned.includes(caddyModule) && { minimalCaddy: hashes.size === 1 && replicas.length > 0 && replicas.every(replica => replica.minimalCaddy) }) };
  } finally {
    await rm(folder, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  }
}
