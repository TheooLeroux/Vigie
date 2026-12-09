import { Parser } from "htmlparser2";
import { valid } from "semver";
import type { AutomaticControl, SecurityCoverageDetails } from "../automatic-control-state";
import { ApiError } from "../http";
import { queryKnownPackages } from "./browser-dependencies";
import { mapConcurrent } from "./planning";
import { vercelUpdateRequest } from "./providers";
import { mergeComponentFindings, securityCheck } from "./security";
import type { UpdateTarget } from "./types";
import { readStaticFile } from "./vercel-static";

type ViteSite = NonNullable<SecurityCoverageDetails["viteSite"]>;
type Component = ViteSite["components"][number];
type Observation = Pick<AutomaticControl, "checks" | "updates" | "warnings" | "securityCoverage" | "sourceQualification" | "coverage" | "sourceDigest">;
const readers = { api: vercelUpdateRequest, file: readStaticFile, query: queryKnownPackages };
const release = String.raw`(\d+\.\d+\.\d+(?:-[\w.-]+)?)`;
const quotes = "[\"'\x60]";
const quotedRelease = quotes + release + quotes;
const symbol = (identifier: string) => identifier.replace(/\$/g, "\\$");

function declaredVersion(contents: string, identifier: string) {
  const declarations = contents.matchAll(new RegExp("(?:\\b(?:var|const|let)\\s+|,)\\s*" + symbol(identifier) + "\\s*=\\s*" + quotedRelease + "(?=\\s*[,;])", "g"));
  const versions = new Set([...declarations].map(match => match[1]));
  return versions.size === 1 ? [...versions][0] : undefined;
}

