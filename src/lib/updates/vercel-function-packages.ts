import { createHash } from "node:crypto";
import { valid } from "semver";
import { publishedFastifyInventory, type FunctionJavaScript } from "./fastify-function-inventory";
import { ApiError } from "../http";
import { withVercelCredentials } from "../vercel";
import { mapConcurrent } from "./planning";
import { boundedSourceJson } from "./source-http";
import type { UpdateTarget } from "./types";

export type FunctionPackages = { route: string; functionId: string; runtime: string; javascript?: FunctionJavaScript; privatePackages?: string[]; packages: { name: string; version: string }[] };
type Entry = { name: string; type: string; uid?: string; children?: Entry[] };
type Read = (path: string) => Promise<any>;
const pkgManifest = /(?:^|\/)node_modules\/(?:@[^/]+\/)?[^/]+\/package\.json$/;
function manifestFile(path: string) {
  return pkgManifest.test(path) || !path.split("/").includes("node_modules") && (path === "package.json" || path.endsWith("/package.json"));
}
function requireEvidence(value: unknown): asserts value {
  if (!value) throw new ApiError("Inventaire de la fonction Vercel non vérifiable.", 502);
}

function entries(root: Entry[]) {
  let visited = 0;
  const files = new Map<string, Entry>();
  function walk(nodes: Entry[], prefix: string, depth: number) {
    requireEvidence(Array.isArray(nodes) && depth < 60);
    const names = new Set<string>();
    for (const node of nodes) {
      requireEvidence(++visited <= 100_000 && node && typeof node.name === "string" && node.name.length > 0 && node.name.length <= 512 &&
        !/[\/\\\x00-\x1f]/.test(node.name) && node.name !== "." && node.name !== ".." && !names.has(node.name));
      names.add(node.name);
      const path = prefix + node.name;
      if (node.type === "directory") walk(node.children!, path + "/", depth + 1);
      else files.set(path, node);
    }
  }
  walk(root, "", 0);
  return files;
}

// Only the Build Output API input of a prebuilt deployment describes the
// uploaded function. Match its route to Vercel's output and function identity.
export async function readPrebuiltFunctionPackages(project: string, deployment: string, get: Read): Promise<FunctionPackages[]> {
  requireEvidence(/^prj_[a-zA-Z0-9]+$/.test(project) && /^dpl_[a-zA-Z0-9]+$/.test(deployment));
  const meta = await get("/v13/deployments/" + deployment);
  requireEvidence(meta.id === deployment && meta.projectId === project && meta.readyState === "READY" && meta.prebuilt === true);
  const deployedIds = new Set((meta.lambdas ?? []).flatMap((b: { output?: { functionName?: string }[] }) => b.output?.map(o => o.functionName) ?? []));
  const tree = entries(await get("/v6/deployments/" + deployment + "/files"));
  const routes = new Map<string, Map<string, string>>();
  const needed = new Set<string>();
  for (const [path, file] of tree) {
    const match = /^src\/\.vercel\/output\/functions\/(.+?)\.func\/(.+)$/.exec(path);
    if (!match) continue;
    requireEvidence(file.type === "file" && typeof file.uid === "string" && /^[a-f0-9]{40}$/.test(file.uid));
    const [, route, name] = match;
    if (!routes.has(route)) routes.set(route, new Map());
    routes.get(route)!.set(name, file.uid);
    if (name === ".vc-config.json" || manifestFile(name)) needed.add(file.uid);
  }
  if (!routes.size && ![...tree].some(([path, file]) => path.startsWith("out/") && file.type === "lambda")) return [];
  requireEvidence(routes.size > 0 && routes.size <= 1500 && needed.size <= 2000);
  const blobs = new Map<string, Record<string, unknown>>();
  await mapConcurrent([...needed], 5, async uid => {
    const blob = await get("/v8/deployments/" + deployment + "/files/" + uid);
    requireEvidence(typeof blob.data === "string" && blob.data.length <= 1_000_000);
    const bytes = Buffer.from(blob.data, "base64");
    requireEvidence(createHash("sha1").update(bytes).digest("hex") === uid);
    const json = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    blobs.set(uid, { name: json.name, version: json.version, handler: json.handler, runtime: json.runtime, private: json.private });
  });
  const result: FunctionPackages[] = [];
  for (const [route, files] of routes) {
    const output = tree.get("out/" + route);
    requireEvidence(output?.type === "lambda" && typeof output.uid === "string" && deployedIds.has(output.uid));
    const config = blobs.get(files.get(".vc-config.json") ?? "");
    requireEvidence(config && typeof config.runtime === "string");
    if (!/^nodejs\d+\.x$/.test(config.runtime)) continue;
    requireEvidence(typeof config.handler === "string" && files.has(config.handler));
    const privatePackages = new Set<string>();
    const packages = new Map<string, { name: string; version: string }>();
    for (const [path, uid] of files) {
      if (!manifestFile(path)) continue;
      const pkg = blobs.get(uid);
      if (!pkgManifest.test(path) && (!pkg?.name || !pkg.version)) continue;
      requireEvidence(pkg && typeof pkg.name === "string" && /^(?:@[\w.-]+\/)?[\w.-]+$/.test(pkg.name) &&
        typeof pkg.version === "string" && valid(pkg.version));
      if (pkg.private === true && !path.split("/").includes("node_modules")) privatePackages.add(pkg.name + "@" + pkg.version);
      packages.set(pkg.name + "@" + pkg.version, { name: pkg.name, version: pkg.version });
    }
    result.push({ route, functionId: output.uid, runtime: config.runtime, ...(privatePackages.size && { privatePackages: [...privatePackages].sort() }),
      packages: [...packages.values()].sort((a,b) => a.name.localeCompare(b.name) || a.version.localeCompare(b.version)) });
  }
  return result.sort((a,b) => a.route.localeCompare(b.route));
}

export async function productionFunctionPackages(target: UpdateTarget, deployment: string, prebuilt = true) {
  return withVercelCredentials(target.connectionId, async (token, teamId) => {
    const deadline = AbortSignal.timeout(180_000);
    const get: Read = async path => {
      const url = new URL("https://api.vercel.com" + path);
      url.searchParams.set("teamId", teamId);
      const response = await fetch(url, { headers: { Authorization: "Bearer " + token }, redirect: "error", signal: deadline });
      requireEvidence(response.ok);
      return boundedSourceJson(response);
    };
    const check = async () => {
      const project = await get("/v9/projects/" + target.remoteId);
      requireEvidence(project.id === target.remoteId && project.targets?.production?.id === deployment);
    };
    await check();
    const result = prebuilt ? await readPrebuiltFunctionPackages(target.remoteId, deployment, get) : await publishedFastifyInventory(deployment, get);
    await check();
    return result;
  });
}
