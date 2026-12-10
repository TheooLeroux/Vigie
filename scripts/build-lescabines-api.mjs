// Build Output API adapter for the Git-linked lescabines-api project.
import { createHash } from "node:crypto";
import { execFileSync, spawn } from "node:child_process";
import { cpSync, existsSync, lstatSync, mkdtempSync, mkdirSync, realpathSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { gzipSync } from "node:zlib";

const app = process.cwd();
const git = (...args) => execFileSync("git", args, { cwd: app, encoding: "utf8" }).trim();
const root = git("rev-parse", "--show-toplevel");
const commit = git("rev-parse", "HEAD");
if (relative(root, app) !== "apps/api" || commit !== process.env.VERCEL_GIT_COMMIT_SHA || !/^[a-f0-9]{40}$/.test(commit))
  throw Error("Le commit ou la racine du build Fastify ne correspond pas au projet.");
const work = mkdtempSync(join(tmpdir(), "vigie-fastify-"));
const checkout = join(work, "src");
const json = path => JSON.parse(readFileSync(path, "utf8"));
const hash = data => createHash("sha256").update(data).digest("hex");

function inventory(folder) {
  const privatePackages = new Set();
  const versions = new Map(), files = [], bundled = new Map(), opaque = [];
  // Reproduced with the upstream release lockfiles and Rollup configuration.
  // Both graphs contain only modules from the indicated upstream revision.
  const reproduced = [
    { path: "node_modules/async/dist/async.js", name: "async", version: "3.2.6", modules: 101, commit: "85fb18f3d319d14d893ec24648929ff0eb908768", sha256: "9f42975430301fd7d3d672036a4213f2b160fc4002f952223ad4ab72efea7a3a" },
    { path: "node_modules/dayjs/dayjs.min.js", name: "dayjs", version: "1.11.21", modules: 4, commit: "a25f01e8154290b203ab480ffeedc60c80bd0710", sha256: "0198dd0b1f760cded169c7e7ff7eaf56bc36c4c22c7c9b7c683e59437ed8700e" },
  ];
  const js = { reproduced: [], files: 0, identical: 0, mapped: 0, unidentified: 0, bundled: [], opaque: [] };
  const lock = json(join(checkout, "package-lock.json")).packages;

  function inspectJs(path, file) {
    js.files++;
    const bytes = readFileSync(file), contents = bytes.toString("utf8");
    const installed = join(checkout, path);
    let same = false;
    if (path.includes("node_modules/") && existsSync(installed) && lstatSync(installed).isFile())
      same = bytes.equals(readFileSync(installed));
    const mapName = contents.match(/\/\/[#@]\s*sourceMappingURL=([^\s]+)\s*$/)?.[1];
    let mapped = false;
    if (mapName === basename(file) + ".map" && existsSync(file + ".map")) {
      const map = json(file + ".map");
      if (map.version === 3 && !map.sourceRoot && Array.isArray(map.sources) && Array.isArray(map.sourcesContent) &&
          map.sources.length === map.sourcesContent.length && typeof map.mappings === "string" && map.mappings.length) {
        const used = new Set();
        let source = 0;
        for (const segment of map.mappings.split(/[;,]/)) {
          let field = 0, value = 0, shift = 0;
          for (const char of segment) {
            const digit = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/".indexOf(char);
            if (digit < 0 || shift > 25) throw Error("Carte JavaScript invalide.");
            value += (digit & 31) * 2 ** shift;
            if (digit & 32) { shift += 5; continue; }
            if (++field === 2) {
              source += (value & 1 ? -1 : 1) * Math.floor(value / 2);
              if (source < 0 || source >= map.sources.length) throw Error("Index de carte JavaScript invalide.");
              used.add(source);
            }
            value = shift = 0;
          }
        }
        let matched = 0;
        for (const i of used) {
          const s = map.sources[i], body = map.sourcesContent[i];
          if (typeof s !== "string" || typeof body !== "string" || /^[a-z]+:/i.test(s)) continue;
          const original = isAbsolute(s) ? s : resolve(dirname(installed), s);
          const name = relative(checkout, original);
          if (name.startsWith("..") || isAbsolute(name) || !/\.[cm]?[jt]sx?$/.test(name) ||
              !existsSync(original) || !lstatSync(original).isFile() || relative(checkout, realpathSync(original)).startsWith("..") || readFileSync(original, "utf8") !== body) continue;
          matched++;
          const match = /^(node_modules\/((?:@[^/]+\/)?[^/]+))\/.+$/.exec(name.slice(name.lastIndexOf("/node_modules/") + 1));
          if (!match) continue;
          const pkgRoot = name.slice(0, name.lastIndexOf("node_modules/")) + match[1];
          const pkg = lock[pkgRoot];
          if (pkg?.version && pkg.integrity) {
            const item = { name: match[2], version: pkg.version };
            bundled.set(item.name + "@" + item.version, item);
          }
        }
        mapped = used.size > 0 && matched === used.size;
      }
    }
    if (mapped) js.mapped++;
    else if (same) js.identical++;
    else js.unidentified++;
    const release = reproduced.find(r => r.path === path && lock["node_modules/" + r.name]?.version === r.version);
    if (same && release && hash(bytes) === release.sha256) js.reproduced.push(release);
    else if (!mapped && (/(?:^|\/)(?:vendor|bundles?)\/|(?:\.bundle|\.min)\.[cm]?js$/i.test(path) ||
        /__webpack_require__|webpackBootstrap|parcelRequire|__commonJS\s*=|typeof exports [!=]==? [\x27"]object[\x27"]\s*&&\s*typeof module/.test(contents))) opaque.push(path);
  }
  function walk(dir) {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const file = join(dir, entry.name);
      if (entry.isDirectory()) { walk(file); continue; }
      if (!entry.isFile()) throw Error("Type de fichier inattendu dans la fonction.");
      const path = relative(folder, file).split("\\").join("/");
      files.push([path, hash(readFileSync(file))]);
      if (/\.[cm]?js$/i.test(path)) inspectJs(path, file);
      if (entry.name !== "package.json") continue;
      if (path.includes("node_modules/") && !/(?:^|\/)node_modules\/(?:@[^/]+\/)?[^/]+\/package\.json$/.test(path)) continue;
      const { name, version, private: internal } = json(file);
      if (internal === true && !path.includes("node_modules/") && name && version) privatePackages.add(name + "@" + version);
      if (name && version) versions.set(name + "@" + version, { name, version });
    }
  }
  walk(folder);
  js.bundled = [...bundled.values()];
  js.opaque = opaque.sort();
  return { privatePackages: [...privatePackages].sort(), js, files: files.length, digest: hash(JSON.stringify(files.sort())), packages: [...versions.values()].sort((a,b) => a.name.localeCompare(b.name) || a.version.localeCompare(b.version)) };
}

async function verifyHealth(folder, handler) {
  // Start the shipped files outside the checkout so missing dependencies cannot
  // resolve from its node_modules. The health endpoint does not access the database.
  const isolated = join(work, "health");
  cpSync(folder, isolated, { recursive: true });
  const reservation = createServer();
  reservation.listen(0, "127.0.0.1");
  await once(reservation, "listening");
  const { port } = reservation.address();
  await new Promise(resolve => reservation.close(resolve));
  const child = spawn(process.execPath, [handler], { cwd: isolated, stdio: "ignore", env: {
    NODE_ENV: "production", API_PORT: String(port), SUPABASE_URL: "https://example.invalid",
    SUPABASE_SERVICE_ROLE_KEY: "local-health-test", PIN_PEPPER: "local-health-test",
  } });
  const closed = once(child, "close");
  try {
    for (let attempt = 0; attempt < 50 && child.exitCode === null; attempt++) {
      const response = await fetch("http://127.0.0.1:" + port + "/sante", { redirect: "error", signal: AbortSignal.timeout(800) }).catch(() => undefined);
      if (response?.ok) {
        const health = await response.json();
        if (health.statut === "ok" && health.service === "api-lescabines") return;
        break;
      }
      await delay(200);
    }
    throw Error("La fonction produite ne répond pas correctement sur /sante.");
  } finally { child.kill("SIGKILL"); await closed; }
}

try {
  mkdirSync(checkout);
  const archive = join(work, "source.tar");
  execFileSync("git", ["archive", "-o", archive, commit], { cwd: root });
  execFileSync("tar", ["-xf", archive, "-C", checkout]);
  // Inside the isolated Fastify build, restore the standard Vercel builder.
  // The outer static builder consumes exactly the resulting Build Output API directory.
  const manifestPath = join(checkout, "apps/api/package.json");
  const manifest = json(manifestPath);
  const configPath = join(checkout, "apps/api/vercel.json");
  const outer = json(configPath);
  if (outer.builds) {
    if (JSON.stringify(outer.builds) !== JSON.stringify([{ src: "package.json", use: "@vercel/static-build" }]) ||
        manifest.scripts?.["vercel-build"] !== "node scripts/build-vercel.mjs")
      throw Error("Configuration de publication Fastify inattendue.");
    delete outer.builds;
    delete manifest.scripts["vercel-build"];
    writeFileSync(configPath, JSON.stringify(outer));
    writeFileSync(manifestPath, JSON.stringify(manifest));
  }
  const settings = { framework: "fastify", rootDirectory: "apps/api", installCommand: "npm ci --prefix ../..", nodeVersion: "24.x", buildCommand: null, outputDirectory: null };
  const vc = join(checkout, ".vercel");
  mkdirSync(vc);
  writeFileSync(join(vc, "project.json"), JSON.stringify({ projectId: "prj_YbMASJYXWoUpOFtd1QiR8Ris1PuM", orgId: "team_nmJybhbrvWmdYiNrGlwGyfAQ", projectName: "lescabines-api", settings }));
  writeFileSync(join(vc, ".env.production.local"), "VERCEL_GIT_COMMIT_SHA=" + commit + "\n");
  const env = { PATH: process.env.PATH, HOME: work, CI: "1", VERCEL_TELEMETRY_DISABLED: "1", npm_config_audit: "false", npm_config_fund: "false" };
  const run = (bin, args) => execFileSync(bin, args, { cwd: checkout, env, stdio: "inherit" });
  run("npx", ["--yes", "--package=vercel@59.25.4", "vercel", "build", "--prod", "--yes"]);
  run("npm", ["test", "--workspace", "@lescabines/api", "--workspace", "@lescabines/domaine"]);
  const output = join(vc, "output");
  const fn = join(output, "functions/index.func");
  const config = json(join(fn, ".vc-config.json"));
  if (readdirSync(join(output, "functions")).join() !== "index.func" || config.runtime !== "nodejs24.x" ||
      !lstatSync(join(fn, config.handler)).isFile()) throw Error("Sortie Fastify inattendue.");
  await verifyHealth(fn, config.handler);
  const report = { commit, route: "index", runtime: config.runtime, ...inventory(fn) };
  const raw = Buffer.from(JSON.stringify(report)), digest = hash(raw);
  const routing = json(join(output, "config.json"));
  // The hosting build also applies the crons declared in apps/api/vercel.json.
  if (JSON.stringify(routing.crons ?? []) !== JSON.stringify(json(join(app, "vercel.json")).crons ?? []))
    throw Error("Les tâches planifiées du livrable diffèrent de la configuration du projet.");
  delete routing.crons;
  routing.routes.unshift({ src: "^/sante$", headers: { "x-vigie-function-inventory": digest }, continue: true });
  writeFileSync(join(output, "config.json"), JSON.stringify(routing));
  const destination = join(app, ".vercel/output");
  mkdirSync(dirname(destination), { recursive: true });
  if (existsSync(join(destination, "functions"))) throw Error("Répertoire de fonctions déjà occupé.");
  cpSync(output, destination, { recursive: true });
  const chunks = gzipSync(raw).toString("base64").match(/.{1,1200}/g);
  if (!chunks || chunks.length > 100) throw Error("Inventaire de fonction trop volumineux.");
  chunks.forEach((chunk, index) => console.log("VIGIE_FASTIFY_1 " + digest + " " + (index + 1) + "/" + chunks.length + " " + chunk));
} finally { rmSync(work, { recursive: true, force: true }); }
