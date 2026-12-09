import { createHash } from "node:crypto";
import { gunzipSync } from "node:zlib";
import { valid } from "semver";
import { ApiError } from "../http";
import { boundedSourceBytes } from "./source-http";

type LockedPackage = { name?: string; version?: string; resolved?: string; integrity?: string };
export type NpmLockPackages = Record<string, LockedPackage>;
export type MappedModule = { name: string; installed: string; files: Map<string, string> };

export function lockedModule(packages: NpmLockPackages, installed: string, name: string) {
  let path = installed;
  for (;;) {
    if (Object.hasOwn(packages, path)) {
      const pkg = packages[path];
      return pkg && (!pkg.name || pkg.name === name) ? pkg : undefined;
    }
    // Upstream maps can preserve a nested prefix for a dependency hoisted by npm.
    const ancestors = path.slice(0, -("node_modules/" + name).length).replace(/\/$/, "");
    if (!ancestors) return;
    const parent = ancestors.lastIndexOf("/node_modules/");
    path = (parent < 0 ? "" : ancestors.slice(0, parent + 1)) + "node_modules/" + name;
  }
}

export async function confirmMappedPackage(module: MappedModule, pkg: LockedPackage, transport: typeof fetch = fetch) {
  const { version, integrity } = pkg;
  const url = pkg.resolved && URL.parse(pkg.resolved);
  const sri = integrity?.match(/^(sha(?:256|384|512))-([A-Za-z0-9+/=]+)$/);
  if (!version || valid(version) !== version || !sri || !url || url.origin !== "https://registry.npmjs.org" ||
      url.username || url.password || url.search || url.hash || !url.pathname.endsWith(".tgz")) return;
  const response = await transport(url, { signal: AbortSignal.timeout(16_000), redirect: "error" });
  if (!response.ok) return;
  const archive = await boundedSourceBytes(response, 8_000_000);
  if (createHash(sri[1]).update(archive).digest("base64") !== sri[2]) return;

  // Inspect bytes in memory. Tar member names never become filesystem paths.
  const tar = gunzipSync(archive, { maxOutputLength: 65_000_000 });
  const files = new Map<string, string>();
  let manifest: { name?: string; version?: string } | undefined;
  for (let offset = 0; offset + 512 <= tar.length;) {
    const header = tar.subarray(offset, offset + 512);
    if (header[0] === 0) break;
    const length = header.toString("utf8", 124, 136).split("\0")[0].trim();
    if (!/^[0-7]+$/.test(length)) throw new ApiError("Archive npm non reconnue.");
    const lengthBytes = Number.parseInt(length, 8);
    const start = offset + 512;
    if (start + lengthBytes > tar.length) throw new ApiError("Archive npm tronquée.");
    offset = start + Math.ceil(lengthBytes / 512) * 512;
    if (header[156] !== 0 && header[156] !== 48) continue;
    const name = header.toString("utf8", 0, 100).split("\0")[0];
    if (!name.startsWith("package/")) continue;
    const path = name.slice("package/".length);
    const value = tar.subarray(start, start + lengthBytes);
    if (path === "package.json") manifest = JSON.parse(value.toString("utf8"));
    if (module.files.has(path)) files.set(path, createHash("sha256").update(value).digest("hex"));
    // Webpack incorporates the original cookie TypeScript source from the map in its npm archive.
    if (module.name === "cookie" && path === "dist/index.js.map" && module.files.has("src/index.ts")) {
      const map = JSON.parse(value.toString("utf8"));
      const index = Array.isArray(map.sources) ? map.sources.indexOf("../src/index.ts") : -1;
      const content = map.sourcesContent?.[index];
      if (typeof content === "string") files.set("src/index.ts", createHash("sha256").update(content).digest("hex"));
    }
  }
  if (manifest?.name === module.name && manifest.version === version && module.files.size &&
      [...module.files].every(([path, digest]) => files.get(path) === digest)) return version;
}
