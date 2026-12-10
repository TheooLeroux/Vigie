import { createHash } from "node:crypto";
import { readFile, readdir, realpath } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";

const pkgName = /^(?:@[\w.-]+\/)?[\w.-]+$/;
const within = (dir, file) => file.startsWith(dir + path.sep);

export async function collectNextTraceLines(root, commit) {
  if (!/^[a-f0-9]{40}$/.test(commit)) return [];
  root = await realpath(root);
  const server = path.join(root, ".next", "server");
  const manifests = new Map(), hashes = new Map(), routes = [];
  async function visit(dir) {
    for (const entry of (await readdir(dir, { withFileTypes: true })).sort((a,b) => a.name.localeCompare(b.name))) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) { await visit(file); continue; }
      if (!entry.isFile() || !entry.name.endsWith(".js.nft.json")) continue;
      const trace = JSON.parse(await readFile(file, "utf8"));
      const traceName = path.relative(server, file).split(path.sep).join("/").replace(/\.js\.nft\.json$/, "");
      if (!/^(?:app|pages)\//.test(traceName)) continue;
      if (trace.version !== 1 || !Array.isArray(trace.files)) throw Error("Trace Next.js invalide");
      const used = new Set();
      for (const input of trace.files) {
        const absolute = path.resolve(dir, input);
        if (!within(root, absolute)) continue;
        const parts = absolute.split(path.sep), index = parts.lastIndexOf("node_modules");
        if (index < 0 || !parts[index + 1] || parts[index + 1].startsWith(".")) continue;
        const name = parts[index + 1].startsWith("@") ? parts.slice(index+1,index+3).join("/") : parts[index+1];
        if (!pkgName.test(name)) continue;
        const pkg = path.join(parts.slice(0,index+1).join(path.sep), name, "package.json");
        if (!manifests.has(pkg)) {
          let pair;
          try {
            const real = await realpath(pkg);
            if (within(root, real)) {
              const data = JSON.parse(await readFile(real, "utf8"));
              if (typeof data.name === "string" && pkgName.test(data.name) && typeof data.version === "string" && data.version.length <= 128) pair = data.name + "@" + data.version;
            }
          } catch { /* A traced workspace or an internal directory can lack a package manifest. */ }
          manifests.set(pkg, pair);
        }
        const pair = manifests.get(pkg);
        if (!pair) continue;
        const digest = createHash("sha256").update(commit + "\0" + pair).digest("base64url");
        if (!hashes.has(digest)) hashes.set(digest, hashes.size);
        used.add(hashes.get(digest));
      }
      routes.push([traceName, [...used].sort((a,b) => a-b)]);
    }
  }
  await visit(server);
  if (!routes.length || !hashes.size || routes.length > 2000 || hashes.size > 4000) return [];
  const raw = Buffer.from(JSON.stringify({ commit, hashes: [...hashes.keys()], routes }));
  if (raw.length > 1_000_000) return [];
  const digest = createHash("sha256").update(raw).digest("hex");
  const parts = gzipSync(raw).toString("base64").match(/.{1,1400}/g);
  if (!parts || parts.length > 150) return [];
  return parts.map((part,i) => `VIGIE_NEXT_NFT_V1 ${digest} ${i+1}/${parts.length} ${part}`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url) && process.env.VERCEL === "1") {
  try {
    for (const line of await collectNextTraceLines(process.cwd(), process.env.VERCEL_GIT_COMMIT_SHA || "")) console.log(line);
  } catch {
    // Observability must not block an application build.
    console.warn("Inventaire des traces Next.js indisponible sur ce build.");
  }
}
