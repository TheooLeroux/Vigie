import { createHash } from "node:crypto";
import { Parser } from "htmlparser2";
import { valid } from "semver";
import type { AutomaticControl, SecurityCoverageDetails } from "../automatic-control-state";
import { ApiError } from "../http";
import { queryKnownPackages } from "./browser-dependencies";
import { confirmMappedPackage, lockedModule, type MappedModule, type NpmLockPackages } from "./npm-mapped-sources";
import { mapConcurrent } from "./planning";
import { vercelUpdateRequest } from "./providers";
import { mergeComponentFindings, securityCheck } from "./security";
import type { UpdateTarget } from "./types";
import { readStaticFile } from "./vercel-static";

type Site = NonNullable<SecurityCoverageDetails["craSite"]>;
type Component = Site["components"][number];
type Observation = Pick<AutomaticControl, "checks" | "updates" | "warnings" | "securityCoverage" | "sourceQualification" | "coverage" | "sourceDigest">;
const readers = { api: vercelUpdateRequest, file: readStaticFile, query: queryKnownPackages, artifact: confirmMappedPackage };
const assetPath = /^\/static\/(?:js\/[\w.-]+\.js|css\/[\w.-]+\.css)$/;
const base64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

function mappedIndices(mappings: string, count: number) {
  const used = new Set<number>();
  let source = 0;
  for (const segment of mappings.split(/[;,]/)) {
    let fields = 0, shift = 0, value = 0;
    for (const char of segment) {
      const digit = base64.indexOf(char);
      if (digit < 0 || shift > 25) throw new ApiError("Carte de sources invalide.");
      value += (digit & 31) * 2 ** shift;
      if (digit & 32) { shift += 5; continue; }
      if (++fields === 2) {
        source += (value & 1 ? -1 : 1) * Math.floor(value / 2);
        if (source < 0 || source >= count) throw new ApiError("Index de carte de sources invalide.");
        used.add(source);
        break;
      }
      shift = value = 0;
    }
  }
  return used;
}

function mappedModules(map: any, path: string) {
  if (map?.version !== 3 || map.file !== path.slice(1) || !Array.isArray(map.sources) || map.sources.length > 3000 ||
      !Array.isArray(map.sourcesContent) || map.sourcesContent.length !== map.sources.length || typeof map.mappings !== "string")
    throw new ApiError("Carte de sources différente du fichier JavaScript servi.");
  const modules = new Map<string, MappedModule>();
  for (const index of mappedIndices(map.mappings, map.sources.length)) {
    const source = map.sources[index], content = map.sourcesContent[index];
    if (typeof source !== "string" || typeof content !== "string" || !/^(?:\.\.\/|\.\/)?node_modules\/[\w@./+-]+$/.test(source)) continue;
    const path = source.replace(/^(?:\.\.\/|\.\/)/, "");
    if (path.split("/").some(part => !part || part === "." || part === "..")) continue;
    const last = path.lastIndexOf("/node_modules/") + 1;
    const match = path.slice(last).match(/^node_modules\/((?:@[\w.-]+\/)?[\w.-]+)\/(.+)$/);
    if (!match) continue;
    const [, name, file] = match;
    const installed = path.slice(0, -file.length - 1);
    const module = modules.get(installed) ?? { name, installed, files: new Map<string, string>() };
    const digest = createHash("sha256").update(content).digest("hex");
    if (module.files.has(file) && module.files.get(file) !== digest) throw new ApiError("Module mappé avec plusieurs contenus.");
    module.files.set(file, digest);
    modules.set(installed, module);
  }
  return [...modules.values()];
}

