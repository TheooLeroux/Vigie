import { createHash } from "node:crypto";
import { Parser } from "htmlparser2";
import { gt } from "semver";
import { latestPackageVersion } from "./versions";
import { mapConcurrent } from "./planning";
import { ApiError } from "../http";
import type { AutomaticControl } from "../automatic-control-state";
import { browserDependencies, queryKnownPackages, type BrowserPackage } from "./browser-dependencies";
import { vercelUpdateRequest } from "./providers";
import { securityCheck } from "./security";
import { boundedSourceJson } from "./source-http";
import type { UpdateTarget } from "./types";
import { readVercelSources } from "./vercel-source-monitor";
import { assertStaticDeployment, readStaticFile, StaticFileUnavailable } from "./vercel-static";

// This rollout covers only the six hand-published static sites linked to Vigie.
export const staticSiteHosts = new Map([
  ["prj_OsSlc7bIPCfB7ttjBoQUJYXf61Jk", "abacus-consulting-site.vercel.app"],
  ["prj_8ME9YHOVHYDgAqk61USUuoKkshno", "bisdary-poc.vercel.app"],
  ["prj_llj400rf3nDdeLQoeYGKHhJ50zQm", "bisdary-poc-2.vercel.app"],
  ["prj_pEzaA9pmqWxhbutHxJRDRXjrn5px", "crm-diaspora.vercel.app"],
  ["prj_IYq6EHoAQXiMmnLPEoNpcQXdPJme", "evaluation-joueurs.vercel.app"],
  ["prj_7BuuYCP7BecyAtCzmzJdbmwAyMAS", "partisans-crm.vercel.app"],
]);

export function staticDocument(html: string) {
  let modern = false, js = false, css = false;
  let script = false;
  const references = new Set<string>();
  const stylesheets = new Set<string>(), generators = new Set<string>();
  let baseHref: string | undefined, islands = false;
  const parser = new Parser({
    onprocessinginstruction(_name, data) {
      if (/^!doctype\s+html\s*$/i.test(data)) modern = true;
    },
    onopentag(name, attrs) {
      if (name === "meta" && attrs.name?.toLowerCase() === "generator") generators.add(attrs.content || "");
      if (name === "base" && baseHref === undefined && attrs.href !== undefined) baseHref = attrs.href;
      if (name === "astro-island") islands = true;
      script = name === "script" && ["", "module", "text/javascript", "application/javascript"].includes((attrs.type || "").trim().toLowerCase());
      if (attrs.style || name === "style") css = true;
      if (Object.keys(attrs).some(key => /^on[a-z]+$/.test(key) && attrs[key].trim())) js = true;
      if (script && attrs.src) { js = true; references.add(attrs.src); }
      if (name === "link" && attrs.href && attrs.rel?.toLowerCase().split(/\s+/).includes("stylesheet")) {
        css = true; references.add(attrs.href); stylesheets.add(attrs.href);
      }
    },
    ontext(value) { if (script && value.trim()) js = true; },
    onclosetag(name) { if (name === "script") script = false; },
  });
  parser.end(html);
  return { modern, js, css, references, stylesheets, generators, baseHref, islands };
}

async function npmFileDigest(pkg: BrowserPackage, assetPath: string): Promise<string | undefined> {
  const url = new URL(`https://data.jsdelivr.com/v1/package/npm/${pkg.name}@${pkg.version}/flat`);
  const response = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(12_000) });
  if (!response.ok) throw new ApiError("Empreintes du paquet npm indisponibles.", 502);
  const manifest = await boundedSourceJson(response, 4_000_000);
  return manifest.files?.find((f: { name: string }) => f.name === assetPath)?.hash;
}

const defaults = { read: readVercelSources, api: vercelUpdateRequest, file: readStaticFile, digest: npmFileDigest,
  query: queryKnownPackages, latest: latestPackageVersion };
type Observation = Pick<AutomaticControl, "checks" | "updates" | "warnings" | "securityCoverage" | "coverage" | "sourceDigest">;