function browserComponents(asset: string, contents: string): Component[] {
  const packages: Component[] = [];
  function record(name: string, version: string | undefined, origin: Component["origin"] = "browser") {
    if (version && valid(version) === version) packages.push({ name, version, origin, asset, advisories: null });
  }
  if (asset.endsWith(".css")) {
    record("tailwindcss", contents.match(/\/\*!\s*tailwindcss v([^\s|]+)\s*\|\s*MIT License\s*\|\s*https:\/\/tailwindcss\.com\s*\*\//)?.[1], "css");
    return packages;
  }
  for (const match of contents.matchAll(new RegExp("([\\w$]{1,10})\\.version\\s*=\\s*" + quotedRelease, "g"))) {
    const code = contents.slice(Math.max(0, match.index - 15_000), match.index + 300);
    const exported = (name: string) => new RegExp("(?:^|[^\\w$])" + symbol(match[1]) + "\\." + name + "\\s*=").test(code);
    if (exported("useState") && exported("createElement")) record("react", match[2]);
  }
  // React DOM 18 exposes the internal reconciler version separately from its npm release.
  for (const match of contents.matchAll(new RegExp("version:\\s*" + quotedRelease + ",\\s*rendererPackageName:\\s*" + quotes + "react-dom" + quotes, "g")))
    record("react-dom", match[1]);
  for (const match of contents.matchAll(/workbox:(window|core|routing|precaching|strategies):(\d+\.\d+\.\d+)/g))
    record("workbox-" + match[1], match[2]);
  for (const match of contents.matchAll(/\/\*\*?[\s*]*(?:@license\s+)?(lucide-react|@remix-run\/router|React Router DOM|React Router) v(\d+\.\d+\.\d+)\b/g)) {
    const name = match[1] === "React Router" ? "react-router" : match[1] === "React Router DOM" ? "react-router-dom" : match[1];
    record(name, match[2]);
  }
  const axios = contents.match(/\.VERSION=([\w$]+)[,;][\w$]+\.toFormData=[\w$]+[,;][\w$]+\.AxiosError=/)?.[1];
  if (axios) record("axios", declaredVersion(contents, axios));
  const leaflet = contents.match(/\.transformation=[\w$]+[,;][\w$]+\.version=([\w$]+)[,;][\w$]+\.videoOverlay=/)?.[1];
  if (leaflet) record("leaflet", declaredVersion(contents, leaflet));
  // Match the plugin ID as well as its version binding. A generic version literal is not sufficient.
  const auth = contents.match(/id:["']better-auth-client["'],version:([\w$]+)/)?.[1];
  if (auth) {
    const binding = contents.match(new RegExp("\\b(?:var|const|let)\\s+" + symbol(auth) + "=([\\w$]+),[\\w$]+=Symbol\\.for\\([\"']better-auth:broadcast-channel[\"']\\)"))?.[1];
    if (binding) record("better-auth", declaredVersion(contents, binding));
  }
  const oauth = contents.match(/id:["']oauth-provider-client["'],version:([\w$]+)/)?.[1];
  if (oauth) record("@better-auth/oauth-provider", declaredVersion(contents, oauth));
  const zod = contents.match(/\._zod\.version=([\w$]+)[;,]/)?.[1];
  if (zod) {
    const v = contents.match(new RegExp("\\b" + symbol(zod) + "=\\{major:(\\d+),minor:(\\d+),patch:(\\d+)\\}"));
    if (v) record("zod", v.slice(1).join("."));
  }
  return packages;
}

export async function scanVercelVite(target: UpdateTarget, deploymentId: string, commit: string | null, host: string, baseline: Observation, io = readers): Promise<Observation> {
  if (!/^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?\.[a-z0-9-]+$/i.test(host)) throw new ApiError("Domaine Vite non qualifié.");
  const checkAlias = async () => {
    const alias = await io.api(target, "/v4/aliases/" + host);
    if (alias.deploymentId !== deploymentId || alias.projectId !== target.remoteId)
      throw new ApiError("Le domaine Vite a changé de déploiement.", 409);
  };
  await checkAlias();
  const deployment = await io.api(target, "/v13/deployments/" + deploymentId);
  const settings = deployment.projectSettings;
  if (deployment.id !== deploymentId || deployment.projectId !== target.remoteId || deployment.readyState !== "READY" ||
      deployment.target !== "production" || commit && deployment.meta?.githubCommitSha !== commit ||
      settings?.framework && settings.framework !== "vite" || (settings?.rootDirectory || "").replace(/^\/+|\/+$/g, "") !== target.root)
    throw new ApiError("Déploiement Vite différent de la production attendue.");
  const events = await io.api(target, "/v3/deployments/" + deploymentId + "/events?direction=forward&limit=1000");
  if (!Array.isArray(events) || events.length >= 1000) throw new ApiError("Journal du build Vite incomplet.");
  const lines = events.flatMap(event => {
    const text = event.text ?? event.payload?.text;
    return typeof text === "string" && text.length <= 20_000 ? text.replace(/\x1b\[[\d;]*m/g, "").split(/\r?\n/).map(line => line.trim()) : [];
  });
  const versions = new Set(lines.flatMap(line => {
    const version = line.match(/^vite v(\S+) building (?:client environment )?for production\b/)?.[1];
    return version && valid(version) === version ? [version] : [];
  }));
  if (versions.size !== 1) throw new ApiError("Version Vite du build absente ou ambiguë.");
  const [vite] = versions;
  const paths = new Set(lines.flatMap(line => {
    const file = line.match(/^dist\/(assets\/[\w.-]+\.(?:js|css)|sw\.js|workbox-[\w-]+\.js)(?=\s|$)/)?.[1];
    return file ? ["/" + file] : [];
  }));
  const homepage = new URL("https://" + host + "/");
  const entrypoints = new Set<string>();
  const resources = new Set<string>();
  const html = await io.file(homepage, 1_000_000);
  new Parser({ onopentag(name, attrs) {
    if (name !== "script" && (name !== "link" || !["stylesheet", "modulepreload"].includes(attrs.rel))) return;
    const ref = name === "script" ? attrs.src : attrs.href;
    if (!ref) return;
    const asset = URL.parse(ref, homepage);
    if (asset?.origin === homepage.origin && !asset.username && !asset.password && !asset.search && paths.has(asset.pathname)) {
      if (name === "script" && asset.pathname.endsWith(".js")) entrypoints.add(asset.pathname);
    } else if (asset?.origin === "https://fonts.googleapis.com") resources.add("Google Fonts référencé, version non publiée.");
    else resources.add("Ressource référencée en dehors des fichiers identifiés par le journal du build.");
  } }).end(html.toString("utf8"));
  if (!entrypoints.size || paths.size > 40) throw new ApiError("Les fichiers annoncés au build ne correspondent pas à la page servie.");

  const assets = await mapConcurrent([...paths].sort(), 4, async path => {
    try {
      const contents = (await io.file(new URL(path, homepage), 3_000_000)).toString("utf8");
      if (!contents.trim() || /^\s*</.test(contents)) return null;
      return { path, packages: browserComponents(path, contents) };
    } catch { return null; }
  });
  const available = assets.filter(asset => asset !== null);
  if (!available.some(asset => entrypoints.has(asset.path))) throw new ApiError("Le JavaScript d’entrée n’est pas lisible en production.");
  const components: Component[] = [
    { name: "vite", version: vite, origin: "build", advisories: null },
    ...new Map(available.flatMap(asset => asset.packages.map(pkg => [pkg.name + "@" + pkg.version, pkg] as const))).values(),
  ];
  const direct = await io.query(components.map(item => ({ name: item.name, version: item.version, origin: item.asset ?? item.origin }))).catch(() => null);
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
  if (locks.length || direct) checks.unshift(securityCheck("OSV", "before", locks[0]?.scope ?? "Composants Vite observés en production", findings));
  const limitations = [...resources, "Les bibliothèques sans marqueur de version et le contenu des fonctions Vercel restent hors de l’inventaire des fichiers servis."];
  if (available.length < paths.size) limitations.push("Certains fichiers annoncés au build sont illisibles sur le domaine de production.");
  if (!direct) limitations.push("Avis OSV des versions observées indisponibles.");
  return { ...baseline, checks, ...((!direct || available.length < paths.size || !locks.length) && { coverage: "partial" as const }), securityCoverage: {
    scope: "dependencies", limitations: [], ...baseline.securityCoverage, deploymentId,
    viteSite: { host, files: available.map(asset => asset.path), components, limitations },
  } };
}
