import { valid } from "semver";
import type { AutomaticControl } from "../automatic-control-state";
import { ApiError } from "../http";
import { groupVulnerabilityReferences, severityOrder } from "../vulnerability-references";
import { queryKnownPackages, type BrowserPackage } from "./browser-dependencies";
import { mapConcurrent } from "./planning";
import { vercelUpdateRequest } from "./providers";
import { securityCheck } from "./security";
import type { SecurityFinding, UpdateTarget } from "./types";
import { staticDocument } from "./vercel-published-static";
import { assertStaticDeployment, readStaticFile } from "./vercel-static";

export const astroSiteHosts = new Map([
  ["prj_w0aNUQqoOLEFfZLLbDYR13hirAza", "www.jimlifestyle.fr"],
  ["prj_XxdScmo2L70FQcfI4FaYI7LnMOBc", "la-toile-de-valery.vercel.app"],
]);

function generatedRoutes(events: { text?: string; payload?: { text?: string } }[]) {
  const paths = new Set<string>();
  const totals: number[] = [];
  if (!Array.isArray(events) || events.length >= 1000) throw new ApiError("Journal Astro incomplet.");
  for (const event of events) {
    const line = (event.text || event.payload?.text || "").replace(/\x1b\[[\d;]*m/g, "");
    const route = line.match(/[├└]─\s+(\/(?:[\w.-]+\/)*index\.html)(?:\s|$)/);
    if (route && !route[1].split("/").some(part => part === "." || part === "..")) paths.add(route[1].slice(0, -11) || "/");
    const total = line.match(/\[build\]\s+(\d+) page\(s\) built in\b/);
    if (total) totals.push(Number(total[1]));
  }
  if (totals.length !== 1 || totals[0] !== paths.size || !paths.has("/") || paths.size > 100)
    throw new ApiError("Les routes identifiées ne couvrent pas la sortie annoncée par Astro.");
  return [...paths].sort();
}

type LockReport = Pick<AutomaticControl, "checks" | "warnings" | "securityCoverage" | "updates" | "sourceQualification">;
const defaults = { api: vercelUpdateRequest, file: readStaticFile, query: queryKnownPackages };

export async function scanAstroSite(target: UpdateTarget, deploymentId: string, commit: string, host: string, lock: LockReport, io = defaults): Promise<LockReport> {
  const checkAlias = async () => {
    const alias = await io.api(target, "/v4/aliases/" + host);
    if (alias.deploymentId !== deploymentId || alias.projectId !== target.remoteId)
      throw new ApiError("Le domaine Astro a changé de déploiement.", 409);
  };
  await checkAlias();
  const deployment = await io.api(target, "/v13/deployments/" + deploymentId);
  assertStaticDeployment(deployment, target, { deploymentId, commit });
  if (deployment.projectSettings?.framework !== "astro") throw new ApiError("La publication Vercel ne correspond plus au profil Astro.");
  const paths = generatedRoutes(await io.api(target, "/v3/deployments/" + deploymentId + "/events?direction=forward&limit=1000"));
  const origin = "https://" + host;
  const languages = new Set<string>(), versions = new Set<string>(), resources = new Set<string>();
  const sheets = new Set<string>(), scripts = new Set<string>();
  const packages = new Map<string, BrowserPackage>();
  await mapConcurrent(paths, 4, async path => {
    const url = new URL(path, origin);
    const doc = staticDocument((await io.file(url, 1_000_000)).toString("utf8"));
    const [generator] = doc.generators;
    const version = generator?.match(/^Astro v(\S+)$/)?.[1];
    if (doc.generators.size !== 1 || !version || valid(version) !== version) throw new ApiError("Version du générateur Astro non confirmée dans le HTML servi.");
    versions.add(version);
    languages.add(doc.modern ? "HTML moderne (doctype HTML5)" : "HTML (doctype moderne non identifié)");
    if (doc.css) languages.add("CSS");
    if (doc.js || doc.islands) languages.add("JavaScript");
    if (doc.islands) resources.add("Composants Astro hydratés présents, versions des modules à confirmer.");
    const base = URL.parse(doc.baseHref ?? url.href, url);
    for (const ref of doc.references) {
      const asset = base && URL.parse(ref, base);
      if (!asset || asset.username || asset.password || asset.protocol !== "https:") {
        resources.add("Ressource référencée sans URL HTTPS vérifiable."); continue;
      }
      if (asset.origin !== origin) {
        resources.add(asset.origin === "https://fonts.googleapis.com" && doc.stylesheets.has(ref)
          ? "Feuille de style Google Fonts référencée, sans version publiée."
          : "Ressource externe référencée sans version confirmée · " + asset.hostname);
        continue;
      }
      asset.hash = "";
      (doc.stylesheets.has(ref) ? sheets : scripts).add(asset.href);
    }
  });
  if (versions.size !== 1) throw new ApiError("Plusieurs versions du générateur sont déclarées sur ce déploiement.");
  const [version] = versions;
  packages.set("astro", { name: "astro", version, origin: "Générateur déclaré dans le HTML de chaque page" });
  if (sheets.size + scripts.size > 64) throw new ApiError("Trop de ressources pour le contrôle Astro.");
  for (const href of [...sheets, ...scripts].sort()) {
    const asset = new URL(href);
    const bytes = await io.file(asset, 3_000_000);
    const cssVersion = sheets.has(href) && bytes.toString("utf8").match(/^\s*\/\*!\s*tailwindcss v([^\s|]+)\s*\|[^*]*https:\/\/tailwindcss\.com\s*\*\//)?.[1];
    if (cssVersion && valid(cssVersion) === cssVersion)
      packages.set("tailwindcss@" + cssVersion, { name: "tailwindcss", version: cssVersion, origin: "Générateur CSS identifié dans " + asset.pathname });
    else if (scripts.has(href)) resources.add("Script servi sans version de bibliothèque confirmée · " + asset.pathname);
  }
  const observed = [...packages.values()];
  const direct = await io.query(observed);
  await checkAlias();
  // Both sources describe the same package at the same target root. Store a single
  // finding even when OSV and the lockfile scanner use different advisory aliases.
  const lockCheck = lock.checks.find(c => c.tool === "OSV" && c.phase === "before");
  if (!lockCheck || lock.checks.length !== 1 || lock.securityCoverage?.scope !== "dependencies")
    throw new ApiError("Contrôle du verrou Astro incomplet.");
  const components = observed.map(pkg => {
    const matches = (f: SecurityFinding) => f.package === pkg.name && f.version === pkg.version;
    const groups = groupVulnerabilityReferences([...lockCheck.findings.filter(matches), ...direct.filter(matches)], f => f);
    const findings = groups.map(group => {
      const first = group.items.sort((a, b) => severityOrder.indexOf(a.severity) - severityOrder.indexOf(b.severity))[0];
      return { ...first, scope: target.root, usage: "build" as const, aliases: [...group.ids].filter(id => id !== first.id.toUpperCase()),
        fixedVersions: [...new Set(group.items.flatMap(f => f.fixedVersions || []))] };
    });
    return { ...pkg, findings };
  });
  const other = lockCheck.findings.filter(f => !components.some(pkg => pkg.name === f.package && pkg.version === f.version));
  const check = securityCheck("OSV", "before", "Verrou du commit et composants identifiés en production", [...other, ...components.flatMap(pkg => pkg.findings)]);
  const limitations = [...lock.securityCoverage.limitations, "Les avis sur les générateurs concernent la construction du site. Les dépendances embarquées sans signature et les chargements conditionnels restent à confirmer."];
  return { ...lock, checks: [check], securityCoverage: { ...lock.securityCoverage, deploymentId, limitations,
    astroSite: { host, pages: paths.length, languages: [...languages].sort(), stylesheets: sheets.size, scripts: scripts.size,
      resources: [...resources].sort(), components: components.map(({ findings, ...pkg }) => ({ ...pkg, advisories: findings.length })) } } };
}
