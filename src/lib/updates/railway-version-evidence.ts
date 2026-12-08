import { createHash } from "node:crypto";
import { copyFile, lstat, mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { ApiError } from "../http";
import { deployedImageReference } from "../image-reference";
import { readRailwayProbe, readRailwayStaticImage } from "./docker-node";
import { assertMinimalListing } from "./minimal-static";
import { runCommand } from "./process";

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
const roots = JSON.parse(process.argv[1]);
const visited = new Set(), packages = new Set();
let complete = true, examined = 0, found = 0;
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
  try { return fs.readdirSync(dir).sort(); }
  catch (error) { if (error.code !== "ENOENT") complete = false; return []; }
}
function walk(dir, base, depth) {
  if (depth > 20 || examined >= 8000 || packages.size >= 3000) { complete = false; return; }
  let real;
  try { real = fs.realpathSync(dir); }
  catch (error) { if (error.code !== "ENOENT") complete = false; return; }
  if (real !== base && !real.startsWith(base + "/")) { complete = false; return; }
  if (visited.has(real)) return;
  visited.add(real);
  const names = entries(real);
  if (names.includes(".pnpm")) for (const entry of entries(path.join(real, ".pnpm"))) {
    if (entry.startsWith(".")) continue;
    if (++examined > 8000) { complete = false; break; }
    walk(path.join(real, ".pnpm", entry, "node_modules"), base, depth + 1);
  }
  for (const name of names) {
    if (name.startsWith(".")) continue;
    if (++examined > 8000 || packages.size >= 3000) { complete = false; break; }
    const location = path.join(real, name);
    if (name.startsWith("@")) { walk(location, base, depth + 1); continue; }
    if (!namePattern.test(name)) continue;
    try {
      const pkgPath = fs.realpathSync(location);
      if (!pkgPath.startsWith(base + "/")) { complete = false; continue; }
      if (!fs.statSync(pkgPath).isDirectory()) continue;
      const pkg = readPackage(path.join(pkgPath, "package.json"));
      if (typeof pkg.name === "string" && namePattern.test(pkg.name) && typeof pkg.version === "string" && versionPattern.test(pkg.version)) {
        packages.add("package\tnpm\t" + pkg.name + "\t" + pkg.version);
      } else complete = false;
      walk(path.join(pkgPath, "node_modules"), base, depth + 1);
    } catch (error) { if (error.code !== "ENOENT") complete = false; }
  }
}
for (const root of roots) {
  const modules = path.join(root, "node_modules");
  try {
    const base = fs.realpathSync(modules);
    if (base !== modules) { complete = false; continue; }
    found++;
    walk(base, base, 0);
  } catch (error) { if (error.code !== "ENOENT") complete = false; }
}
for (const pkg of [...packages].sort()) console.log(pkg);
console.log("node-packages\t" + (!complete ? "partial" : found ? "read" : "missing"));`;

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
  let nodePackages: "read" | "missing" | "partial" | null = null;
  for (const line of lines) {
    const [type, name, value, version] = line.split("\t");
    if (type === "runtime" && runtimeNames.some(runtime => runtime === name)) {
      const precise = preciseRuntime.exec(value ?? "")?.[1];
      if (precise) runtimes.push({ name, version: precise.replace(/^v/, "") });
    } else if (type === "package" && ["npm", "deb", "apk"].includes(name) && packageName.test(value ?? "") && packageVersion.test(version ?? "")) {
      packages.set([name, value, version].join(":"), { ecosystem: name, name: value, version });
    } else if (type === "node-packages" && (name === "read" || name === "missing" || name === "partial")) nodePackages = name;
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

async function readImageInventory(folder: string, options: string[], input: string, execute: typeof runCommand) {
  const path = join(folder, "sbom.json");
  await execute("trivy", [...options, "--format", "cyclonedx", "--output", path, "--quiet", "--cache-dir", folder, "--timeout=80s", input], {
    cwd: folder, env: { NODE_ENV: "production", PATH: process.env.PATH, HOME: folder, TMPDIR: folder, DOCKER_CONFIG: folder }, timeout: 90_000,
  });
  const info = await lstat(path);
  if (!info.isFile() || info.size > 24 * 1024 * 1024) throw new ApiError("Inventaire d’image Railway trop volumineux.");
  const sbom = z.object({
    bomFormat: z.literal("CycloneDX"),
    components: z.array(z.object({ name: z.string(), version: z.string().optional(), purl: z.string().optional() })).max(30000).optional(),
  }).parse(JSON.parse(await readFile(path, "utf8")));
  const packages = new Map<string, InstalledPackage>();
  for (const pkg of sbom.components ?? []) {
    const ecosystem = /^pkg:([a-z0-9+.-]+)\//.exec(pkg.purl ?? "")?.[1];
    if (ecosystem && pkg.version && packageName.test(pkg.name) && packageVersion.test(pkg.version)) {
      packages.set([ecosystem, pkg.name, pkg.version].join(":"), { name: pkg.name, version: pkg.version, ecosystem });
    }
  }
  return { packages: [...packages.values()].slice(0, maxPackages), truncated: packages.size > maxPackages };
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

export async function readRailwayStaticVersions(target: VersionTarget, deploymentId: string, read = readRailwayStaticImage, execute = runCommand) {
  const folder = await mkdtemp(join(tmpdir(), "vigie-railway-static-versions-"));
  try {
    const root = join(folder, "binary");
    await mkdir(root);
    let hash: string | undefined;
    await read(target, deploymentId, async (binary, listing) => {
      assertMinimalListing(listing);
      const info = await lstat(binary);
      if (!info.isFile() || !info.size || info.size > 80_000_000) throw new ApiError("Binaire Caddy statique invalide.");
      const current = createHash("sha256").update(await readFile(binary)).digest("hex");
      if (hash && current !== hash) throw new ApiError("Le binaire Caddy diffère entre les instances Railway.");
      if (!hash) await copyFile(binary, join(root, "caddy"));
      hash = current;
    });
    if (!hash) throw new ApiError("Binaire Caddy actif non confirmé.");
    const inventory = await readImageInventory(folder, ["rootfs"], root, execute);
    if (!inventory.packages.length) throw new ApiError("Aucun module Go identifiable dans le binaire Caddy.");
    return { ...inventory, binaryHash: hash };
  } finally {
    await rm(folder, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  }
}