export async function scanPublishedStaticSite(target: UpdateTarget, deploymentId: string, host: string, io = defaults): Promise<Observation> {
  async function checkAlias() {
    const alias = await io.api(target, `/v4/aliases/${host}`);
    if (alias.deploymentId !== deploymentId || alias.projectId !== target.remoteId)
      throw new ApiError("Le domaine a changé de production pendant le relevé statique.", 409);
  }
  await checkAlias();
  assertStaticDeployment(await io.api(target, `/v13/deployments/${deploymentId}`), target, { deploymentId });
  const snapshot = await io.read(target, deploymentId);
  if (snapshot.limitations.length || !snapshot.files.some(f => /^index\.html?$/i.test(f.path)) ||
      snapshot.files.some(f => !/\.(?:html?|css|[cm]?js)$/i.test(f.path)))
    throw new ApiError("Les fichiers de cette publication ne correspondent plus au profil statique vérifié.", 422);

  const languages = new Set<string>(), resourceWarnings = new Set<string>();
  const verifiedFiles: { path: string; sha256: string; bytes: number }[] = [];
  const local = new Set<string>();
  const paths = new Set(snapshot.files.map(file => "/" + file.path));
  const refs = new Map<string, string>();
  const fingerprint = createHash("sha256");
  for (const { path, content } of snapshot.files) {
    const pathname = /^index\.html?$/i.test(path) ? "/" : "/" + path.split("/").map(encodeURIComponent).join("/");
    const url = new URL(pathname, "https://" + host);
    const bytes = await io.file(url, 6_000_000);
    if (!bytes.equals(Buffer.from(content))) throw new ApiError("Les fichiers servis diffèrent des sources du déploiement statique.", 409);
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    fingerprint.update(JSON.stringify([path, sha256]));
    verifiedFiles.push({ path, sha256, bytes: bytes.length });
    if (/\.css$/i.test(path)) languages.add("CSS");
    else if (/\.[cm]?js$/i.test(path)) languages.add("JavaScript");
    else {
      const doc = staticDocument(content);
      languages.add(doc.modern ? "HTML moderne (doctype HTML5)" : "HTML (doctype moderne non identifié)");
      if (doc.css) languages.add("CSS");
      if (doc.js) languages.add("JavaScript");
      const base = doc.baseHref === undefined ? url : URL.parse(doc.baseHref, url);
      if (!base) resourceWarnings.add("Base des ressources illisible.");
      for (const ref of doc.references) {
        const external = base && URL.parse(ref, base);
        if (!external) { resourceWarnings.add("Référence de ressource illisible."); continue; }
        if (external.origin === url.origin) {
          let relative: string;
          try { relative = decodeURIComponent(external.pathname); }
          catch { resourceWarnings.add("Chemin de ressource locale illisible."); continue; }
          if (!paths.has(relative) || external.search || external.username || external.password)
            resourceWarnings.add("Une ressource locale référencée ne correspond pas aux fichiers vérifiés.");
          else local.add(relative);
          continue;
        }
        if (external.hostname === "fonts.googleapis.com") continue;
        if (!refs.has(external.href)) refs.set(external.href, path);
      }
    }
  }

  const inventory = new Map<string, BrowserPackage>();
  if (refs.size > 64) throw new ApiError("Trop de ressources externes pour ce profil statique.", 422);
  for (const [href, path] of refs) {
    const url = new URL(href);
    const cdnjs = url.origin === "https://cdnjs.cloudflare.com" &&
      /^\/ajax\/libs\/[\w.-]+\/[\w.-]+\/[\w./-]+$/.test(url.pathname);
    const jsdelivr = url.origin === "https://cdn.jsdelivr.net" &&
      /^\/npm\/(?:@[\w.-]+\/)?[\w.-]+@[\w.+-]+(\/dist\/[\w./-]+)$/.exec(url.pathname);
    const assetPath = cdnjs ? "/dist/" + url.pathname.split("/").at(-1) : jsdelivr ? jsdelivr[1] : null;
    if (!assetPath || url.username || url.password || url.search || url.hash) {
      resourceWarnings.add(`Ressource externe de ${url.hostname} sans version confirmée.`); continue;
    }
    const [pkg] = browserDependencies([{ path, content: `<script src="${url.href}"></script>` }]).inventory;
    if (!pkg) { resourceWarnings.add("Bibliothèque CDN sans identité npm confirmée."); continue; }
    const label = `${pkg.name} ${pkg.version}`;
    try {
      const bytes = await io.file(url, 6_000_000);
      const digest = await io.digest(pkg, assetPath);
      if (digest !== createHash("sha256").update(bytes).digest("base64")) {
        resourceWarnings.add(`${label} référencé, contenu du paquet non confirmé.`); continue;
      }
      inventory.set(label, { ...pkg, origin: `${path} · ${cdnjs ? "cdnjs" : "jsDelivr"} · empreinte npm vérifiée` });
    } catch (error) {
      resourceWarnings.add(error instanceof StaticFileUnavailable ? `${label} référencé, HTTP ${error.httpStatus}.` : `${label} référencé, vérification indisponible.`);
    }
  }
  const packages = [...inventory.values()];
  const findings = packages.length ? await io.query(packages) : [];
  // The dashboard matches finding scopes to the target root. The file of origin stays in the inventory.
  const checks = packages.length ? [securityCheck("OSV", "before", "Versions servies au navigateur",
    findings.map(finding => ({ ...finding, scope: target.root })))] : [];
  // A verified npm identity does not prove that a newer release ships the
  // same browser bundle. These are manual leads only, never installation plans.
  const deadline = AbortSignal.timeout(20_000);
  const transport: typeof fetch = (input, init) => fetch(input, { ...init,
    signal: AbortSignal.any([deadline, ...(init?.signal ? [init.signal] : [])]) });
  const updates = (await mapConcurrent([...new Set(packages.map(p => p.name))], 4, async name => {
    try {
      const latest = await io.latest(name, transport);
      return packages.filter(p => p.name === name && gt(latest, p.version))
        .map(p => `${target.name} · ${p.name} ${p.version} → ${latest} (catalogue npm)`);
    } catch {
      resourceWarnings.add(`${name} · Dernière version stable non confirmée. Vérification manuelle nécessaire.`);
      return [];
    }
  })).flat();
  await checkAlias();
  const count = checks[0]?.findings.length ?? 0;
  const packageStatus = !packages.length ? "Aucune bibliothèque tierce versionnée confirmée dans les fichiers contrôlés." :
    count ? `${count} avis connu(s) sur les versions servies. L’applicabilité dépend de l’usage dans le navigateur.` :
    "Aucune faille connue sur les dépendances vérifiées.";
  const limitations = [...resourceWarnings, "Le contrôle par version couvre les bibliothèques identifiées. Le code personnalisé et les chargements dynamiques restent à examiner."];
  return { coverage: "partial", checks, updates, warnings: limitations, sourceDigest: fingerprint.digest("hex"),
    securityCoverage: { scope: "sources", source: "vercel", deploymentId, files: snapshot.files.length, filesRead: snapshot.files.map(f => f.path),
      packages: packages.length, inventory: packages, limitations, observations: [packageStatus],
      staticSite: { languages: [...languages].sort(), resourceWarnings: [...resourceWarnings], packageStatus,
        verifiedFiles, localReferences: local.size, externalReferences: refs.size } } };
}