function browserMarkers(asset: string, text: string) {
  const results: Component[] = [];
  function record(name: string, matches: Iterable<readonly string[]>, origin: Component["origin"] = "browser") {
    const versions = new Set(Array.from(matches, match => match[1]).filter(item => valid(item) === item));
    for (const version of versions) results.push({ name, version, asset, origin, proof: "marker", advisories: null });
  }
  if (asset.endsWith(".css")) {
    record("tailwindcss", text.matchAll(/\/\*\s*!\s*tailwindcss v([^\s|]+)\s*\|\s*MIT License\s*\|\s*https:\/\/tailwindcss\.com\s*\*\//g), "css");
    return results;
  }
  const react = [...text.matchAll(/([\w$]{1,10})\.version=["']([^"']+)["']/g)].filter(m => {
    const code = text.slice(Math.max(0, m.index - 16_000), m.index);
    const symbol = m[1].replace(/\$/g, "\\$");
    return new RegExp("(?:^|[^\\w$])" + symbol + "\\.useState\\s*=").test(code) &&
      new RegExp("(?:^|[^\\w$])" + symbol + "\\.createElement\\s*=").test(code);
  }).map(m => [m[0], m[2]]);
  record("react", react);
  record("react-dom", text.matchAll(/version:["']([^"']+)["'],rendererPackageName:["']react-dom["']/g));
  record("react-router", text.matchAll(/\b__reactRouterVersion=["']([^"']+)["']/g));
  return results;
}

export async function scanVercelCra(target: UpdateTarget, deploymentId: string, commit: string, host: string, baseline: Observation, lock: string | undefined, io = readers): Promise<Observation> {
  if (!/^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?\.[a-z0-9-]+$/i.test(host)) throw new ApiError("Domaine Create React App non qualifié.");
  const checkAlias = async () => {
    const alias = await io.api(target, "/v4/aliases/" + host);
    if (alias.deploymentId !== deploymentId || alias.projectId !== target.remoteId)
      throw new ApiError("Le domaine Create React App a changé de déploiement.", 409);
  };
  await checkAlias();
  const deployment = await io.api(target, "/v13/deployments/" + deploymentId);
  if (deployment.id !== deploymentId || deployment.projectId !== target.remoteId || deployment.readyState !== "READY" ||
      deployment.target !== "production" || deployment.meta?.githubCommitSha !== commit ||
      deployment.projectSettings?.framework !== "create-react-app" ||
      (deployment.projectSettings.rootDirectory || "").replace(/^\/+|\/+$/g, "") !== target.root)
    throw new ApiError("Déploiement Create React App différent de la production attendue.");
  const events = await io.api(target, "/v3/deployments/" + deploymentId + "/events?direction=forward&limit=1000");
  if (!Array.isArray(events) || events.length >= 1000) throw new ApiError("Journal du build Create React App incomplet.");
  const lines = events.flatMap(event => {
    const text = event.text ?? event.payload?.text;
    return typeof text === "string" && text.length <= 20_000 ? text.replace(/\x1b\[[\d;]*m/g, "").split(/\r?\n/).map(line => line.trim()) : [];
  });
  const paths = new Set(lines.flatMap(line => {
    const match = line.match(/^\d[\d.,]*\s+[kM]B\s+build(\/static\/[\w./-]+)(?=\s|$)/);
    return match && assetPath.test(match[1]) ? [match[1]] : [];
  }));
  const home = new URL("https://" + host + "/");
  const entrypoints = new Set<string>();
  new Parser({ onopentag(name, attrs) {
    if (name !== "script" || !attrs.src) return;
    const link = URL.parse(attrs.src, home);
    if (link?.origin === home.origin && !link.username && !link.password && !link.search && paths.has(link.pathname))
      entrypoints.add(link.pathname);
  } }).end((await io.file(home, 1_000_000)).toString("utf8"));
  if (!entrypoints.size || paths.size > 20 || !lines.some(line => /^>\s*react-scripts build$/.test(line)))
    throw new ApiError("Les fichiers annoncés au build Create React App ne correspondent pas à la page servie.");

  const packages: NpmLockPackages | undefined = lock ? JSON.parse(lock).packages : undefined;
  const assets = await mapConcurrent([...paths].sort(), 3, async path => {
    const text = (await io.file(new URL(path, home), 3_000_000)).toString("utf8");
    if (!text.trim() || /^\s*</.test(text)) throw new ApiError("Fichier du build Create React App illisible en production.");
    const markers = browserMarkers(path, text);
    if (path.endsWith(".css")) return { path, markers, modules: [] };
    const directive = text.match(/\/\/# sourceMappingURL=([-\w.]+\.js\.map)\s*$/)?.[1];
    if (directive !== path.split("/").at(-1) + ".map") return { path, markers, modules: null };
    try {
      const data = await io.file(new URL(path + ".map", home), 10_000_000);
      return { path, markers, modules: mappedModules(JSON.parse(data.toString("utf8")), path) };
    } catch { return { path, markers, modules: null }; }
  });
  const mapped = assets.flatMap(asset => asset.modules?.map(module => ({ path: asset.path, module })) ?? []);
  if (mapped.length > 150) throw new ApiError("Trop de modules à recouper avec le verrou.");
  const results = await mapConcurrent(mapped, 4, async ({ module, path }): Promise<{ name: string; confirmed?: Component }> => {
    const entry = packages && lockedModule(packages, module.installed, module.name);
    const version = entry && await io.artifact(module, entry).catch(() => undefined);
    return { name: module.name, ...(version && {
      confirmed: { name: module.name, version, asset: path, origin: "browser", proof: "lock-and-map", advisories: null },
    }) };
  });
  const markerComponents = assets.flatMap(asset => asset.markers);
  const claimed = [...markerComponents, ...results.flatMap(entry => entry.confirmed ?? [])];
  const components = [...new Map(claimed.map(pkg => [pkg.name + "@" + pkg.version, pkg])).values()];
  const unresolved = new Set(results.filter(item => !item.confirmed && !markerComponents.some(marker => marker.name === item.name)).map(item => item.name));
  const limitations = ["L’inventaire porte sur les fichiers JavaScript et CSS contrôlés. Les dépendances des fonctions Vercel restent un périmètre distinct."];
  if (assets.some(asset => asset.modules === null)) limitations.push("Certaines cartes de sources restent indisponibles.");
  if (!packages) limitations.push("Verrou npm exploitable indisponible pour le recoupement des modules.");
  const direct = await io.query(components.map(item => ({ name: item.name, version: item.version, origin: item.asset }))).catch(() => null);
  if (!direct) limitations.push("Avis OSV des versions observées indisponibles.");
  await checkAlias();
  const locks = baseline.checks.filter(check => check.tool === "OSV" && check.phase === "before");
  const production = (direct ?? []).map(finding => ({ ...finding, scope: target.root }));
  const findings = mergeComponentFindings([...production, ...locks.flatMap(check => check.findings)]).map(finding => {
    const component = components.find(item => item.name === finding.package && item.version === finding.version);
    if (!component) return finding;
    return { ...finding, usage: component.origin === "browser" ? "runtime" as const : "build" as const };
  });
  if (direct) for (const item of components) item.advisories = findings.filter(f => f.package === item.name && f.version === item.version).length;
  const checks = baseline.checks.filter(check => !locks.includes(check));
  if (locks.length || direct) checks.unshift(securityCheck("OSV", "before", locks[0]?.scope ?? "Composants Create React App servis", findings));
  return { ...baseline, checks, ...((!direct || !locks.length || !components.length) && { coverage: "partial" as const }), securityCoverage: {
    scope: "dependencies", limitations: [], ...baseline.securityCoverage, deploymentId,
    craSite: { host, files: assets.map(asset => asset.path), components, unverified: [...unresolved].sort(), limitations },
  } };
}
